//! `axondeck-probe agy-usage`：Antigravity CLI 對話檔（`~/.gemini/antigravity-cli/conversations/<id>.db`）的用量。
//! 呼叫端是 `codeusage/db-sources.js#readAntigravityCli`。
//!
//! stdin `{ root, idx: {id: 上次讀到的 gen_metadata.idx}, sig: {id: 上次讀到底的簽章}, models: {編號: 名稱} }`，
//! stdout `{ models, files: [{ id, path, idx?, events, sig }] }`。
//!
//! `gen_metadata` 一列＝一次模型呼叫，`data` 是 protobuf，一列可達上百 MB（夾著整份提示詞），
//! 用量只佔最後幾百位元組。所以用 SQLite 的 blob 串流**只讀欄位標頭、跳過大欄位**，
//! 不把整列載進記憶體（本機 27GB 全量：JS 整列讀 85 秒）。
//!
//! 欄位是實測反推的（本機 2 萬筆全部吻合）：1.4 用量 {2 輸入（不含快取）, 5 快取讀取, 9 思考, 10 回答}；
//! 1.19 模型名，少數只有 1.3 模型編號；1.20 鍵值表的 `last_step_index` 指到 `steps`，那一步 metadata 1.1 是秒數。

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::blob::Blob;
use rusqlite::{Connection, MAIN_DB, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};

/// 單次查詢的列數上限
const MAX_ROWS: i64 = 50_000;
/// 全 0 的那筆可能還在跑：這麼久以內先不推游標
const UNFINISHED_WAIT_MS: f64 = 24.0 * 3600_000.0;

#[derive(Deserialize)]
struct Job {
    root: String,
    #[serde(default)]
    idx: HashMap<String, i64>,
    #[serde(default)]
    sig: HashMap<String, String>,
    #[serde(default)]
    models: HashMap<String, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    ts: f64,
    model: String,
    #[serde(skip)]
    model_id: String,
    input: f64,
    output: f64,
    reasoning: f64,
    cache_read: f64,
    cache_write: f64,
    requests: f64,
    cost_usd: Option<f64>,
}

#[derive(Serialize)]
struct FileOut {
    id: String,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    idx: Option<i64>,
    events: Vec<Event>,
    sig: String,
}

#[derive(Serialize)]
struct Output {
    models: HashMap<String, String>,
    files: Vec<FileOut>,
}

// ===== protobuf：在 blob 上邊讀邊跳 =====

/// 一個欄位的值：varint 直接給數字，長度型只記位置（要不要讀由呼叫端決定）
enum Val {
    Num(f64),
    Span(u64, u64),
}

struct Proto<'a, R: Read + Seek> {
    r: &'a mut R,
    pos: u64,
    end: u64,
}

impl<R: Read + Seek> Proto<'_, R> {
    fn byte(&mut self) -> Option<u8> {
        if self.pos >= self.end {
            return None;
        }
        let mut b = [0u8];
        self.r.read_exact(&mut b).ok()?;
        self.pos += 1;
        Some(b[0])
    }

    fn varint(&mut self) -> Option<f64> {
        let (mut n, mut shift) = (0f64, 0i32);
        loop {
            if shift > 63 {
                return None;
            }
            let b = self.byte()?;
            n += f64::from(b & 127) * 2f64.powi(shift);
            shift += 7;
            if b & 128 == 0 {
                return Some(n);
            }
        }
    }

    fn skip_to(&mut self, pos: u64) -> Option<()> {
        self.r.seek(SeekFrom::Start(pos)).ok()?;
        self.pos = pos;
        Some(())
    }

    /// 下一個欄位；壞資料回 Err（整列不算，跟以前 JS 的 BAD_PROTO 一樣）
    fn next(&mut self) -> Result<Option<(u64, Val)>, ()> {
        if self.pos >= self.end {
            return Ok(None);
        }
        let key = self.varint().ok_or(())? as u64;
        let (wire, field) = (key % 8, key / 8);
        if wire == 0 {
            return Ok(Some((field, Val::Num(self.varint().ok_or(())?))));
        }
        let len = match wire {
            2 => self.varint().ok_or(())? as u64,
            1 => 8,
            5 => 4,
            _ => return Err(()),
        };
        let start = self.pos;
        if field == 0 || start + len > self.end {
            return Err(());
        }
        self.skip_to(start + len).ok_or(())?;
        Ok(Some((field, Val::Span(start, len))))
    }

    fn read(&mut self, start: u64, len: u64) -> Option<Vec<u8>> {
        let back = self.pos;
        self.skip_to(start)?;
        let mut buf = vec![0u8; usize::try_from(len).ok()?];
        self.r.read_exact(&mut buf).ok()?;
        self.skip_to(back)?;
        Some(buf)
    }
}

/// 一段已經讀進記憶體的小訊息（用量、鍵值、step metadata）：欄位號 → 第一個值
fn fields(bytes: &[u8]) -> Result<Vec<(u64, Val)>, ()> {
    let mut cur = std::io::Cursor::new(bytes);
    let mut p = Proto { r: &mut cur, pos: 0, end: bytes.len() as u64 };
    let mut out = Vec::new();
    while let Some(f) = p.next()? {
        out.push(f);
    }
    Ok(out)
}

