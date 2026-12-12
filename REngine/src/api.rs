use anyhow::{bail, ensure, Context, Result};
use reqwest::{blocking::Client, redirect::Policy, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::time::{Duration, Instant};

pub const DEEP_TOTAL: u32 = 65_000 + 1536;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub backend: String,
    pub url: String,
    pub model: String,
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
}
impl Profile {
    pub fn validate(&self) -> Result<()> {
        let u = Url::parse(&self.url)?;
        ensure!(
            matches!(u.scheme(), "http" | "https")
                && u.host_str().is_some()
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none(),
            "Укажите URL API без пароля и параметров"
        );
        ensure!(
            matches!(self.backend.as_str(), "generic" | "qwen" | "rosetta"),
            "Укажите backend generic, qwen или rosetta"
        );
        ensure!(
            !self.model.trim().is_empty() && !self.model.chars().any(char::is_control),
            "Пустое или неверное имя модели"
        );
        Ok(())
    }

    fn client(&self, timeout: u64) -> Result<Client> {
        self.validate()?;
        let mut builder = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(timeout))
            .connect_timeout(Duration::from_secs(3));
        if matches!(
            Url::parse(&self.url)?.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        ) {
            builder = builder.no_proxy();
        }
        Ok(builder.build()?)
    }

    fn request(&self, req: reqwest::blocking::RequestBuilder) -> reqwest::blocking::RequestBuilder {
        if let Ok(key) = std::env::var("RETEST_API_KEY") {
            if self.start.is_none() && !key.is_empty() {
                return req.bearer_auth(key);
            }
        }
        req
    }

    pub fn models(&self, fast: bool) -> Result<Vec<String>> {
        let url = format!("{}/models", self.url.trim_end_matches('/'));
        let mut req = self.request(self.client(5)?.get(url));
        if fast {
            req = req.timeout(Duration::from_millis(250));
        }
        let result: Value = req.send()?.error_for_status()?.json()?;
        Ok(result["data"]
            .as_array()
            .context("Нет списка /models")?
            .iter()
            .filter_map(|m| m["id"].as_str().map(str::to_owned))
            .collect())
    }

    pub fn ready(&self) -> Result<()> {
        let names = self.models(false)?;
        ensure!(
            names.contains(&self.model),
            "Сервер загрузил другую модель: {:?}",
            names
        );
        Ok(())
    }

    fn body(&self, messages: &[Value], max: u32, think: bool) -> Value {
        let deep =
            think && (matches!(self.start.as_deref(), Some("deep" | "long")) || max == DEEP_TOTAL);
        let max = if deep { DEEP_TOTAL } else { max };
        let mut body = json!({"model":self.model,"messages":messages,"temperature":0,"max_tokens":max,"stream":true,"stream_options":{"include_usage":true}});
        match self.backend.as_str() {
            "qwen" => body["chat_template_kwargs"] = json!({"enable_thinking":think}),
            "rosetta" => {
                body["chat_template_kwargs"] =
                    json!({"enable_thinking":think,"reasoning_effort":if think{0.95}else{0.0}})
            }
            _ => {}
        }
        if deep {
            body["thinking_budget_tokens"] = json!(65_000);
            body["enable_thinking"] = json!(true);
            if self.backend == "qwen" {
                body["reasoning_effort"] = json!("high");
            }
        }
        body
    }

    pub fn answer(
        &self,
        messages: &[Value],
        max: u32,
        think: bool,
        out: &mut impl Write,
    ) -> Result<Stats> {
        if think && max == DEEP_TOTAL {
            ensure!(
                matches!(self.start.as_deref(), Some("qwen" | "deep" | "long")),
                "Для 65K выберите qwen или rosetta-65k"
            );
        }
        let req = self
            .request(self.client(if think { 3600 } else { 600 })?.post(format!(
                "{}/chat/completions",
                self.url.trim_end_matches('/')
            )))
            .json(&self.body(messages, max, think));
        let start = Instant::now();
        let resp = req.send()?.error_for_status()?;
        stream(BufReader::new(resp), out, start)
    }
}

