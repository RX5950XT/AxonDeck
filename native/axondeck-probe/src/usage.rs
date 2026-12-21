//! `axondeck-probe usage-scan <claude|codex|grok>`：用量統計的逐行解析（唯一實作；呼叫端是 `codeusage/scan.js`）。
//!
//! stdin 一份 JSON 工作清單 `[{ file, offset, state }]`（路徑全由 main 決定），
//! stdout 一份同順序的 `[{ next, state, events }]`。檔案之間互不相干，所以多執行緒一起讀。
//! 規則的回歸在 `scripts/test-code-usage.js`（直接跑這支執行檔）。
//!
//! 三家都是 JSONL，形狀完全不同，各有一個很容易搞錯的地方：
//! - **Claude Code**：`assistant` 訊息的 `message.usage`。同一則訊息會因為串流重複出現好幾行，
//!   要靠 `message.id`（或 `requestId`）去重，否則 token 會被算好幾倍。
//! - **Codex**：`token_count` 帶兩份數字——`total_token_usage` 是**累計**、`last_token_usage` 是**這一輪**。
//!   要加的是後者；把累計值逐行相加會得到天文數字。
//! - **Grok**：`turn_completed` 的 `usage` 是**這一輪的總量**，直接相加就對；自帶 `costUsdTicks`（1 USD = 1e10 ticks）。

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone};
use memchr::memmem;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 一行的長度上限：本機實測有 4.2MB 的單行（貼了整份大檔的工具結果），太小會把那一行的 usage 一起丟掉。
/// 只是防「整個檔案就是一行」的異常；不含 `"usage"` 的行在 parse 之前就被位元組比對擋掉了。
const MAX_LINE: usize = 16 * 1024 * 1024;
const USD_TICKS: f64 = 1e10;

#[derive(Deserialize, Serialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct State {
    seen: Vec<String>,
    model: String,
    replay: bool,
    is_fork: bool,
    session_start_ms: f64,
    last_total_tokens: f64,
    /// Grok：`[子 session id, 跑完了沒, 開的時間]`，見 `grok_track_subagent`
    subagents: Vec<(String, bool, f64)>,
    /// Grok：母那一輪沒含到、要讀它自己的檔照算的子代理
    count_children: Vec<String>,
}

#[derive(Deserialize)]
struct Job {
    file: String,
    offset: u64,
    #[serde(default)]
    state: State,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    ts: f64,
    model: String,
    input: f64,
    output: f64,
    reasoning: f64,
    cache_read: f64,
    cache_write: f64,
    cache_write1h: f64,
    requests: f64,
    cost_usd: Option<f64>,
    /// Claude 的訊息 id：resume／fork 會把舊訊息複製進新 session 檔，scan.js 靠它跨檔去重
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
}

#[derive(Serialize)]
struct Output {
    next: u64,
    state: State,
    events: Vec<Event>,
}

/// 跨行狀態：`seen` 要能查也要保留加入順序（JS 的 Set 存回游標時照插入順序）
struct Scan {
    st: State,
    seen: HashSet<String>,
}

impl Scan {
    fn first_time(&mut self, id: String) -> bool {
        if id.is_empty() {
            return true;
        }
        if !self.seen.insert(id.clone()) {
            return false;
        }
        self.st.seen.push(id);
        true
    }
}

// ===== JS 語意的小工具 =====

/// `Number(v)`；NaN 回 None
fn js_number(v: Option<&Value>) -> Option<f64> {
    let n = match v? {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { 0.0 } else { t.parse().ok()? }
        }
        Value::Array(a) if a.is_empty() => 0.0,
        Value::Array(a) if a.len() == 1 => js_number(a.first())?,
        _ => return None,
    };
    (!n.is_nan()).then_some(n)
}

