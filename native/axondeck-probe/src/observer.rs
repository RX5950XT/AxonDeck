//! 前景視窗觀測（`screentime/observer.js` 讀）：每秒一列 JSON `{name, path, pid, idleMs}`。
//! stdout 寫不出去（AxonDeck 已經不在了）就結束，不當孤兒。

use std::io::Write;
use std::time::Duration;

use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

use crate::detail::image_path;
use crate::procs;

fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn idle_ms() -> u32 {
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
        return 0;
    }
    unsafe { GetTickCount() }.wrapping_sub(info.dwTime)
}

fn file_stem(path: &str) -> String {
    std::path::Path::new(path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

pub fn line(proc_buf: &mut Vec<u8>) -> String {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid)) };
    let (mut name, mut path) = (String::new(), String::new());
    if pid > 0 {
        path = image_path(pid);
        name = if path.is_empty() {
            // 開不了的程序（受保護的）退回程序清單裡的映像檔名，同 Get-Process 的 ProcessName
            procs::snapshot(proc_buf)
                .into_iter()
                .find(|p| p.pid == pid)
                .map(|p| file_stem(&p.image))
                .unwrap_or_default()
        } else {
            file_stem(&path)
        };
    }
    format!(
        "{{\"name\":{},\"path\":{},\"pid\":{pid},\"idleMs\":{}}}",
        json_str(&name), json_str(&path), idle_ms()
    )
}

pub fn run() {
    let mut proc_buf = Vec::new();
    let stdout = std::io::stdout();
    loop {
        let row = line(&mut proc_buf);
        let mut out = stdout.lock();
        if writeln!(out, "{row}").and_then(|_| out.flush()).is_err() {
            return;
        }
        drop(out);
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        /// 視窗標題、路徑是任何字都印得出正確的 JSON
        #[test]
        fn any_text_survives_json(text in any::<String>()) {
            prop_assert_eq!(serde_json::from_str::<String>(&json_str(&text)).unwrap(), text);
        }
    }

    #[test]
    fn every_line_is_json() {
        let row: serde_json::Value = serde_json::from_str(&line(&mut Vec::new())).unwrap();
        assert!(row["name"].is_string() && row["idleMs"].is_u64(), "{row}");
    }
}
