//! `axondeck-probe.exe claude-hook`：Claude Code 的 hook 執行檔。
//!
//! Claude 每個事件用 stdin 送一大包 JSON，SessionStart／UserPromptSubmit 的 **stdout 會被塞進
//! 模型上下文**。所以這支：
//! - 任何情況都 **exit 0、stdout 一個字都不寫**（寫了 Claude 會把垃圾當對話的一部分）
//! - 只把歸約用得到的幾個欄位寫到「exe 旁邊的 events/」，main 再去監看
//!
//! `CLAUDE_JOB_DIR` 有值代表這是 Agent View 的背景 job，環境變數是從前景終端機繼承的，
//! 記到那個終端機上會張冠李戴，直接丟掉。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

/// stdin 上限。超過就整筆丟掉（不解析半包）。
pub const MAX_STDIN: usize = 4 * 1024 * 1024;
/// 跟 `claude-hooks.js` 的 `MAX_TASKS` 同一個數字
const MAX_TASKS: usize = 32;
// 已接回的舊宿主／shell 還帶著舊環境變數，新 hook 也要能讀出分頁 ID。
const LEGACY_TERMINAL_ID: &str = "VOICEINK_TERMINAL_ID";

/// 跟 `host.rs` 的 `valid_id`、`store.js` 的工作階段 id 同一條：`t_...` 以及測試用的短 id。
pub fn valid_terminal_id(id: &str) -> bool {
    (1..=80).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// 不該寫事件檔：id 不合法，或這是背景 job。
pub fn should_drop(terminal_id: &str, job_dir: &str) -> bool {
    !valid_terminal_id(terminal_id) || !job_dir.is_empty()
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct HookRecord {
    pub v: u32,
    #[serde(rename = "terminalId")]
    pub terminal_id: String,
    pub event: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "transcriptPath")]
    pub transcript_path: String,
    #[serde(rename = "notificationType")]
    pub notification_type: String,
    #[serde(rename = "toolName")]
    pub tool_name: String,
    pub source: String,
    pub reason: String,
    /// Stop 時還在跑的背景工作 `<type>:<id>`；指令內容不落盤
    pub tasks: Vec<String>,
    pub at: u64,
}

fn field(obj: &serde_json::Map<String, Value>, key: &str) -> String {
    match obj.get(key).and_then(Value::as_str) {
        Some(text) if text.len() <= 4096 && !text.chars().any(|c| c.is_control()) => text.to_string(),
        _ => String::new(),
    }
}

/// `background_tasks` 只留種類與 id；超過上限的不收。
fn tasks(obj: &serde_json::Map<String, Value>) -> Vec<String> {
    let Some(list) = obj.get("background_tasks").and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(Value::as_object)
        .map(|task| (field(task, "type"), field(task, "id")))
        .filter(|(kind, id)| !kind.is_empty() && !id.is_empty() && kind.len() + id.len() < 200)
        .map(|(kind, id)| format!("{kind}:{id}"))
        .take(MAX_TASKS)
        .collect()
}

/// 只留下歸約要的欄位。使用者的 prompt、工具參數那些不落盤。
pub fn parse_record(raw: &[u8], terminal_id: &str, at: u64) -> Option<HookRecord> {
    let raw = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);
    let value: Value = serde_json::from_slice(raw).ok()?;
    let obj = value.as_object()?;
    let event = field(obj, "hook_event_name");
    if event.is_empty() {
        return None;
    }
    Some(HookRecord {
        v: 1,
        terminal_id: terminal_id.to_string(),
        event,
        session_id: field(obj, "session_id"),
        transcript_path: field(obj, "transcript_path"),
        notification_type: field(obj, "notification_type"),
        tool_name: field(obj, "tool_name"),
        source: field(obj, "source"),
        reason: field(obj, "reason"),
        tasks: tasks(obj),
        at,
    })
}

/// 讀到 `max` 為止。超過就把剩下的也讀完（不然 Claude 寫 stdin 會被中途掐掉），然後回錯、整筆丟棄。
pub fn read_capped(input: &mut impl Read, max: usize) -> Result<Vec<u8>, ()> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = input.read(&mut chunk).map_err(|_| ())?;
        if n == 0 {
            return Ok(buf);
        }
        if buf.len().saturating_add(n) > max {
            while input.read(&mut chunk).unwrap_or(0) > 0 {}
            return Err(());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn drain_stdin() {
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let mut chunk = [0u8; 8192];
    while input.read(&mut chunk).unwrap_or(0) > 0 {}
}

/// 先寫 `.tmp` 再 rename，main 不會掃到半份 JSON。
pub fn write_record(dir: &Path, rec: &HookRecord, millis: u64, pid: u32) -> std::io::Result<PathBuf> {
    fs_create(dir)?;
    let name = format!("{millis}-{pid}.json");
    let dest = dir.join(&name);
    let tmp = dir.join(format!("{name}.tmp"));
    let body = serde_json::to_vec(rec).map_err(|err| std::io::Error::new(std::io::ErrorKind::Other, err))?;
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, &dest)?;
    Ok(dest)
}

