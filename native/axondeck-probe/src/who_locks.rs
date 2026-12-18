//! `axondeck-probe who-locks <path>`：刪不掉時查「是誰抓著」，吐一列 JSON
//! `{"locks":[{"path","pid","name"}],"busy","denied","complete"}`（`src/main/delete-reason.js`）。
//!
//! 用 `NtQueryInformationFile(FileProcessIdsUsingFileInformation)` 逐個問。Restart Manager 不收資料夾，
//! 而專案資料夾刪不掉最常見的就是「某個程式的工作目錄在裡面」。只要讀屬性的權限，被鎖住的檔案照樣問得到。
//! 這個查詢一次要好幾十毫秒（核心要翻整機的 handle），所以先用獨占開啟篩出「真的有人在用」的才問。

use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::OpenOptions;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HANDLE;

use crate::procs;

const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_SHARE_ALL: u32 = 7;
const DELETE: u32 = 0x0001_0000;
const FILE_WRITE_DATA: u32 = 0x2;
const ERROR_ACCESS_DENIED: i32 = 5;
const ERROR_SHARING_VIOLATION: i32 = 32;
/// FILE_FLAG_BACKUP_SEMANTICS（資料夾要）｜FILE_FLAG_OPEN_REPARSE_POINT（連結只看它自己）
const OPEN_FLAGS: u32 = 0x0200_0000 | 0x0020_0000;
const FILE_PROCESS_IDS_USING_FILE_INFORMATION: u32 = 47;
/// 大專案（node_modules）逐個問要花時間：到點就拿已經找到的回報
const BUDGET: Duration = Duration::from_secs(8);
/// 列這麼多支程式就夠使用者判斷了
const MAX_HOLDERS: usize = 8;

#[repr(C)]
struct IoStatusBlock {
    status: isize,
    information: usize,
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtQueryInformationFile(file: HANDLE, io: *mut IoStatusBlock, buf: *mut c_void, len: u32, class: u32) -> i32;
}

enum Access {
    Free,
    InUse,
    Denied,
}

/// 不跟別人共用地開一下馬上關（不寫任何東西）：開得起來就是沒人在用。
/// 要寫入權限才擋得到「正在執行的 exe／載入中的 dll」，那種沒有 handle、只有映像；唯讀檔不給寫，退回只要刪除權限。
fn probe(path: &Path) -> Access {
    let open = |access| OpenOptions::new().access_mode(access).share_mode(0).custom_flags(OPEN_FLAGS).open(path)
        .err().and_then(|error| error.raw_os_error());
    let first = open(DELETE | FILE_WRITE_DATA);
    let code = if first == Some(ERROR_ACCESS_DENIED) { open(DELETE) } else { first };
    match code {
        Some(ERROR_SHARING_VIOLATION) => Access::InUse,
        Some(ERROR_ACCESS_DENIED) => Access::Denied,
        _ => Access::Free,
    }
}

/// 抓著這個檔案／資料夾的 pid（不含自己）
fn holders(path: &Path) -> Vec<u32> {
    let Ok(file) = OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES).share_mode(FILE_SHARE_ALL).custom_flags(OPEN_FLAGS).open(path) else {
        return Vec::new();
    };
    // { ULONG 幾個; ULONG_PTR pid[] }，64 位元下第二欄對齊到 8
    let mut buf = [0usize; 256];
    let mut io = IoStatusBlock { status: 0, information: 0 };
    let status = unsafe {
        NtQueryInformationFile(HANDLE(file.as_raw_handle()), &mut io, buf.as_mut_ptr() as *mut c_void, std::mem::size_of_val(&buf) as u32, FILE_PROCESS_IDS_USING_FILE_INFORMATION)
    };
    if status < 0 {
        return Vec::new();
    }
    let count = (buf[0] as u32 as usize).min(buf.len() - 1);
    let me = std::process::id();
    buf[1..=count].iter().map(|pid| *pid as u32).filter(|pid| *pid != me).collect()
}

#[derive(Default)]
struct Found {
    in_use: Vec<PathBuf>,
    denied: Option<PathBuf>,
    next: Vec<PathBuf>,
}

fn visit(paths: &[PathBuf], deadline: Instant) -> Found {
    let mut out = Found::default();
    for path in paths {
        if Instant::now() >= deadline {
            break;
        }
        match probe(path) {
            Access::InUse => out.in_use.push(path.clone()),
            Access::Denied => out.denied = out.denied.or_else(|| Some(path.clone())),
            Access::Free => {}
        }
        // 連結（含 junction）不跟進去：symlink_metadata 對它們的 is_dir() 是 false
        if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()) {
            if let Ok(entries) = std::fs::read_dir(path) {
                out.next.extend(entries.flatten().map(|entry| entry.path()));
            }
        }
    }
    out
}

/// 一層分給幾條執行緒看
fn visit_level(level: &[PathBuf], deadline: Instant) -> Found {
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(2, 8);
    let chunk = level.len().div_ceil(workers).max(1);
    std::thread::scope(|scope| {
        let jobs: Vec<_> = level.chunks(chunk).map(|paths| scope.spawn(move || visit(paths, deadline))).collect();
        jobs.into_iter().filter_map(|job| job.join().ok()).fold(Found::default(), |mut all, part| {
            all.in_use.extend(part.in_use);
            all.denied = all.denied.or(part.denied);
            all.next.extend(part.next);
            all
        })
    })
}

struct Report {
    locks: Vec<(u32, PathBuf)>,
    /// 有人在用、但問不出是誰（通常是系統服務）
    busy: Option<PathBuf>,
    denied: Option<PathBuf>,
    complete: bool,
}

fn scan(root: &Path, deadline: Instant) -> Report {
    let mut report = Report { locks: Vec::new(), busy: None, denied: None, complete: true };
    let mut level = vec![root.to_path_buf()];
    while !level.is_empty() {
        let found = visit_level(&level, deadline);
        report.denied = report.denied.or(found.denied);
        for path in found.in_use {
            if Instant::now() >= deadline || report.locks.len() >= MAX_HOLDERS {
                break;
            }
            for pid in holders(&path) {
                if !report.locks.iter().any(|(known, _)| *known == pid) {
                    report.locks.push((pid, path.clone()));
                }
            }
            report.busy = report.busy.or(Some(path));
        }
        if Instant::now() >= deadline || report.locks.len() >= MAX_HOLDERS {
            report.complete = false;
            break;
        }
        level = found.next;
    }
    report
}

pub fn run(args: &[String]) -> i32 {
    let Some(root) = args.first().map(Path::new).filter(|path| path.is_absolute()) else { return 2 };
    let report = scan(root, Instant::now() + BUDGET);
    let names: HashMap<u32, String> = if report.locks.is_empty() {
        HashMap::new()
    } else {
        procs::snapshot(&mut Vec::new()).into_iter().map(|p| (p.pid, p.image)).collect()
    };
    let text = |path: &Path| path.to_string_lossy().into_owned();
    let locks: Vec<serde_json::Value> = report
        .locks
        .iter()
        .map(|(pid, path)| serde_json::json!({ "path": text(path), "pid": pid, "name": names.get(pid) }))
        .collect();
    println!("{}", serde_json::json!({
        "locks": locks,
        "busy": report.busy.as_deref().map(text),
        "denied": report.denied.as_deref().map(text),
        "complete": report.complete,
    }));
    0
}
