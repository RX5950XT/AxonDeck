//! `axondeck-probe search <root> <caseSensitive 0|1> <maxHits> <maxFiles> <maxBytes> <maxMs> <maxLineChars> <skipDirs,...>`：
//! 專案全文搜尋，對照 `src/main/workspace/search.js` 的 `walk`／`scanFile`（同樣的上限、跳過規則與命中格式）。
//!
//! 搜尋字串走 stdin（UTF-8，不經命令列引號）；後面接 `\0` 分隔的絕對路徑＝只掃這些、不自己走目錄（git 專案）。stdout 一列 JSON `{ hits:[{rel,line,text}], truncated, scanned }`。
//! 快在整檔一次讀進來、不分段 await，大小寫相符時先用 memmem 篩掉沒命中的檔案。取消＝main 砍程序。
//!
//! `axondeck-probe walk <root> <maxFiles> <maxMs> <skipDirs,...>`：只走目錄、列出檔案（檔名搜尋與快速開檔用，
//! 比對與排序留在 search.js），stdout 一列 JSON `{ paths:[絕對路徑], truncated }`。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

#[derive(Serialize)]
struct Hit {
    rel: String,
    line: usize,
    text: String,
}

struct Opts {
    needle: String,
    case_sensitive: bool,
    max_hits: usize,
    max_files: usize,
    max_bytes: u64,
    max_line_chars: usize,
    skip: Vec<String>,
    deadline: Instant,
}

/// readdir 順序深度優先，不追 symlink／junction，跳過 SKIP_DIRS（檔案總管同一份）
fn walk(dir: &Path, out: &mut Vec<(PathBuf, u64)>, o: &Opts) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if out.len() >= o.max_files || Instant::now() > o.deadline {
            return;
        }
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if !o.skip.contains(&name) {
                walk(&entry.path(), out, o);
            }
        } else if kind.is_file() {
            // Windows 的 DirEntry::metadata 取自列目錄結果，不必再開一次檔
            out.push((entry.path(), entry.metadata().map_or(0, |m| m.len())));
        }
    }
}

/// 命中行太長時以命中處為中心截斷（以字元切，不會切出半個 emoji）
fn trim_line(line: &str, at_byte: usize, max: usize) -> String {
    let len = line.chars().count();
    if len <= max {
        return line.to_string();
    }
    // 位置可能是從小寫後的字串算來的，落在字的中間就往前退到字頭
    let at = line[..line.floor_char_boundary(at_byte)].chars().count();
    let start = at.saturating_sub(max / 3);
    let body: String = line.chars().skip(start).take(max).collect();
    format!("{}{body}…", if start > 0 { "…" } else { "" })
}

/// 回 None＝二進位檔（含 NUL），整檔不列
fn scan_file(bytes: &[u8], rel: &str, o: &Opts, limit: usize) -> Option<Vec<Hit>> {
    if memchr::memchr(0, bytes).is_some() {
        return None;
    }
    let mut hits = Vec::new();
    if o.case_sensitive && memchr::memmem::find(bytes, o.needle.as_bytes()).is_none() {
        return Some(hits);
    }
    for (index, raw) in bytes.split(|&b| b == b'\n').enumerate() {
        if hits.len() >= limit {
            break;
        }
        let line = String::from_utf8_lossy(raw);
        let at = if o.case_sensitive {
            line.find(&o.needle)
        } else {
            // 小寫後長度可能變（İ → i̇），位置只拿來置中摘要，容許這點偏差
            line.to_lowercase().find(&o.needle)
        };
        if let Some(at) = at {
            let text = line.strip_suffix('\r').unwrap_or(&line);
            hits.push(Hit { rel: rel.to_string(), line: index + 1, text: trim_line(text, at, o.max_line_chars) });
        }
    }
    Some(hits)
}

const HEAD_BYTES: usize = 64 * 1024;

fn read_full(file: &mut std::fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match file.read(&mut buf[filled..])? {
            0 => break,
            n => filled += n,
        }
    }
    Ok(filled)
}

