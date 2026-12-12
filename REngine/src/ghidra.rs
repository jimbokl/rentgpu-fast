use crate::{recover, Profile};
use anyhow::{bail, ensure, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use std::{env, fs};

const SCRIPT: &str = "REngineRecover.java";
const LAUNCH: &str = if cfg!(windows) {
    "support/analyzeHeadless.bat"
} else {
    "support/analyzeHeadless"
};

pub fn local(p: &Profile) -> Result<()> {
    let url = reqwest::Url::parse(&p.url)?;
    ensure!(
        matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost")),
        "Для интеграции Ghidra нужен локальный сервер"
    );
    Ok(())
}

pub fn install() -> Result<()> {
    let folder = env::home_dir()
        .context("Нет домашнего каталога")?
        .join("ghidra_scripts");
    fs::create_dir_all(&folder)?;
    let dest = folder.join(SCRIPT);
    let code = include_bytes!("../ghidra/REngineRecover.java");
    if dest.exists() {
        ensure!(
            fs::read(&dest)? == code,
            "Существует другая версия {}. Сохраните её отдельно.",
            dest.display()
        );
    } else {
        use std::io::Write;
        fs::File::create_new(&dest)?.write_all(code)?;
    }
    let exe = env::current_exe()?;
    let path = folder.join(".rengine-cli-path");
    ensure!(!path.is_symlink(), "Неверный путь к настройкам");
    fs::write(path, exe.to_str().context("Нужен путь UTF-8")?)?;
    println!(
        "  {}\n  Ghidra → Script Manager → Refresh → REngineRecover",
        dest.display()
    );
    Ok(())
}

fn launcher() -> Result<PathBuf> {
    for var in ["RENGINE_GHIDRA", "GHIDRA_HOME", "GHIDRA_INSTALL_DIR"] {
        if let Some(dir) = env::var_os(var) {
            let path = PathBuf::from(dir).join(LAUNCH);
            ensure!(path.is_file(), "Проверьте {var}");
            return Ok(path);
        }
    }
    let mut options = vec![];
    for root in [
        r"C:\tools",
        r"C:\Program Files\Ghidra",
        "/opt",
        "/usr/local/share",
    ] {
        if let Ok(files) = fs::read_dir(root) {
            for file in files.flatten() {
                let name = file.file_name().to_string_lossy().to_ascii_lowercase();
                let path = file.path().join(LAUNCH);
                if (name == "ghidra" || name.starts_with("ghidra_")) && path.is_file() {
                    options.push(path);
                }
            }
        }
    }
    options.sort();
    options
        .pop()
        .context("Задайте RENGINE_GHIDRA — каталог установки Ghidra")
}

fn valid_function(name: &str) -> bool {
    if let Some(hex) = name.strip_prefix("0x") {
        return !hex.is_empty() && hex.len() <= 16 && hex.bytes().all(|c| c.is_ascii_hexdigit());
    }
    name.len() <= 128
        && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

struct Project {
    root: PathBuf,
    path: PathBuf,
}
impl Project {
    fn new() -> Result<Self> {
        let root = env::current_dir()?.join("work");
        fs::create_dir_all(&root)?;
        ensure!(!root.is_symlink(), "Каталог work не должен быть ссылкой");
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let path = root.join(format!("tmp-{}-{timestamp}", std::process::id()));
        fs::create_dir(&path)?;
        Ok(Self { root, path })
    }
}
impl Drop for Project {
    fn drop(&mut self) {
        if let (Ok(root), Ok(child)) = (self.root.canonicalize(), self.path.canonicalize()) {
            if child.parent() == Some(root.as_path()) && !self.path.is_symlink() {
                if let Err(e) = fs::remove_dir_all(&child) {
                    eprintln!(
                        "Не удалось убрать временный проект {} · {e}",
                        child.display()
                    );
                }
            }
        }
    }
}

pub fn run(
    profile: &Profile,
    file: &Path,
    function: &str,
    mode: crate::Reasoning,
    extract_only: bool,
) -> Result<()> {
    ensure!(
        valid_function(function),
        "Укажите имя функции C или адрес 0x..."
    );
    ensure!(file.is_file(), "Не удалось открыть файл {}", file.display());
    if !extract_only {
        local(profile)?;
        profile.ready()?;
    }
    let launch = launcher()?;
    let temp = Project::new()?;
    let dir = &temp.path;
    let input = dir.join("input.bin");
    let script_path = env::current_dir()?.join("ghidra");
    if cfg!(windows) {
        for p in [&launch, dir, &script_path] {
            ensure!(
                !p.to_string_lossy()
                    .contains(['&', '|', '%', '!', '^', '<', '>', '"', '\r', '\n']),
                "Путь не поддерживается командным файлом Ghidra"
            );
        }
    }
    fs::copy(file, &input)?;
    eprintln!("  Ghidra · анализ функции {function}");
    let result = Command::new(launch)
        .arg(dir)
        .args(["recovery", "-import"])
        .arg(&input)
        .args([
            "-max-cpu",
            "4",
            "-analysisTimeoutPerFile",
            "180",
            "-scriptPath",
        ])
        .arg(script_path)
        .args(["-postScript", SCRIPT, "export"])
        .arg(dir)
        .arg(function)
        .arg("-deleteProject")
        .env_remove("RETEST_API_KEY")
        .output()
        .context("Не удалось запустить analyzeHeadless")?;
    let log = format!(
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    if !result.status.success() || !log.contains("RENGINE_EXPORTED ") {
        let clue = log
            .lines()
            .rev()
            .find(|line| {
                line.contains("Exception:") || line.contains("ERROR") || line.contains("error:")
            })
            .or_else(|| log.lines().rev().find(|s| !s.trim().is_empty()))
            .unwrap_or("Проверьте Ghidra и JDK");
        bail!("Ghidra · {}", crate::clean(clue));
    }
    let arch = fs::read_to_string(dir.join("arch.txt"))?;
    let entry = fs::read_to_string(dir.join("entry.txt"))?;
    let source = dir.join("pseudo.c");
    eprintln!("  {arch} · 0x{entry}");
    if extract_only {
        println!("{}", crate::clean(&fs::read_to_string(source)?));
        return Ok(());
    }
    recover(
        profile,
        Some(source),
        Some(dir.join("asm.txt")),
        (arch != "unknown").then_some(arch),
        "func0",
        mode,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn valid_selectors() {
        for name in ["main", "func0", "_entry", "0x401020", "0xABCD"] {
            assert!(valid_function(name));
        }
        for name in [
            "",
            "0x",
            "0xZZ",
            "0x12345678901234567",
            "bad name",
            "name&dir",
            "../x",
            "-deleteProject",
        ] {
            assert!(!valid_function(name));
        }
    }
    #[test]
    fn loopback_only() {
        let mut profile:Profile=serde_json::from_value(serde_json::json!({"backend":"generic","url":"http://127.0.0.1:8123/v1","model":"test","engine":"local"})).unwrap();
        assert!(local(&profile).is_ok());
        profile.url = "https://localhost.example.org/v1".to_string();
        assert!(local(&profile).is_err());
    }
}