fn first(list: &[(u64, Val)], field: u64) -> Option<&Val> {
    list.iter().find(|(f, _)| *f == field).map(|(_, v)| v)
}

fn span_bytes(bytes: &[u8], v: Option<&Val>) -> Option<Vec<u8>> {
    match v {
        Some(Val::Span(s, l)) => bytes.get(*s as usize..(*s + *l) as usize).map(<[u8]>::to_vec),
        _ => None,
    }
}

/// JS 的 `String(值)`：數字照數字印，長度型當 UTF-8
fn as_text(bytes: &[u8], v: Option<&Val>) -> String {
    match v {
        Some(Val::Num(n)) => format!("{n}"),
        Some(Val::Span(..)) => String::from_utf8_lossy(&span_bytes(bytes, v).unwrap_or_default()).into_owned(),
        None => String::new(),
    }
}

/// 1.20 鍵值表裡 `last_step_index` 的值（最後一個為準）；值是空字串時 JS 的 `Number('')` 是 0
fn step_index(pairs: &[Vec<u8>]) -> Result<Option<i64>, ()> {
    let mut found = None;
    for pair in pairs {
        let list = fields(pair)?;
        if as_text(pair, first(&list, 1)) != "last_step_index" {
            continue;
        }
        let text = as_text(pair, first(&list, 2));
        let text = text.trim();
        let n = if text.is_empty() { Some(0.0) } else { text.parse::<f64>().ok() };
        found = n.filter(|n| n.fract() == 0.0 && n.is_finite()).map(|n| n as i64);
    }
    Ok(found)
}

/// 一列 gen_metadata → 用量事件；不認得的格式回 None（不卡住後面）
fn gen_event(conn: &Connection, rowid: i64) -> Option<Event> {
    let mut blob: Blob = conn.blob_open(MAIN_DB, c"gen_metadata", c"data", rowid, true).ok()?;
    let size = blob.len() as u64;
    let mut top = Proto { r: &mut blob, pos: 0, end: size };
    let mut msg_field = None;
    while let Some((field, v)) = top.next().ok()? {
        if field == 1 && msg_field.is_none() {
            msg_field = Some(v);
        }
    }
    let (start, len) = match msg_field {
        Some(Val::Span(s, l)) => (s, l),
        Some(Val::Num(_)) => return None,
        None => (0, 0),
    };
    top.skip_to(start)?;
    let mut msg = Proto { r: top.r, pos: start, end: start + len };
    let (mut usage, mut model, mut model_id, mut pairs) = (None, None, None, Vec::new());
    // 長度型讀成文字；數字照 JS 的 String(數字)
    let text = |msg: &mut Proto<_>, v: &Val, keep_num: bool| -> Option<String> {
        Some(match v {
            Val::Span(s, l) => String::from_utf8_lossy(&msg.read(*s, *l)?).into_owned(),
            Val::Num(n) if keep_num => format!("{n}"),
            Val::Num(_) => String::new(),
        })
    };
    while let Some((field, v)) = msg.next().ok()? {
        match (field, &v) {
            (4, Val::Span(s, l)) if usage.is_none() => usage = Some(msg.read(*s, *l)?),
            (4, Val::Num(_)) if usage.is_none() => return None, // JS 會對數字 protoMap 丟例外
            (19, _) if model.is_none() => model = Some(text(&mut msg, &v, false)?),
            (3, _) if model_id.is_none() => model_id = Some(text(&mut msg, &v, true)?),
            (20, Val::Span(s, l)) => pairs.push(msg.read(*s, *l)?),
            (20, Val::Num(_)) => return None,
            _ => {}
        }
    }
    drop(blob);

    let usage = usage.unwrap_or_default();
    let usage_fields = fields(&usage).ok()?;
    let num = |field| match first(&usage_fields, field) {
        Some(Val::Num(n)) => *n,
        _ => 0.0,
    };
    let ts = step_seconds(conn, step_index(&pairs).ok()?)? * 1000.0;
    if !ts.is_finite() || ts <= 0.0 {
        return None;
    }
    Some(Event {
        ts,
        model: model.unwrap_or_default(),
        model_id: model_id.unwrap_or_default(),
        input: num(2),
        output: num(10),
        reasoning: num(9),
        cache_read: num(5),
        cache_write: 0.0,
        requests: 1.0,
        cost_usd: None,
    })
}

/// `steps.metadata` 1.1：那一步的秒數
fn step_seconds(conn: &Connection, index: Option<i64>) -> Option<f64> {
    let meta: Vec<u8> = conn
        .query_row("SELECT metadata FROM steps WHERE idx = ?", [index?], |row| row.get(0))
        .optional()
        .ok()??;
    let outer = fields(&meta).ok()?;
    let inner = span_bytes(&meta, first(&outer, 1))?;
    match first(&fields(&inner).ok()?, 1) {
        Some(Val::Num(n)) => Some(*n),
        _ => None,
    }
}

