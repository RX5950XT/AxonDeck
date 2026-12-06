//! `axondeck-probe statusline`：Claude Code／Antigravity CLI／Grok 共用的狀態列。
//!
//! stdin 收 CLI 給的一包 JSON，stdout 印一行：`模型 [think:強度] | 資料夾 | ctx:已用/上限 (%) | cache:命中率% 至HH:MM`。
//! 缺的欄位那段就不印；JSON 壞掉印 `Unknown | ?`。一律 exit 0（非 0 會讓 CLI 把狀態列整個藏起來）。
//!
//! 快取：Claude Code 給 `prompt_cache`（整段對話的命中率＋過期時間）；Antigravity 只給
//! 最近一次請求的 `context_window.current_usage`，只算得出命中率；Grok 兩者都沒有。

use std::io::{Read, Write};

use chrono::{Local, TimeZone};
use serde_json::{Map, Value};

const MAX_STDIN: u64 = 4 * 1024 * 1024;
const MAX_TEXT: usize = 512;
const FALLBACK: &str = "Unknown | ?";

pub fn run() -> i32 {
    let mut raw = Vec::new();
    let read = std::io::stdin().take(MAX_STDIN + 1).read_to_end(&mut raw);
    let line = if read.is_err() || raw.len() as u64 > MAX_STDIN {
        FALLBACK.to_string()
    } else {
        render(&raw, Local::now().timestamp(), &|secs| {
            Local.timestamp_opt(secs, 0).single().map(|t| t.format("%H:%M").to_string())
        })
    };
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.flush();
    0
}

/// 控制字元換成空白，免得 CLI 給的字串把終端機跳脫序列帶進狀態列。
fn text(value: Option<&Value>) -> Option<String> {
    let s = value?.as_str()?;
    if s.is_empty() {
        return None;
    }
    Some(s.chars().take(MAX_TEXT).map(|c| if c.is_control() { ' ' } else { c }).collect())
}

fn num(value: Option<&Value>) -> Option<f64> {
    value?.as_f64().filter(|n| n.is_finite())
}

fn fmt_num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 { format!("{}", n as i64) } else { format!("{n}") }
}

fn model_part(root: &Map<String, Value>) -> String {
    let model = root.get("model");
    let name = text(model.and_then(|m| m.get("display_name"))).unwrap_or_else(|| "Unknown".into());
    let effort = text(root.get("effort").and_then(|e| e.get("level")))
        .or_else(|| text(model.and_then(|m| m.get("effort"))));
    let thinking = root.get("thinking").and_then(|t| t.get("enabled")).and_then(Value::as_bool) == Some(true);
    match effort {
        Some(level) => format!("{name} [think:{level}]"),
        None if thinking => format!("{name} [thinking]"),
        None => name,
    }
}

fn ctx_part(cw: Option<&Value>) -> Option<String> {
    let cw = cw?;
    let total = num(cw.get("context_window_size")).filter(|t| *t > 0.0)?;
    let used = num(cw.get("context_tokens")).or_else(|| num(cw.get("total_input_tokens"))).unwrap_or(0.0);
    Some(format!("ctx:{}/{} ({}%)", fmt_num(used), fmt_num(total), (used * 100.0 / total).round()))
}

fn cache_part(root: &Map<String, Value>, now: i64, clock: &dyn Fn(i64) -> Option<String>) -> Option<String> {
    let pc = root.get("prompt_cache").filter(|v| v.is_object());
    let hit = match pc.and_then(|p| num(p.get("hit_ratio"))) {
        Some(ratio) => ratio,
        None => {
            let cu = root.get("context_window")?.get("current_usage")?;
            let read = num(cu.get("cache_read_input_tokens")).unwrap_or(0.0);
            let total = num(cu.get("input_tokens")).unwrap_or(0.0)
                + read
                + num(cu.get("cache_creation_input_tokens")).unwrap_or(0.0);
            if total <= 0.0 {
                return None;
            }
            read / total
        }
    };
    let expiry = match pc.and_then(|p| num(p.get("expires_at")).map(|at| (p, at as i64))) {
        None => String::new(),
        Some((p, at)) if p.get("warm").and_then(Value::as_bool) == Some(false) || at <= now => " 已過期".into(),
        Some((_, at)) => clock(at).map(|hm| format!(" 至{hm}")).unwrap_or_default(),
    };
    Some(format!("cache:{}%{expiry}", (hit * 100.0).round()))
}

/// 純函式：`clock` 把 epoch 秒換成本地 HH:MM，測試時換成固定時區。
pub fn render(raw: &[u8], now: i64, clock: &dyn Fn(i64) -> Option<String>) -> String {
    let Ok(Value::Object(root)) = serde_json::from_slice::<Value>(raw) else {
        return FALLBACK.to_string();
    };
    let cwd = text(root.get("cwd"))
        .or_else(|| text(root.get("workspace").and_then(|w| w.get("current_dir"))))
        .unwrap_or_else(|| "?".into());
    let parts = [
        Some(model_part(&root)),
        Some(cwd),
        ctx_part(root.get("context_window")),
        cache_part(&root, now, clock),
    ];
    parts.into_iter().flatten().collect::<Vec<_>>().join(" | ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(secs: i64) -> Option<String> {
        chrono::DateTime::from_timestamp(secs, 0).map(|t| t.format("%H:%M").to_string())
    }

    fn r(json: &str, now: i64) -> String {
        render(json.as_bytes(), now, &utc)
    }

    #[test]
    fn claude_full() {
        let json = r#"{"model":{"display_name":"Opus 5.5"},"effort":{"level":"high"},"cwd":"D:\\w",
          "context_window":{"total_input_tokens":309449,"context_window_size":1000000,"used_percentage":77},
          "prompt_cache":{"warm":true,"hit_ratio":0.8902,"expires_at":3600}}"#;
        assert_eq!(r(json, 0), "Opus 5.5 [think:high] | D:\\w | ctx:309449/1000000 (31%) | cache:89% 至01:00");
        assert_eq!(r(json, 3600), "Opus 5.5 [think:high] | D:\\w | ctx:309449/1000000 (31%) | cache:89% 已過期");
    }

    #[test]
    fn agy_uses_current_usage() {
        let json = r#"{"model":{"display_name":"Gemini","effort":"low"},"cwd":"D:/x","context_window":{"total_input_tokens":5000,
          "context_window_size":1000000,"current_usage":{"input_tokens":1000,"cache_read_input_tokens":4000}}}"#;
        assert_eq!(r(json, 0), "Gemini [think:low] | D:/x | ctx:5000/1000000 (1%) | cache:80%");
    }

    #[test]
    fn grok_and_broken_input() {
        assert_eq!(r(r#"{"model":{"display_name":"Grok"},"workspace":{"current_dir":"D:/x"},"thinking":{"enabled":true}}"#, 0),
            "Grok [thinking] | D:/x");
        assert_eq!(r("", 0), FALLBACK);
        assert_eq!(r("[1]", 0), FALLBACK);
        assert_eq!(r(r#"{"cwd":"a\u001b[31mb"}"#, 0), "Unknown | a [31mb");
    }
}
