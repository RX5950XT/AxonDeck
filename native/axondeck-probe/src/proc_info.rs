//! 處理程序頁的「它到底是誰」：指令列、檔案說明、發行者、代管的 Windows 服務。
//! 不進每輪取樣——這些開起來就不會變，畫面只替沒看過的 pid 問一次。

use std::collections::HashMap;
use std::ffi::c_void;
use std::fmt::Write as _;

use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Services::{
    CloseServiceHandle, ENUM_SERVICE_STATUS_PROCESSW, EnumServicesStatusExW, OpenSCManagerW, SC_ENUM_PROCESS_INFO,
    SC_MANAGER_ENUMERATE_SERVICE, SERVICE_ACTIVE, SERVICE_WIN32,
};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::core::PCWSTR;

use crate::detail::{image_path, version_info};
use crate::procs;
use crate::util::{esc, filetime_epoch_ms};

const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
/// 指令列最長 32767 字；畫面用不到那麼多
const MAX_COMMAND: usize = 2000;

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtQueryInformationProcess(process: HANDLE, class: u32, buf: *mut c_void, len: u32, ret: *mut u32) -> i32;
}

/// 執行檔路徑 → [發行者, 說明]：同一個 exe 開幾十份只讀一次
pub type VersionCache = HashMap<String, [String; 2]>;

fn command_line(pid: u32, buf: &mut Vec<u64>) -> String {
    let Ok(h) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else { return String::new() };
    // UNICODE_STRING（16 bytes）後面接著字串本體，最長 64 KB
    buf.resize((64 * 1024 + 64) / 8, 0);
    let size = (buf.len() * 8) as u32;
    let mut ret = 0u32;
    let status = unsafe {
        NtQueryInformationProcess(h, PROCESS_COMMAND_LINE_INFORMATION, buf.as_mut_ptr() as *mut c_void, size, &mut ret)
    };
    unsafe { let _ = CloseHandle(h); }
    if status < 0 {
        return String::new();
    }
    let len = (buf[0] as u16) as usize;
    let start = buf.as_ptr() as usize;
    let ptr = buf[1] as usize;
    // 字串必須落在我們自己的緩衝裡
    if len == 0 || ptr < start || ptr + len > start + size as usize {
        return String::new();
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr as *const u16, len / 2) };
    String::from_utf16_lossy(slice).chars().take(MAX_COMMAND).collect()
}

/// pid → 正在跑的服務顯示名稱（svchost 一個 pid 可能代管好幾個）
fn services() -> HashMap<u32, Vec<String>> {
    let mut out: HashMap<u32, Vec<String>> = HashMap::new();
    let Ok(manager) = (unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_ENUMERATE_SERVICE) }) else { return out };
    // 一次最多 256 KB，裝不下就用 resume 接著拿
    let mut buf = vec![0u64; 256 * 1024 / 8];
    let (mut need, mut count, mut resume) = (0u32, 0u32, 0u32);
    loop {
        let bytes = unsafe { std::slice::from_raw_parts_mut(buf.as_mut_ptr() as *mut u8, buf.len() * 8) };
        let done = unsafe {
            EnumServicesStatusExW(manager, SC_ENUM_PROCESS_INFO, SERVICE_WIN32, SERVICE_ACTIVE, Some(bytes), &mut need, &mut count, Some(&mut resume), PCWSTR::null())
        }.is_ok();
        let rows = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const ENUM_SERVICE_STATUS_PROCESSW, count as usize) };
        for row in rows {
            let name = unsafe { row.lpDisplayName.to_string() }.unwrap_or_default();
            out.entry(row.ServiceStatusProcess.dwProcessId).or_default().push(name);
        }
        if done || count == 0 || resume == 0 {
            break;
        }
    }
    unsafe { let _ = CloseServiceHandle(manager); }
    out
}

/// `about <seq> <pid,pid,…>` → 每個還在的 pid 一列 `I|pid|啟動時間|發行者|說明|服務|指令列`
pub fn emit(arg: &str, proc_buf: &mut Vec<u8>, versions: &mut VersionCache) -> String {
    let mut s = String::new();
    let started: HashMap<u32, i64> = procs::snapshot(proc_buf).into_iter().map(|p| (p.pid, p.create_time)).collect();
    let hosted = services();
    let mut buf = Vec::new();
    for pid in arg.split(',').filter_map(|v| v.parse::<u32>().ok()) {
        let Some(&created) = started.get(&pid) else { continue };
        let path = image_path(pid);
        let [company, desc] = versions.entry(path.clone()).or_insert_with(|| {
            let [company, desc, _] = version_info(&path).unwrap_or_default();
            [company, desc]
        });
        let since = if created > 0 { filetime_epoch_ms(created) } else { 0 };
        let names = hosted.get(&pid).map(|list| list.join("、")).unwrap_or_default();
        let _ = writeln!(s, "I|{pid}|{since}|{}|{}|{}|{}", esc(company), esc(desc), esc(&names), esc(&command_line(pid, &mut buf)));
    }
    s
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(8))]
        /// 問的裡面夾雜亂寫的編號：找得到的各回一行，找不到的略過
        #[test]
        fn unknown_ids_are_skipped(before in "[a-z,-]{0,8}", after in "[a-z,-]{0,8}") {
            let pid = std::process::id();
            let out = super::emit(&format!("{before},{pid},{after},4294967295"), &mut Vec::new(), &mut Default::default());
            prop_assert_eq!(out.lines().count(), 1, "{}", out);
            let ours = format!("I|{pid}|");
            prop_assert!(out.starts_with(&ours) && out.contains("axondeck_probe"), "{}", out);
        }
    }
}