fn fs_create(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)
}

fn events_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.parent()?.join("events"))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Claude 呼叫的進入點。失敗也是 0：hook 報錯會卡住使用者的那一輪。
pub fn run() -> i32 {
    let _ = std::panic::catch_unwind(|| {
        let id = std::env::var("AXONDECK_TERMINAL_ID").or_else(|_| std::env::var(LEGACY_TERMINAL_ID)).unwrap_or_default();
        let job = std::env::var("CLAUDE_JOB_DIR").unwrap_or_default();
        if should_drop(&id, &job) {
            drain_stdin();
            return;
        }
        let stdin = std::io::stdin();
        let mut input = stdin.lock();
        let Ok(raw) = read_capped(&mut input, MAX_STDIN) else { return };
        let at = now_ms();
        let Some(rec) = parse_record(&raw, &id, at) else { return };
        let Some(dir) = events_dir() else { return };
        let _ = write_record(&dir, &rec, at, std::process::id());
    });
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::io::Cursor;

    proptest! {
        /// 使用者打的字、指令內容一個字都不落盤；要留的欄位原樣留下
        #[test]
        fn only_the_small_fields_are_kept(event in "[A-Za-z]{1,20}", session in "[a-f0-9-]{0,36}", secret in "秘密[a-z]{6}", at: u64, kinds in prop::collection::vec("[a-z]{1,8}", 0..5)) {
            let tasks: Vec<_> = kinds.iter().map(|kind| serde_json::json!({ "id": "b1", "type": kind, "command": secret })).collect();
            let raw = serde_json::json!({ "hook_event_name": event, "session_id": session, "prompt": secret, "tool_input": { "command": secret }, "background_tasks": tasks });
            let record = parse_record(raw.to_string().as_bytes(), "t_ab", at).unwrap();
            prop_assert_eq!((&record.event, &record.session_id, record.at), (&event, &session, at));
            prop_assert_eq!(&record.tasks, &kinds.iter().map(|kind| format!("{kind}:b1")).collect::<Vec<_>>());
            prop_assert!(!serde_json::to_string(&record).unwrap().contains(&secret));
        }

        #[test]
        fn garbage_is_dropped_not_fatal(raw in prop::collection::vec(any::<u8>(), 0..80)) {
            prop_assert!(parse_record(&raw, "t_ab", 1).is_none_or(|record| !record.event.is_empty()));
        }

        /// 編號會變成檔名：只有英數、底線、減號能過；背景工作一律不寫
        #[test]
        fn ids_cannot_escape_the_folder(good in "[A-Za-z0-9_-]{1,80}", bad in "[^A-Za-z0-9_-]", job in ".{1,8}") {
            prop_assert!(!should_drop(&good, "") && should_drop(&good, &job));
            prop_assert!(should_drop(&format!("{good}{bad}"), "") && should_drop("", "") && should_drop(&"t".repeat(81), ""), "編號");
        }

        /// 超過上限整筆不要，但一定讀完（不然 Claude 會卡住）
        #[test]
        fn input_is_always_read_to_the_end(data in prop::collection::vec(any::<u8>(), 0..20_000), max in 0usize..20_000) {
            let mut input = Cursor::new(data.clone());
            prop_assert_eq!(read_capped(&mut input, max).ok(), (data.len() <= max).then_some(data.clone()));
            prop_assert_eq!(input.position() as usize, data.len());
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(16))]
        /// 資料夾裡只看得到寫完的檔
        #[test]
        fn records_appear_whole(event in "[A-Za-z]{1,20}", millis: u64, pid: u32) {
            let dir = std::env::temp_dir().join(format!("vi-hook-{}-write", std::process::id()));
            let record = parse_record(serde_json::json!({ "hook_event_name": event }).to_string().as_bytes(), "t_ab", 7).unwrap();
            let path = write_record(&dir, &record, millis, pid).unwrap();
            let names: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|entry| entry.path()).collect();
            let back: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            std::fs::remove_file(&path).unwrap();
            std::fs::remove_dir(&dir).unwrap();
            prop_assert_eq!(names, vec![path]);
            prop_assert_eq!(back["event"].as_str(), Some(event.as_str()));
        }
    }
}