/// 一個檔案：None＝讀不到／太大／二進位（不算 scanned）
fn scan_one(root: &Path, full: &Path, size: u64, o: &Opts, limit: usize) -> Option<Vec<Hit>> {
    if size > o.max_bytes {
        return None;
    }
    let mut file = std::fs::File::open(full).ok()?;
    // 先讀開頭一塊：二進位檔多半一開始就有 NUL，不必整檔讀完
    let mut bytes = vec![0u8; HEAD_BYTES];
    let head = read_full(&mut file, &mut bytes).ok()?;
    bytes.truncate(head);
    if memchr::memchr(0, &bytes).is_some() {
        return None;
    }
    if head == HEAD_BYTES {
        file.take(o.max_bytes + 1 - head as u64).read_to_end(&mut bytes).ok()?;
    }
    if bytes.len() as u64 > o.max_bytes {
        return None;
    }
    scan_file(&bytes, &rel_of(root, full), o, limit)
}

/// 平行讀檔（瓶頸是開檔 I/O 不是比對）。依序領號，命中總數滿了就不再領，
/// 所以比號碼小的檔案一定都做過，照號碼合併＝跟逐檔掃一樣的結果。
/// 外層 None＝沒做到（撞時間或已滿）。
fn scan_all(root: &Path, candidates: &[(PathBuf, u64)], o: &Opts) -> Vec<Option<Option<Vec<Hit>>>> {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let next = AtomicUsize::new(0);
    let total = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<Option<Vec<Hit>>>>> = candidates.iter().map(|_| Mutex::new(None)).collect();
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).min(16);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                if total.load(Ordering::Relaxed) >= o.max_hits || Instant::now() > o.deadline {
                    return;
                }
                let index = next.fetch_add(1, Ordering::Relaxed);
                let Some((full, size)) = candidates.get(index) else { return };
                let found = scan_one(root, full, *size, o, o.max_hits);
                if let Some(found) = &found {
                    total.fetch_add(found.len(), Ordering::Relaxed);
                }
                *slots[index].lock().unwrap() = Some(found);
            });
        }
    });
    slots.into_iter().map(|slot| slot.into_inner().unwrap()).collect()
}

fn skip_list(arg: &str) -> Vec<String> {
    arg.split(',').filter(|s| !s.is_empty()).map(str::to_lowercase).collect()
}

/// `walk` 子命令
pub fn run_walk(args: &[String]) -> i32 {
    let [root, max_files, max_ms, skip] = args else {
        eprintln!("usage: axondeck-probe walk <root> <maxFiles> <maxMs> <skipDirs>");
        return 2;
    };
    let o = Opts {
        needle: String::new(),
        case_sensitive: false,
        max_hits: 0,
        max_files: max_files.parse().unwrap_or(8000),
        max_bytes: 0,
        max_line_chars: 0,
        skip: skip_list(skip),
        deadline: Instant::now() + Duration::from_millis(max_ms.parse().unwrap_or(15_000)),
    };
    let mut found = Vec::new();
    walk(Path::new(root), &mut found, &o);
    let paths: Vec<_> = found.iter().map(|(p, _)| p.to_string_lossy()).collect();
    let truncated = found.len() >= o.max_files || Instant::now() > o.deadline;
    println!("{}", serde_json::json!({ "paths": paths, "truncated": truncated }));
    0
}

fn rel_of(root: &Path, full: &Path) -> String {
    full.strip_prefix(root).unwrap_or(full).to_string_lossy().replace('\\', "/")
}