#[derive(Default, Debug)]
pub struct Stats {
    pub text: String,
    pub tokens: Option<u64>,
    pub first: Option<f64>,
    pub visible: Option<f64>,
    pub usage: Value,
    pub seconds: f64,
    pub finish: String,
}
impl Stats {
    pub fn show(&self) {
        let first = self
            .first
            .map(|t| format!("{:.0} мс", t * 1000.))
            .unwrap_or_else(|| "—".into());
        let rate = self
            .tokens
            .map(|n| {
                format!(
                    "{} токенов · {:.1} ток/с с обработкой входа",
                    n,
                    n as f64 / self.seconds.max(0.000001)
                )
            })
            .unwrap_or_else(|| "нет счётчика токенов".into());
        eprintln!(
            "\n\n  Первый токен {first} · {:.2} с · {rate} · {}",
            self.seconds, self.finish
        );
    }
}
pub fn clean(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}
fn stream(input: impl BufRead, out: &mut impl Write, start: Instant) -> Result<Stats> {
    let mut res = Stats::default();
    let mut done = false;
    for line in input.lines() {
        let line = line?;
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        if data.trim() == "[DONE]" {
            done = true;
            break;
        }
        let event: Value = serde_json::from_str(data.trim())?;
        if !event["error"].is_null() {
            bail!("Сервер сообщил об ошибке генерации")
        }
        if let Some(n) = event["usage"]["completion_tokens"].as_u64() {
            res.usage = event["usage"].clone();
            res.tokens = Some(n)
        }
        let c = &event["choices"][0];
        let delta = &c["delta"];
        if let Some(reason) = c["finish_reason"].as_str() {
            res.finish = clean(reason)
        }
        if res.first.is_none()
            && ["reasoning", "reasoning_content", "content"]
                .iter()
                .any(|k| delta[*k].as_str().is_some_and(|s| !s.is_empty()))
        {
            res.first = Some(start.elapsed().as_secs_f64());
        }
        if let Some(text) = delta["content"].as_str() {
            if res.visible.is_none() && !text.is_empty() {
                res.visible = Some(start.elapsed().as_secs_f64());
            }
            res.text.push_str(text);
            out.write_all(clean(text).as_bytes())?;
            out.flush()?;
        }
    }
    res.seconds = start.elapsed().as_secs_f64();
    ensure!(
        done && !res.finish.is_empty(),
        "Поток остановился до подтверждения завершения"
    );
    ensure!(
        !res.text.trim().is_empty(),
        "Модель не вернула текст (завершение {}, токенов {}). Попробуйте прямой ответ без --think.",
        res.finish,
        res.tokens.unwrap_or_default()
    );
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn profile(backend: &str) -> Profile {
        Profile {
            backend: backend.into(),
            url: "http://127.0.0.1:8098/v1".into(),
            model: "m".into(),
            engine: "test".into(),
            start: None,
        }
    }
    #[test]
    fn deep_reserves_output() {
        let mut p = profile("rosetta");
        p.start = Some("deep".into());
        let deep = p.body(&[], 4096, true);
        assert_eq!(deep["thinking_budget_tokens"], 65000);
        assert_eq!(deep["max_tokens"], 66536);
        assert!(p
            .body(&[], 1536, false)
            .get("thinking_budget_tokens")
            .is_none());
    }
    #[test]
    fn no_thinking_leak() {
        let body="data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hidden\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\ndata: {\"usage\":{\"completion_tokens\":10},\"choices\":[]}\ndata: [DONE]\n";
        let mut buf = Vec::new();
        let r = stream(body.as_bytes(), &mut buf, Instant::now()).unwrap();
        assert_eq!(buf, b"ok");
        assert_eq!(r.text, "ok");
        assert_eq!(r.tokens, Some(10));
        assert_eq!(r.usage["completion_tokens"], 10);
        assert!(r.visible.is_some() && r.visible >= r.first);
    }
    #[test]
    fn empty_length_is_an_error() {
        let s = "data: {\"choices\":[{\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n";
        assert!(stream(s.as_bytes(), &mut Vec::new(), Instant::now()).is_err());
    }
    #[test]
    fn incomplete_sse() {
        assert!(stream(&b"data: {}"[..], &mut Vec::new(), Instant::now()).is_err())
    }
    #[test]
    fn reject_url_credentials() {
        let mut p = profile("generic");
        p.url = "https://a:b@host/v1".into();
        assert!(p.validate().is_err())
    }
    #[test]
    fn distinct_templates() {
        assert_eq!(
            profile("rosetta").body(&[], 1024, true)["chat_template_kwargs"]["reasoning_effort"],
            0.95
        );
        assert!(profile("generic")
            .body(&[], 1024, false)
            .get("chat_template_kwargs")
            .is_none());
        assert_eq!(
            profile("qwen").body(&[], 1024, false)["chat_template_kwargs"]["enable_thinking"],
            false
        )
    }
    #[test]
    fn terminal_safety() {
        assert_eq!(clean("ok\u{1b}\r\n"), "ok\n")
    }
}