/// 有限且非負，否則 0
fn num(v: Option<&Value>) -> f64 {
    js_number(v).filter(|n| n.is_finite() && *n >= 0.0).unwrap_or(0.0)
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)`（只處理記錄裡真的會出現的型別）
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{f:.0}"),
            _ => n.to_string(),
        },
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".into(),
        Value::Array(_) => String::new(),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `String(a || b || c || fallback)`
fn first_truthy(values: &[Option<&Value>], fallback: &str) -> String {
    values.iter().copied().find(|v| truthy(*v)).flatten().map_or_else(|| fallback.to_string(), js_string)
}

/// `Date.parse`：ISO 帶時區照時區、只有日期算 UTC、沒時區的日期時間算本地時間
fn parse_date(s: &str) -> f64 {
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return dt.timestamp_millis() as f64;
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(s, fmt) {
            return Local.from_local_datetime(&naive).earliest().map_or(0.0, |d| d.timestamp_millis() as f64);
        }
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .ok()
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .map_or(0.0, |d| d.and_utc().timestamp_millis() as f64)
}

/// ISO 字串或秒／毫秒數字 → 毫秒
fn to_ms(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() => if f > 1e11 { f } else { f * 1000.0 },
            _ => 0.0,
        },
        Some(Value::String(s)) => parse_date(s),
        _ => 0.0,
    }
}

/// UUIDv7 的時間：第 15 個字是 '7' 才算，前 48 位元是毫秒
fn uuidv7_ms(v: Option<&Value>) -> f64 {
    let Some(Value::String(s)) = v else { return 0.0 };
    let b = s.as_bytes();
    if !s.is_ascii() || b.len() < 36 || b[14] != b'7' {
        return 0.0;
    }
    // parseInt(hex, 16)：取開頭連續的十六進位字
    let hex: Vec<u8> = b[0..8].iter().chain(&b[9..13]).copied().take_while(u8::is_ascii_hexdigit).collect();
    std::str::from_utf8(&hex).ok().and_then(|h| u64::from_str_radix(h, 16).ok()).map_or(0.0, |n| n as f64)
}

fn is_obj(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Object(_) | Value::Array(_)))
}

fn at<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
    v.pointer(path)
}

// ===== 三家解析器 =====

/// `~/.claude/projects/<專案>/<session>.jsonl`：只有 `type: 'assistant'` 的行帶 `message.usage`。
/// `<synthetic>` 是 Claude Code 出錯／中斷時補的假訊息，不算。快取寫入分 5m／1h 兩種存活時間，價錢不同；
/// 沒有 `cache_creation` 細目（舊版）就整包當 5m。thinking 已含在 output 裡，另外記只是給人看。
fn claude(row: &Value, sc: &mut Scan) -> Vec<Event> {
    if at(row, "/type").and_then(Value::as_str) != Some("assistant") {
        return vec![];
    }
    let usage = at(row, "/message/usage");
    if !is_obj(usage) {
        return vec![];
    }
    let u = usage.unwrap();
    let model = first_truthy(&[at(row, "/message/model")], "unknown");
    if model.starts_with('<') {
        return vec![];
    }
    let id = first_truthy(&[at(row, "/message/id"), at(row, "/requestId"), at(row, "/uuid")], "");
    if !sc.first_time(id.clone()) {
        return vec![];
    }
    let write1h = num(at(u, "/cache_creation/ephemeral_1h_input_tokens"));
    let write_total = num(u.get("cache_creation_input_tokens"));
    vec![Event {
        ts: to_ms(row.get("timestamp")),
        model,
        input: num(u.get("input_tokens")),
        output: num(u.get("output_tokens")),
        reasoning: num(at(u, "/output_tokens_details/thinking_tokens")),
        cache_read: num(u.get("cache_read_input_tokens")),
        cache_write: (write_total - write1h).max(0.0),
        cache_write1h: write1h,
        requests: 1.0,
        cost_usd: None,
        id: (!id.is_empty()).then_some(id),
    }]
}

/// `~/.codex/{sessions,archived_sessions}/<年>/<月>/<日>/rollout-*.jsonl`：模型名在 `turn_context.payload.model`
/// （舊版只有 `session_meta`），token 在 `token_count` 的 `info.last_token_usage`；input 已含 cached，要扣掉。
///
/// **子代理／fork 的 rollout 開頭是「母 thread 整份歷史的重播」**（`session_meta` 帶 `forked_from_id`／`parent_thread_id`），
/// 每一行都蓋上 fork 當下的時間戳、也讀不到模型。照收會把同一批用量算第二次（實測 7.8 萬筆假請求全記成 unknown）。
/// 重播結束點是第一個時間戳 ≥ `session_start_ms - 500` 的 `turn_context`。另外每輪前後各有一次 token_count 快照，
/// 累計總量沒增加的不算。
fn codex(row: &Value, sc: &mut Scan) -> Vec<Event> {
    let st = &mut sc.st;
    let kind = row.get("type").and_then(Value::as_str);
    let set_model = |st: &mut State, v: Option<&Value>| {
        if let Some(Value::String(m)) = v {
            if !m.is_empty() {
                st.model = m.clone();
            }
        }
    };
    if kind == Some("session_meta") {
        if truthy(at(row, "/payload/forked_from_id")) || truthy(at(row, "/payload/parent_thread_id")) {
            st.is_fork = true;
            st.replay = true;
            st.session_start_ms = uuidv7_ms(at(row, "/payload/id"));
        }
        set_model(st, at(row, "/payload/model"));
        return vec![];
    }
    if kind == Some("turn_context") {
        set_model(st, at(row, "/payload/model"));
        if st.is_fork {
            st.replay = if st.session_start_ms > 0.0 {
                let turn = uuidv7_ms(at(row, "/payload/turn_id"));
                !(turn != 0.0 && turn >= st.session_start_ms - 500.0)
            } else {
                false
            };
        }
        return vec![];
    }
    if kind != Some("event_msg") || at(row, "/payload/type").and_then(Value::as_str) != Some("token_count") {
        return vec![];
    }
    if st.replay {
        return vec![];
    }
    let usage = at(row, "/payload/info/last_token_usage");
    if !is_obj(usage) {
        return vec![];
    }
    let u = usage.unwrap();
    if num(u.get("input_tokens")) == 0.0 && num(u.get("output_tokens")) == 0.0 {
        return vec![];
    }
    let total = at(row, "/payload/info/total_token_usage");
    let mut cur = num(total.and_then(|t| t.get("total_tokens")));
    if cur == 0.0 {
        cur = num(total.and_then(|t| t.get("input_tokens"))) + num(total.and_then(|t| t.get("output_tokens")));
    }
    if cur > 0.0 {
        if cur <= st.last_total_tokens {
            return vec![];
        }
        st.last_total_tokens = cur;
    }
    let cached = num(u.get("cached_input_tokens"));
    vec![Event {
        ts: to_ms(row.get("timestamp")),
        model: if st.model.is_empty() { "unknown".into() } else { st.model.clone() },
        input: (num(u.get("input_tokens")) - cached).max(0.0),
        output: num(u.get("output_tokens")),
        reasoning: num(u.get("reasoning_output_tokens")),
        cache_read: cached,
        cache_write: num(u.get("cache_write_input_tokens")),
        cache_write1h: 0.0,
        requests: 1.0,
        cost_usd: None,
        id: None,
    }]
}

fn grok_has_tokens(part: &Value) -> bool {
    if !is_obj(Some(part)) {
        return false;
    }
    ["inputTokens", "outputTokens", "cachedReadTokens", "cacheCreationTokens", "reasoningTokens"]
        .iter()
        .any(|k| num(part.get(*k)) > 0.0)
        || js_number(part.get("costUsdTicks")).is_some_and(|n| n.is_finite() && n > 0.0)
}

fn grok_event(ts: f64, model: String, part: &Value) -> Event {
    let cached = num(part.get("cachedReadTokens"));
    let calls = num(part.get("modelCalls"));
    Event {
        ts,
        model,
        input: (num(part.get("inputTokens")) - cached).max(0.0),
        output: num(part.get("outputTokens")),
        reasoning: num(part.get("reasoningTokens")),
        cache_read: cached,
        cache_write: num(part.get("cacheCreationTokens")),
        cache_write1h: 0.0,
        requests: if calls == 0.0 { 1.0 } else { calls },
        cost_usd: js_number(part.get("costUsdTicks")).filter(|n| n.is_finite()).map(|n| n / USD_TICKS),
        id: None,
    }
}

fn grok_ts(row: &Value) -> f64 {
    let ts = to_ms(row.get("timestamp"));
    if ts == 0.0 { to_ms(at(row, "/params/_meta/agentTimestampMs")) } else { ts }
}

/// 記下開了哪些子代理、跑完沒
fn grok_track_subagent(update: &Value, ts: f64, st: &mut State) {
    let child = first_truthy(&[update.get("child_session_id"), update.get("subagent_id")], "");
    if child.is_empty() {
        return;
    }
    let entry = st.subagents.iter_mut().find(|e| e.0 == child);
    if update.get("sessionUpdate").and_then(Value::as_str) == Some("subagent_finished") {
        if let Some(e) = entry {
            e.1 = true;
        }
        return;
    }
    if entry.is_none() {
        st.subagents.push((child, false, ts));
    }
}

/// 母的一輪結束：這一輪開的子代理在這裡定案（`counted`＝這一輪有沒有真的記到用量）
fn grok_resolve_subagents(st: &mut State, counted: bool) {
    for (child, finished, _) in std::mem::take(&mut st.subagents) {
        if (!counted || !finished) && !st.count_children.contains(&child) {
            st.count_children.push(child);
        }
    }
}

/// `~/.grok/{sessions,archived_sessions}/<編碼過的 cwd>/<session>/updates.jsonl`：`turn_completed` 的 `usage` 是這一輪總量，
/// 有 `modelUsage` 細目就照細目拆，沒有就記整輪；`prompt_id` 去重；input 含 cachedRead 要扣掉；全 0 token 的取消輪不算。
///
/// **子代理**：這一輪的 `usage` 已含「這一輪結束前跑完的子代理」，子代理自己的 session 預設不算。開出來之後的下一個
/// `turn_completed` 就是它所屬的那一輪（`parent_prompt_id` 跟 `prompt_id` 不是同一套 id）；那一輪結束時還沒跑完、
/// 或那一輪沒有用量的，記進 `count_children` 讓它自己的檔照算。
fn grok(row: &Value, sc: &mut Scan) -> Vec<Event> {
    let Some(update) = at(row, "/params/update") else { return vec![] };
    let kind = update.get("sessionUpdate").and_then(Value::as_str);
    if kind == Some("subagent_spawned") || kind == Some("subagent_finished") {
        grok_track_subagent(update, grok_ts(row), &mut sc.st);
        return vec![];
    }
    if kind != Some("turn_completed") {
        return vec![];
    }
    let usage = update.get("usage");
    let has_usage = is_obj(usage);
    grok_resolve_subagents(&mut sc.st, has_usage && grok_has_tokens(usage.unwrap()));
    if !has_usage {
        return vec![];
    }
    let u = usage.unwrap();
    let id = first_truthy(&[update.get("prompt_id"), at(row, "/params/_meta/eventId")], "");
    if !sc.first_time(id) {
        return vec![];
    }
    let ts = grok_ts(row);
    if let Some(Value::Object(detail)) = u.get("modelUsage") {
        let events: Vec<Event> = detail
            .iter()
            .filter(|(_, part)| grok_has_tokens(part))
            .map(|(model, part)| grok_event(ts, model.clone(), part))
            .collect();
        if !events.is_empty() {
            return events;
        }
    }
    if !grok_has_tokens(u) {
        return vec![];
    }
    vec![grok_event(ts, "unknown".into(), u)]
}

// ===== 讀檔 =====

type Parser = fn(&Value, &mut Scan) -> Vec<Event>;

/// 先用位元組比對擋掉絕大多數的行（跟 JS 的 `line.includes` 同一組字）
fn wanted(parser: &str, line: &[u8]) -> bool {
    let has = |needle: &str| memmem::find(line, needle.as_bytes()).is_some();
    match parser {
        "claude" => has("\"usage\"") && has("\"assistant\""),
        "codex" => has("\"token_count\"") || has("\"turn_context\"") || has("\"session_meta\""),
        _ => has("\"turn_completed\"") || has("\"subagent_"),
    }
}

fn parse_line(line: &[u8]) -> Option<Value> {
    serde_json::from_slice(line)
        .ok()
        .or_else(|| serde_json::from_str(&String::from_utf8_lossy(line)).ok())
}

/// `scan.js#streamFile`：只讀到開檔當下的大小，游標只推到最後一個完整換行
fn stream_file(job: &Job, parser_name: &str, parse: Parser, sc: &mut Scan, events: &mut Vec<Event>) -> u64 {
    let Ok(mut file) = File::open(&job.file) else { return job.offset };
    let Ok(size) = file.metadata().map(|m| m.len()) else { return job.offset };
    if size <= job.offset {
        return size;
    }
    if file.seek(SeekFrom::Start(job.offset)).is_err() {
        return job.offset;
    }
    let reader = BufReader::with_capacity(1 << 20, file.take(size - job.offset));
    scan_lines(reader, job.offset, parser_name, parse, sc, events)
}

