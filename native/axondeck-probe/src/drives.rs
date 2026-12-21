//! `axondeck-probe drives`：檔案頁「本機」的磁碟清單，一份 JSON 陣列。
//! 欄位名沿用 `Win32_LogicalDisk`（DeviceID／VolumeName／FileSystem／DriveType／Size／FreeSpace／ProviderName），
//! `explorer/drives.js#parseDriveInfo` 照解。以前是 PowerShell Get-CimInstance，冷啟約 0.6 秒。
//!
//! 斷線的網路磁碟、沒放片的光碟機查標籤會卡好幾秒：每顆各開一條執行緒，期限內沒回來的只給代號與類型。

use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::NetworkManagement::WNet::WNetGetConnectionW;
use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW};
use windows::Win32::System::Diagnostics::Debug::{SEM_FAILCRITICALERRORS, SEM_NOOPENFILEERRORBOX, SetErrorMode};
use windows::core::{PCWSTR, PWSTR};

const DEADLINE: Duration = Duration::from_secs(4);
const DRIVE_REMOTE: u32 = 4;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

fn text(buf: &[u16]) -> String {
    String::from_utf16_lossy(&buf[..buf.iter().position(|&c| c == 0).unwrap_or(buf.len())])
}

/// 網路磁碟對應的 UNC 路徑（`\\主機\分享`）
fn remote_of(device: &str) -> String {
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let rc = unsafe { WNetGetConnectionW(PCWSTR(wide(device).as_ptr()), Some(PWSTR(buf.as_mut_ptr())), &mut len) };
    if rc.0 == 0 { text(&buf) } else { String::new() }
}

/// 不會卡的那一半：代號、類型、網路路徑
fn basic(letter: char) -> (Value, u32) {
    let device = format!("{letter}:");
    let kind = unsafe { GetDriveTypeW(PCWSTR(wide(&format!("{device}\\")).as_ptr())) };
    let remote = if kind == DRIVE_REMOTE { remote_of(&device) } else { String::new() };
    (json!({ "DeviceID": device, "DriveType": kind, "ProviderName": remote }), kind)
}

fn full(letter: char) -> Value {
    let (mut row, _) = basic(letter);
    let root = wide(&format!("{letter}:\\"));
    let (mut label, mut fs) = ([0u16; 261], [0u16; 261]);
    let ok = unsafe {
        GetVolumeInformationW(PCWSTR(root.as_ptr()), Some(&mut label), None, None, None, Some(&mut fs)).is_ok()
    };
    if ok {
        row["VolumeName"] = json!(text(&label));
        row["FileSystem"] = json!(text(&fs));
    }
    let (mut total, mut free) = (0u64, 0u64);
    if unsafe { GetDiskFreeSpaceExW(PCWSTR(root.as_ptr()), None, Some(&mut total), Some(&mut free)).is_ok() } {
        row["Size"] = json!(total);
        row["FreeSpace"] = json!(free);
    }
    row
}

pub fn run() -> i32 {
    // 空的讀卡機／光碟機不要跳「請插入磁片」
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX) };
    let mask = unsafe { GetLogicalDrives() };
    let letters: Vec<char> = (0u8..26).filter(|i| mask & (1 << i) != 0).map(|i| char::from(b'A' + i)).collect();
    let (tx, rx) = mpsc::channel();
    for (i, &letter) in letters.iter().enumerate() {
        let tx = tx.clone();
        std::thread::spawn(move || tx.send((i, full(letter))));
    }
    drop(tx);
    let mut rows: Vec<Option<Value>> = vec![None; letters.len()];
    let end = Instant::now() + DEADLINE;
    while let Ok((i, row)) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
        rows[i] = Some(row);
    }
    let rows: Vec<Value> = rows.into_iter().zip(&letters).map(|(row, &l)| row.unwrap_or_else(|| basic(l).0)).collect();
    // 卡住的執行緒不等：呼叫端是 std::process::exit，整個程序直接結束
    println!("{}", Value::Array(rows));
    0
}
