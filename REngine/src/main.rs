mod api;
mod ghidra;
use anyhow::{bail, ensure, Context, Result};
use api::{clean, Profile};
use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, fs};

type Profiles = BTreeMap<String, Profile>;
#[derive(Parser)]
#[command(
    version,
    about = "REngine · локальные модели и проверка восстановления C",
    subcommand_required = false
)]
struct Cli {
    #[arg(
        long,
        short = 'p',
        global = true,
        help = "Имя из profiles.json или profiles.local.json"
    )]
    profile: Option<String>,
    #[command(subcommand)]
    command: Option<Action>,
}
#[derive(clap::Args, Clone, Copy, Default)]
struct Reasoning {
    /// Включить размышление. В профиле rosetta-65k действует большой лимит
    #[arg(long)]
    think: bool,
    /// Запросить до 65 000 токенов рассуждения, 66 536 суммарно
    #[arg(long, conflicts_with = "think")]
    think65: bool,
}
impl Reasoning {
    fn limits(self) -> (bool, u32) {
        if self.think65 {
            (true, api::DEEP_TOTAL)
        } else if self.think {
            (true, 4096)
        } else {
            (false, 1536)
        }
    }
}

#[derive(Subcommand)]
enum Action {
    /// Список профилей, доступность локальных серверов и состояние видеокарты
    Status,
    /// Добавить профиль сервера с OpenAI-совместимым API
    Add {
        name: String,
        #[arg(long)]
        url: String,
        #[arg(long)]
        model: String,
        #[arg(long, default_value = "generic")]
        backend: String,
    },
    /// Выбрать работающий сервер, сохранив выбор для следующих запусков
    Use { name: String },
    /// Явно переключить локальный движок на Windows и выбрать профиль
    Switch { name: String },
    /// Отправить один запрос. Без аргумента читает stdin
    Ask {
        prompt: Option<String>,
        /// Читать массив сообщений в формате JSON из stdin
        #[arg(long, conflicts_with = "prompt")]
        messages: bool,
        /// Вернуть счётчики потока в stderr в формате JSON
        #[arg(long)]
        stats_json: bool,
        #[command(flatten)]
        mode: Reasoning,
        #[arg(long, default_value_t = 1536, conflicts_with = "think65")]
        max: u32,
    },
    /// Декомпилировать выбранную функцию через Ghidra и восстановить C локально
    Ghidra {
        file: PathBuf,
        #[arg(long, short = 'f', default_value = "func0")]
        function: String,
        #[arg(long)]
        extract_only: bool,
        #[command(flatten)]
        mode: Reasoning,
    },
    /// Добавить вызов REngine в Script Manager установленной Ghidra
    InstallGhidra,
    /// Восстановить C по тексту одной функции Ghidra (файл UTF-8 или stdin)
    Recover {
        #[arg(long)]
        local_only: bool,
        file: Option<PathBuf>,
        #[arg(long)]
        asm: Option<PathBuf>,
        #[arg(long, value_parser = ["x86_64", "aarch64"])]
        arch: Option<String>,
        #[arg(long, default_value = "func0")]
        name: String,
        #[command(flatten)]
        mode: Reasoning,
    },
    /// Диалог без сохранения истории на диске
    Chat {
        #[command(flatten)]
        mode: Reasoning,
    },
    /// Выполнить один из наборов RETEST
    Check {
        #[arg(default_value = "quick")]
        suite: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        against: Option<PathBuf>,
        #[arg(long)]
        workers: Option<u32>,
    },
    /// Показать результаты прошлых запусков
    Results,
    /// Сравнить два сохранённых прогона без подключения к модели
    Compare { first: String, second: String },
}
fn parse_messages(s: &str) -> Result<Vec<Value>> {
    let v: Vec<Value> = serde_json::from_str(s)?;
    ensure!(
        !v.is_empty()
            && v.iter().all(|m| {
                m.as_object().is_some_and(|o| o.len() == 2)
                    && matches!(m["role"].as_str(), Some("system" | "user" | "assistant"))
                    && m["content"].is_string()
            }),
        "Ожидается массив текстовых сообщений с полями role и content"
    );
    Ok(v)
}
fn valid(s: &str) -> bool {
    s.len() <= 90
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
}
fn home() -> Result<PathBuf> {
    if let Some(p) = env::var_os("RENGINE_HOME") {
        return Ok(fs::canonicalize(p)?);
    }
    let exe = env::current_exe()?;
    for p in exe.ancestors().skip(1).take(4) {
        if p.join("profiles.json").is_file() {
            return Ok(p.to_owned());
        }
    }
    let built = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if built.join("profiles.json").is_file() {
        return Ok(built);
    }
    bail!("Укажите каталог REngine в RENGINE_HOME")
}
fn read_profiles(path: &str) -> Result<Profiles> {
    let d: Profiles = serde_json::from_slice(&fs::read(path)?)?;
    for (name, p) in &d {
        ensure!(valid(name), "Недопустимое имя профиля");
        p.validate().with_context(|| format!("Профиль {name}"))?;
    }
    Ok(d)
}
fn load() -> Result<Profiles> {
    let mut list = read_profiles("profiles.json")?;
    if Path::new("profiles.local.json").exists() {
        for (k, v) in read_profiles("profiles.local.json")? {
            ensure!(
                v.start.is_none() && !list.contains_key(&k),
                "Запрещено подменять встроенные профили"
            );
            list.insert(k, v);
        }
    }
    Ok(list)
}
fn lookup<'a>(list: &'a Profiles, key: &str) -> Result<&'a Profile> {
    list.get(key)
        .with_context(|| format!("Профиль {key} не найден"))
}
fn status(list: &Profiles, current: &str) {
    println!(
        "\n  REngine   /   {:<12}     {}",
        env!("CARGO_PKG_VERSION"),
        current
    );
    if let Ok(gpu) = Command::new("nvidia-smi")
        .args([
            "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
            "--format=csv,noheader,nounits",
        ])
        .output()
    {
        for line in String::from_utf8_lossy(&gpu.stdout).lines() {
            let parts: Vec<_> = line.split(", ").collect();
            if let [name, used, total, load, temp] = parts.as_slice() {
                println!("  {name}   {used}/{total} МиБ   {load}%   {temp} °C")
            }
        }
    }
    println!();
    let mut servers = BTreeMap::new();
    for (k, p) in list {
        let live = if p.start.is_none() {
            "внешний"
        } else if servers
            .entry(&p.url)
            .or_insert_with(|| p.models(true).unwrap_or_default())
            .contains(&p.model)
        {
            "готов"
        } else {
            "—"
        };
        let mark = if k == current { "›" } else { " " };
        println!(
            " {mark} {k:<17} {live:<9} {:<26} {}",
            clean(&p.engine),
            clean(&p.model)
        );
    }
    println!()
}
fn select(list: &Profiles, key: &str, start: bool) -> Result<()> {
    let p = lookup(list, key)?;
    if start && !p.models(true).is_ok_and(|names| names.contains(&p.model)) {
        let action = p
            .start
            .as_deref()
            .context("Этот профиль использует внешний процесс. Проверьте адрес сервера.")?;
        ensure!(cfg!(windows), "Автозапуск доступен на Windows с WSL2");
        ensure!(
            matches!(
                action,
                "qwen"
                    | "stock"
                    | "direct"
                    | "dflash"
                    | "ngram"
                    | "batch"
                    | "seppia"
                    | "deep"
                    | "long"
                    | "native"
                    | "native-int8"
                    | "seppia-int8"
            ),
            "Неизвестный движок"
        );
        let run = |opts: &[&str]| -> Result<()> {
            let status = Command::new("powershell.exe")
                .current_dir("../RETEST")
                .args([
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    "serve.ps1",
                ])
                .args(opts)
                .status()?;
            ensure!(
                status.success(),
                "Сервер не запустился. Проверьте RETEST/cache и занятость GPU"
            );
            Ok(())
        };
        if action == "qwen" {
            run(&["qwen"])?
        } else {
            let served = p.models(true).unwrap_or_default();
            if list.values().any(|other| {
                other.url == p.url && other.start.is_some() && served.contains(&other.model)
            }) {
                run(&["stop-rosetta"])?;
            }
            run(&["rosetta", "-Profile", action])?;
        }
    }
    p.ready()?;
    fs::write("active.local", key)?;
    println!("  Выбран {key} · {}", p.model);
    Ok(())
}
fn retest_python() -> Command {
    let mut cmd = Command::new(env::var_os("RENGINE_PYTHON").unwrap_or_else(|| {
        if cfg!(windows) {
            "python".into()
        } else {
            "python3".into()
        }
    }));
    cmd.current_dir("../RETEST")
        .env("PYTHONUTF8", "1")
        .arg("-u");
    cmd
}
fn compare(first: &str, second: &str) -> Result<()> {
    ensure!(valid(first) && valid(second), "Укажите имена двух прогонов");
    ensure!(
        retest_python()
            .args(["report.py", first, "--compare", second])
            .status()?
            .success(),
        "Не удалось сравнить результаты"
    );
    Ok(())
}
fn recover(
    profile: &Profile,
    file: Option<PathBuf>,
    asm: Option<PathBuf>,
    arch: Option<String>,
    name: &str,
    mode: Reasoning,
) -> Result<()> {
    let (think, max) = mode.limits();
    use std::process::Stdio;
    let mut cmd = retest_python();
    cmd.args(["prompt.py", "--name", name]);
    if let Some(value) = arch {
        cmd.args(["--arch", &value]);
    }
    if let Some(path) = asm {
        cmd.arg("--asm").arg(path);
    }
    if let Some(path) = file {
        cmd.stdin(fs::File::open(path)?);
    } else {
        ensure!(
            !io::stdin().is_terminal(),
            "Укажите текстовый файл или передайте псевдокод через stdin"
        );
        cmd.stdin(Stdio::inherit());
    }
    let built = cmd.stderr(Stdio::inherit()).output()?;
    ensure!(
        built.status.success(),
        "Не удалось подготовить текст Ghidra"
    );
    let messages: Vec<Value> = serde_json::from_slice(&built.stdout)?;
    profile.ready()?;
    let stats = profile.answer(&messages, max, think, &mut io::stdout())?;
    stats.show();
    Ok(())
}
fn check(
    p: &Profile,
    key: &str,
    suite: &str,
    name: Option<String>,
    against: Option<PathBuf>,
    workers: Option<u32>,
) -> Result<()> {
    let label = name.unwrap_or_else(|| {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        format!("{key}-{suite}-{t}")
    });
    ensure!(valid(&label) && valid(suite), "Недопустимое имя теста");
    p.ready()?;
    let mut cmd = retest_python();
    cmd.args([
        "retest.py",
        &p.backend,
        "--model",
        &p.model,
        "--url",
        &p.url,
        "--name",
        &label,
        "--suite",
        suite,
    ]);
    if p.start.is_some() {
        cmd.env_remove("RETEST_API_KEY");
    }
    if let Some(path) = against {
        cmd.arg("--against").arg(path);
    }
    if let Some(w) = workers {
        cmd.arg("--workers").arg(w.to_string());
    }
    ensure!(
        cmd.status()?.success(),
        "Прогон {label} остановлен. Для продолжения повторите с --name {label}"
    );
    let suffix = match suite {
        "local-repair" => "-repair",
        "daily" => "-daily",
        _ => "",
    };
    println!("  Сохранено в RETEST/results/{label}{suffix}.md");
    Ok(())
}
fn results() -> Result<()> {
    let mut files = Vec::new();
    for entry in fs::read_dir("../RETEST/results").context("Сначала запустите check")?
    {
        let path = entry?.path();
        if path.to_string_lossy().ends_with(".summary.json") {
            files.push((fs::metadata(&path)?.modified()?, path))
        }
    }
    files.sort_by_key(|b| std::cmp::Reverse(b.0));
    println!(
        "\n  {:<39} {:>11} {:>9} {:>10} {:>11}",
        "Прогон", "Пройдено", "p50 с", "p95 с", "Ток/с E2E"
    );
    for (_, path) in files.iter().take(25) {
        let data: Value = serde_json::from_slice(&fs::read(path)?)?;
        let label = path.file_name().unwrap().to_string_lossy();
        let top = ["RE", "purpose", "speed", "rentgpu", "recall", "edit-long"];
        for k in top {
            let Some(v) = data.get(k) else { continue };
            let count = if v["strict"][1].as_u64().unwrap_or(0) > 0 {
                format!("{}/{}", v["strict"][0], v["strict"][1])
            } else {
                "—".to_string()
            };
            let fmt = |key: &str| {
                v[key]
                    .as_f64()
                    .map(|x| format!("{x:.2}"))
                    .unwrap_or_else(|| "—".into())
            };
            println!(
                "  {:<39} {:>11} {:>9} {:>10} {:>11}",
                clean(&format!(
                    "{} · {k}",
                    label.trim_end_matches(".summary.json")
                )),
                count,
                fmt("latency50"),
                fmt("latency95"),
                fmt("tokens_s")
            );
        }
    }
    Ok(())
}
fn line(msg: &str) -> Result<Option<String>> {
    print!("{msg}");
    io::stdout().flush()?;
    let mut s = String::new();
    if io::stdin().read_line(&mut s)? == 0 {
        return Ok(None);
    }
    Ok(Some(s.trim().to_owned()))
}
fn chat(p: &Profile, mode: Reasoning) -> Result<()> {
    let (think, max) = mode.limits();
    p.ready()?;
    println!("\n  {}  /clear  /exit", p.model);
    let mut history = Vec::new();
    while let Some(input) = line("\n  Вы › ")? {
        match input.as_str() {
            "/exit" | "/quit" => break,
            "/clear" => {
                history.clear();
                continue;
            }
            "" => continue,
            _ => {}
        }
        history.push(json!({"role":"user","content":input}));
        let stats = p.answer(&history, max, think, &mut io::stdout())?;
        stats.show();
        history.push(json!({"role":"assistant","content":stats.text}));
    }
    Ok(())
}
fn shell(list: &Profiles, mut current: String) -> Result<()> {
    loop {
        status(list, &current);
        println!("  1  Чат     2  Быстрый тест     3  Полный тест     4  Результаты\n  5  Выбрать работающий профиль    6  Переключить движок\n  7  Восстановить C из файла Ghidra   0  Выход");
        let Some(s) = line("  › ")? else { break };
        let result = match s.as_str() {
            "0" | "q" | "exit" => break,
            "1" => chat(lookup(list, &current)?, Reasoning::default()),
            "2" | "3" => check(
                lookup(list, &current)?,
                &current,
                if s == "2" { "quick" } else { "full" },
                None,
                None,
                None,
            ),
            "4" => results(),
            "7" => {
                let Some(path) = line("  Путь к файлу с псевдокодом › ")?
                else {
                    break;
                };
                recover(
                    lookup(list, &current)?,
                    Some(PathBuf::from(path.trim_matches('"'))),
                    None,
                    None,
                    "func0",
                    Reasoning::default(),
                )
            }
            "5" | "6" => {
                let Some(k) = line("  Профиль › ")? else {
                    break;
                };
                if s == "6"
                    && line("  Это может выгрузить текущую модель с GPU. Переключить? [y/N] ")?
                        .as_deref()
                        != Some("y")
                {
                    continue;
                }
                select(list, &k, s == "6").map(|_| current = k)
            }
            _ => continue,
        };
        if let Err(e) = result {
            eprintln!("  {e:#}")
        }
    }
    Ok(())
}
fn main() -> Result<()> {
    let args = Cli::parse();
    let against_root = env::current_dir()?;
    env::set_current_dir(home()?)?;
    let list = load()?;
    let current = args
        .profile
        .or_else(|| {
            fs::read_to_string("active.local")
                .ok()
                .map(|s| s.trim().to_owned())
        })
        .unwrap_or_else(|| "qwen".into());
    match args.command {
        None if io::stdin().is_terminal() => shell(&list, current)?,
        None | Some(Action::Status) => status(&list, &current),
        Some(Action::Use { name }) => select(&list, &name, false)?,
        Some(Action::Switch { name }) => select(&list, &name, true)?,
        Some(Action::Results) => results()?,
        Some(Action::Compare { first, second }) => compare(&first, &second)?,
        Some(Action::Chat { mode }) => chat(lookup(&list, &current)?, mode)?,
        Some(Action::InstallGhidra) => ghidra::install()?,
        Some(Action::Ghidra {
            file,
            function,
            mode,
            extract_only,
        }) => ghidra::run(
            lookup(&list, &current)?,
            &against_root.join(file),
            &function,
            mode,
            extract_only,
        )?,
        Some(Action::Recover {
            local_only,
            file,
            asm,
            arch,
            name,
            mode,
        }) => {
            if local_only {
                ghidra::local(lookup(&list, &current)?)?;
            }
            recover(
                lookup(&list, &current)?,
                file.map(|p| against_root.join(p)),
                asm.map(|p| against_root.join(p)),
                arch,
                &name,
                mode,
            )?;
        }
        Some(Action::Ask {
            prompt,
            mode,
            max,
            messages,
            stats_json,
        }) => {
            let (think, max) = if mode.think65 {
                (true, api::DEEP_TOTAL)
            } else {
                (mode.think, max)
            };
            use std::io::Read;
            let mut query = prompt.unwrap_or_default();
            if query.is_empty() {
                io::stdin().read_to_string(&mut query)?;
            }
            ensure!(
                !query.trim().is_empty() && max > 0,
                "Нужен запрос и положительный лимит"
            );
            let input = if messages {
                parse_messages(&query)?
            } else {
                vec![json!({"role":"user","content":query})]
            };
            let profile = lookup(&list, &current)?;
            profile.ready()?;
            let reply = profile.answer(&input, max, think, &mut io::stdout())?;
            if stats_json {
                eprintln!(
                    "{}",
                    json!({"model":profile.model,"seconds":reply.seconds,"ttft":reply.first,"text_s":reply.visible,"usage":reply.usage,"finish":reply.finish})
                );
            } else {
                reply.show();
            }
        }
        Some(Action::Check {
            suite,
            name,
            against,
            workers,
        }) => check(
            lookup(&list, &current)?,
            &current,
            &suite,
            name,
            against.map(|p| against_root.join(p)),
            workers,
        )?,
        Some(Action::Add {
            name,
            url,
            model,
            backend,
        }) => {
            ensure!(
                valid(&name) && !list.contains_key(&name),
                "Недопустимое или занятое имя"
            );
            let p = Profile {
                backend,
                url,
                model,
                engine: "OpenAI API".into(),
                start: None,
            };
            p.validate()?;
            let mut custom: Profiles = list
                .into_iter()
                .filter(|(_, p)| p.start.is_none())
                .collect();
            custom.insert(name.clone(), p);
            fs::write(
                "profiles.local.json",
                serde_json::to_string_pretty(&custom)?,
            )?;
            println!("  Добавлен {name}. Проверка: rengine -p {name} check smoke");
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn safe_profile_names() {
        for s in ["", ".", "../bogus", "x/y", "-s"] {
            assert!(!valid(s))
        }
        assert!(valid("inkling-2.0"))
    }
    #[test]
    fn prepared_messages() {
        let v =
            parse_messages(r#"[{"role":"system","content":"A"},{"role":"user","content":"B"}]"#)
                .unwrap();
        assert_eq!(v[1]["content"], "B");
        assert!(parse_messages("[]").is_err());
        assert!(parse_messages(r#"[{"role":"tool","content":"X"}]"#).is_err());
        assert!(Cli::try_parse_from(["re", "ask", "--messages", "plain"]).is_err());
    }
    #[test]
    fn deep_cli() {
        for args in [
            vec!["re", "chat"],
            vec!["re", "ghidra", "sample.o"],
            vec!["re", "recover"],
            vec!["re", "ask"],
        ] {
            let mut deep = args.clone();
            deep.push("--think65");
            assert!(Cli::try_parse_from(&deep).is_ok());
            deep.push("--think");
            assert!(Cli::try_parse_from(&deep).is_err());
        }
        assert!(Cli::try_parse_from(["re", "ask", "--think65", "--max", "10"]).is_err());
    }
    #[test]
    fn builtin_profiles() {
        let list: Profiles = serde_json::from_str(include_str!("../profiles.json")).unwrap();
        for profile in list.values() {
            profile.validate().unwrap();
        }
    }
}