/// Codex 把舊 session 壓成 `.jsonl.zst`：內容不會再變，游標用解壓後的位移，
/// 跟壓縮前那份 `.jsonl` 的游標接得上（同一個 session 不會算兩次）
fn stream_zst(job: &Job, parser_name: &str, parse: Parser, sc: &mut Scan, events: &mut Vec<Event>) -> u64 {
    let Ok(file) = File::open(&job.file) else { return job.offset };
    let Ok(decoder) = zstd::stream::read::Decoder::new(file) else { return job.offset };
    let mut reader = BufReader::with_capacity(1 << 20, decoder);
    match std::io::copy(&mut (&mut reader).take(job.offset), &mut std::io::sink()) {
        Ok(n) if n == job.offset => {}
        _ => return job.offset,
    }
    scan_lines(reader, job.offset, parser_name, parse, sc, events)
}

fn scan_lines(mut reader: impl BufRead, start: u64, parser_name: &str, parse: Parser, sc: &mut Scan, events: &mut Vec<Event>) -> u64 {
    let mut complete = start;
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) if buf.last() != Some(&b'\n') => break, // 還沒寫完的尾巴，留給下一輪
            Ok(n) => complete += n as u64,
        }
        let mut line = &buf[..buf.len() - 1];
        if line.last() == Some(&b'\r') {
            line = &line[..line.len() - 1];
        }
        if line.is_empty() || line.len() > MAX_LINE || !wanted(parser_name, line) {
            continue;
        }
        if let Some(row) = parse_line(line) {
            events.extend(parse(&row, sc));
        }
    }
    complete
}