pub fn run(args: &[String]) -> i32 {
    let [root, case_sensitive, max_hits, max_files, max_bytes, max_ms, max_line_chars, skip] = args else {
        eprintln!("usage: axondeck-probe search <root> <0|1> <maxHits> <maxFiles> <maxBytes> <maxMs> <maxLineChars> <skipDirs>");
        return 2;
    };
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        return 2;
    }
    let (query, listed) = match input.split_once('\0') {
        Some((query, rest)) => (query.trim(), Some(rest)),
        None => (input.trim(), None),
    };
    let case_sensitive = case_sensitive == "1";
    let o = Opts {
        needle: if case_sensitive { query.to_string() } else { query.to_lowercase() },
        case_sensitive,
        max_hits: max_hits.parse().unwrap_or(200),
        max_files: max_files.parse().unwrap_or(8000),
        max_bytes: max_bytes.parse().unwrap_or(1024 * 1024),
        max_line_chars: max_line_chars.parse().unwrap_or(200),
        skip: skip_list(skip),
        deadline: Instant::now() + Duration::from_millis(max_ms.parse().unwrap_or(15_000)),
    };
    if o.needle.is_empty() {
        return 2;
    }
    let root = Path::new(root);
    let mut candidates = Vec::new();
    match listed {
        Some(list) => candidates.extend(list.split('\0').filter(|s| !s.is_empty()).take(o.max_files).filter_map(|s| {
            // symlink_metadata：不追 symlink，跟 walk 一樣
            let meta = std::fs::symlink_metadata(s).ok()?;
            meta.is_file().then(|| (PathBuf::from(s), meta.len()))
        })),
        None => walk(root, &mut candidates, &o),
    }

    let results = scan_all(root, &candidates, &o);
    let mut hits: Vec<Hit> = Vec::new();
    let mut scanned = 0usize;
    let mut truncated = candidates.len() >= o.max_files;
    for found in results {
        // 沒做到的檔案（撞時間或命中已滿）之後全部都沒做到
        let Some(found) = found else {
            truncated = true;
            break;
        };
        if hits.len() >= o.max_hits {
            truncated = true;
            break;
        }
        let Some(found) = found else { continue };
        scanned += 1;
        let room = o.max_hits - hits.len();
        hits.extend(found.into_iter().take(room));
        if hits.len() >= o.max_hits {
            truncated = true;
        }
    }
    let out = serde_json::json!({ "hits": hits, "truncated": truncated || Instant::now() > o.deadline, "scanned": scanned });
    println!("{out}");
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn opts(query: &str, case_sensitive: bool, max_line_chars: usize) -> Opts {
        Opts {
            needle: if case_sensitive { query.to_string() } else { query.to_lowercase() },
            case_sensitive,
            max_hits: 200,
            max_files: 8000,
            max_bytes: 1 << 20,
            max_line_chars,
            skip: vec![],
            deadline: Instant::now() + Duration::from_secs(5),
        }
    }

    proptest! {
        /// 命中的就是含那幾個字的每一行：行號對、短行原樣、長行截短但看得到那幾個字
        #[test]
        fn every_matching_line_is_found(lines in prop::collection::vec("[aAbB中İ ]{0,60}", 0..8), query in "[aAbB中]{1,2}", case_sensitive: bool, crlf: bool, max in 10usize..80) {
            let text = lines.join(if crlf { "\r\n" } else { "\n" });
            let hits = scan_file(text.as_bytes(), "a", &opts(&query, case_sensitive, max), 200).unwrap();
            let fold = |s: &str| if case_sensitive { s.to_string() } else { s.to_lowercase() };
            let wanted: Vec<usize> = (1..=lines.len()).filter(|n| fold(&lines[n - 1]).contains(&fold(&query))).collect();
            prop_assert_eq!(hits.iter().map(|hit| hit.line).collect::<Vec<_>>(), wanted);
            for hit in hits {
                let line = &lines[hit.line - 1];
                if line.chars().count() <= max {
                    prop_assert_eq!(&hit.text, line);
                } else {
                    prop_assert!(hit.text.chars().count() <= max + 2);
                    prop_assert!(line.contains('İ') || fold(&hit.text).contains(&fold(&query)), "{:?}", hit.text);
                }
            }
        }

        /// 不是文字的檔不列；亂七八糟的內容不會當掉
        #[test]
        fn binary_files_are_skipped(bytes in prop::collection::vec(any::<u8>(), 0..200), query in "[a-z]{1,2}") {
            prop_assert_eq!(scan_file(&bytes, "a", &opts(&query, false, 10), 200).is_none(), bytes.contains(&0));
        }
    }
}