// ===== 對話檔 =====

/// 讀一份對話檔 `since` 之後的呼叫。`complete`＝讀到底、沒有壓著正在跑的那筆
fn read_conversation(file: &Path, since: i64) -> (Option<i64>, Vec<Event>, bool) {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(file, flags) else { return (None, Vec::new(), false) };
    let (mut idx, mut events) = (None, Vec::new());
    let mut commit = |i: i64, e: Option<Event>| {
        events.extend(e);
        idx = Some(i);
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let mut held: Option<(i64, Option<Event>)> = None;
    let mut count = 0;
    let rows = conn.prepare("SELECT idx FROM gen_metadata WHERE idx > ? ORDER BY idx LIMIT ?").and_then(|mut stmt| {
        stmt.query_map([since, MAX_ROWS], |row| row.get::<_, i64>(0))?.collect::<Result<Vec<_>, _>>()
    });
    // 正在寫或版本不合：這一份下次再讀
    let Ok(rows) = rows else { return (None, Vec::new(), false) };
    for rowid in rows {
        count += 1;
        if let Some((i, e)) = held.take() {
            commit(i, e);
        }
        let event = gen_event(&conn, rowid);
        let empty = event.as_ref().is_some_and(|e| e.input == 0.0 && e.output == 0.0 && e.reasoning == 0.0 && e.cache_read == 0.0);
        if empty && now - event.as_ref().map_or(0.0, |e| e.ts) < UNFINISHED_WAIT_MS {
            held = Some((rowid, event));
        } else {
            commit(rowid, event);
        }
    }
    (idx, events, held.is_none() && count < MAX_ROWS)
}

/// 變動簽章：`.db` 與 `-wal` 的大小＋修改時間（WAL 模式下新寫入先進 -wal）；格式跟以前 JS 的一樣
fn signature(file: &Path) -> String {
    let part = |p: &Path| {
        let Ok(meta) = std::fs::metadata(p) else { return "-".to_string() };
        let ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0.0, |d| d.as_secs() as f64 * 1e3 + f64::from(d.subsec_nanos()) / 1e6);
        format!("{}:{ms}", meta.len())
    };
    let main = part(file);
    if main == "-" {
        return String::new();
    }
    let mut wal = file.as_os_str().to_owned();
    wal.push("-wal");
    format!("{main}|{}", part(Path::new(&wal)))
}

fn conversation_files(root: &str) -> Vec<(String, PathBuf)> {
    let dir = Path::new(root).join("conversations");
    let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut out: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let id = name.strip_suffix(".db")?;
            let ok = id.len() == 36 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-');
            ok.then(|| (id.to_string(), dir.join(&name)))
        })
        .collect();
    out.sort();
    out
}

fn read_file(job: &Job, id: &str, file: &Path) -> FileOut {
    let path = file.to_string_lossy().into_owned();
    let sig = signature(file);
    if !sig.is_empty() && job.sig.get(id) == Some(&sig) {
        return FileOut { id: id.to_string(), path, idx: None, events: Vec::new(), sig };
    }
    let (idx, events, complete) = read_conversation(file, job.idx.get(id).copied().unwrap_or(-1));
    FileOut { id: id.to_string(), path, idx, events, sig: if complete { sig } else { String::new() } }
}

pub fn run() -> i32 {
    let job: Job = match serde_json::from_reader(std::io::stdin().lock()) {
        Ok(job) => job,
        Err(e) => {
            eprintln!("agy-usage: bad input: {e}");
            return 2;
        }
    };
    let list = conversation_files(&job.root);
    let results: Vec<Mutex<Option<FileOut>>> = list.iter().map(|_| Mutex::new(None)).collect();
    let cursor = AtomicUsize::new(0);
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(8);
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| loop {
                let i = cursor.fetch_add(1, Ordering::Relaxed);
                let Some((id, file)) = list.get(i) else { break };
                *results[i].lock().unwrap() = Some(read_file(&job, id, file));
            });
        }
    });
    let mut files: Vec<FileOut> = results.into_iter().map(|m| m.into_inner().unwrap().unwrap()).collect();
    // 模型編號 → 名稱：照檔案順序累積，再補給只有編號的那幾筆
    let mut models = job.models;
    for e in files.iter().flat_map(|f| &f.events) {
        if !e.model.is_empty() && !e.model_id.is_empty() {
            models.insert(e.model_id.clone(), e.model.clone());
        }
    }
    for e in files.iter_mut().flat_map(|f| &mut f.events) {
        if e.model.is_empty() {
            e.model = models.get(&e.model_id).cloned().unwrap_or_else(|| "unknown".into());
        }
    }
    let out = Output { models, files };
    let mut stdout = std::io::BufWriter::new(std::io::stdout().lock());
    match serde_json::to_writer(&mut stdout, &out).map_err(std::io::Error::from).and_then(|()| std::io::Write::flush(&mut stdout)) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}