fn run_job(job: &Job, parser_name: &str, parse: Parser) -> Output {
    let st = job.state.clone();
    let seen = st.seen.iter().cloned().collect();
    let mut sc = Scan { st, seen };
    let mut events = Vec::new();
    let next = if job.file.ends_with(".zst") {
        stream_zst(job, parser_name, parse, &mut sc, &mut events)
    } else {
        stream_file(job, parser_name, parse, &mut sc, &mut events)
    };
    Output { next, state: sc.st, events }
}

pub fn run(parser_name: &str) -> i32 {
    let parse: Parser = match parser_name {
        "claude" => claude,
        "codex" => codex,
        "grok" => grok,
        _ => {
            eprintln!("usage-scan: unknown parser");
            return 2;
        }
    };
    let jobs: Vec<Job> = match serde_json::from_reader(std::io::stdin().lock()) {
        Ok(jobs) => jobs,
        Err(e) => {
            eprintln!("usage-scan: bad input: {e}");
            return 2;
        }
    };
    let results: Vec<Mutex<Option<Output>>> = jobs.iter().map(|_| Mutex::new(None)).collect();
    let cursor = AtomicUsize::new(0);
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(8);
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| loop {
                let i = cursor.fetch_add(1, Ordering::Relaxed);
                let Some(job) = jobs.get(i) else { break };
                let out = run_job(job, parser_name, parse);
                *results[i].lock().unwrap() = Some(out);
            });
        }
    });
    let outs: Vec<Output> = results.into_iter().map(|m| m.into_inner().unwrap().unwrap()).collect();
    let mut stdout = std::io::BufWriter::new(std::io::stdout().lock());
    let ok = serde_json::to_writer(&mut stdout, &outs).is_ok() && stdout.flush().is_ok();
    if ok { 0 } else { 1 }
}
