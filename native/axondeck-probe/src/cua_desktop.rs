//! Windows `CreateDesktop` 隱藏桌面多開槽（給 `axondeck-probe cua` 使用）：
//! - 在同一台電腦建立最多 4 張看不見的獨立桌面（絕不呼叫 `SwitchDesktop`，絕不干擾使用者正在看的螢幕）
//! - 用 `CreateProcessW` 的 `STARTUPINFOW.lpDesktop` 把系統應用／桌面軟體啟動在指定隱藏桌面裡
//! - 每次觀察或操作指定隱藏桌面時，在短生命週期工作執行緒呼叫 `SetThreadDesktop(hdesk)` 執行
//!   `EnumDesktopWindows`、`PrintWindow`、UIA 與 `PostMessageW`，完全不碰主執行緒與實體滑鼠
//! - 啟動的程式都關在同一個 Job 裡：關閉槽或父程序結束時，連它們再開出來的子程序一起終止並 `CloseDesktop`

use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};
use std::thread;

use serde_json::{Value, json};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows::Win32::System::Threading::{
    CREATE_NEW_PROCESS_GROUP, CREATE_SUSPENDED, CreateProcessW, OpenProcess, PROCESS_INFORMATION, PROCESS_TERMINATE,
    ResumeThread, STARTUPINFOW, TerminateProcess,
};
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowTextLengthW, IsIconic, IsWindowVisible};
use windows::core::{PCWSTR, PWSTR};

use crate::cua;

type DeskEnumProc = unsafe extern "system" fn(HWND, LPARAM) -> i32;

#[link(name = "user32")]
unsafe extern "system" {
    fn CreateDesktopW(
        lpsz_desktop: *const u16,
        lpsz_device: *const u16,
        p_devmode: *const c_void,
        dw_flags: u32,
        dw_desired_access: u32,
        lpsa: *const c_void,
    ) -> *mut c_void;
    fn CloseDesktop(h_desktop: *mut c_void) -> i32;
    fn SetThreadDesktop(h_desktop: *mut c_void) -> i32;
    fn EnumDesktopWindows(h_desktop: *mut c_void, lpfn: DeskEnumProc, lparam: LPARAM) -> i32;
}

const MAX_DESKTOPS: usize = 4;
const GENERIC_ALL_ACCESS: u32 = 0x1000_0000;

struct DesktopSlot {
    id: String,
    win_name: String,
    hdesk: isize,
    /// 0＝建不起來，退回只收直接啟動的那幾個
    job: isize,
    pids: Vec<u32>,
}

static SLOTS: OnceLock<Mutex<HashMap<String, DesktopSlot>>> = OnceLock::new();

fn slots() -> &'static Mutex<HashMap<String, DesktopSlot>> {
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn clean_id(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .take(28)
        .collect();
    if s.is_empty() { "desk1".into() } else { s }
}

fn kill_pid(pid: u32) {
    unsafe {
        if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, pid) {
            let _ = TerminateProcess(h, 0);
            let _ = CloseHandle(h);
        }
    }
}

/// 關掉控制代碼就會終止裡面所有程式的 Job；建不起來回 0
fn kill_on_close_job() -> isize {
    unsafe {
        let Ok(job) = CreateJobObjectW(None, None) else { return 0 };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = size_of_val(&limits) as u32;
        if SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size).is_err() {
            let _ = CloseHandle(job);
            return 0;
        }
        job.0 as isize
    }
}

fn close_slot(slot: DesktopSlot) {
    if slot.job != 0 {
        unsafe {
            let _ = CloseHandle(HANDLE(slot.job as *mut c_void));
        }
    }
    for pid in slot.pids {
        kill_pid(pid);
    }
    unsafe {
        let _ = CloseDesktop(slot.hdesk as *mut c_void);
    }
}

pub fn create(raw_id: &str) -> Result<Value, String> {
    let id = clean_id(raw_id);
    let mut map = slots().lock().map_err(|_| "lock poisoned".to_string())?;
    if let Some(existing) = map.get(&id) {
        return Ok(json!({ "desktop": existing.id, "name": existing.win_name, "reused": true }));
    }
    if map.len() >= MAX_DESKTOPS {
        return Err(format!("隱藏桌面最多同時開 {MAX_DESKTOPS} 張，請先關閉不需要的桌面"));
    }
    let win_name = format!("AxonCua_{}_{}", std::process::id(), id);
    let wide = to_wide(&win_name);
    let hdesk = unsafe {
        CreateDesktopW(wide.as_ptr(), std::ptr::null(), std::ptr::null(), 0, GENERIC_ALL_ACCESS, std::ptr::null())
    };
    if hdesk.is_null() {
        return Err("CreateDesktopW failed".into());
    }
    map.insert(id.clone(), DesktopSlot { id: id.clone(), win_name: win_name.clone(), hdesk: hdesk as isize, job: kill_on_close_job(), pids: Vec::new() });
    Ok(json!({ "desktop": id, "name": win_name, "reused": false }))
}

pub fn launch(raw_id: &str, command: &str, args: &str) -> Result<Value, String> {
    let cmd = command.trim();
    if cmd.is_empty() {
        return Err("missing command".into());
    }
    let id = clean_id(raw_id);
    if !slots().lock().map_err(|_| "lock poisoned".to_string())?.contains_key(&id) {
        create(&id)?;
    }
    let (full_desk, job) = {
        let map = slots().lock().map_err(|_| "lock poisoned".to_string())?;
        let slot = map.get(&id).ok_or("desktop not found")?;
        (format!("WinSta0\\{}", slot.win_name), slot.job)
    };
    let mut desk_w = to_wide(&full_desk);
    let cmdline = if args.trim().is_empty() {
        if cmd.contains(' ') && !cmd.starts_with('"') { format!("\"{cmd}\"") } else { cmd.to_string() }
    } else if cmd.contains(' ') && !cmd.starts_with('"') {
        format!("\"{cmd}\" {}", args.trim())
    } else {
        format!("{cmd} {}", args.trim())
    };
    let mut cmd_w = to_wide(&cmdline);
    let si = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        lpDesktop: PWSTR(desk_w.as_mut_ptr()),
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessW(
            PCWSTR::null(),
            Some(PWSTR(cmd_w.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED,
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .map_err(|e| format!("CreateProcessW failed: {e}"))?;
        // 先放進 Job 再讓它跑，啟動器馬上開出來的子程序才不會漏掉
        if job != 0 {
            let _ = AssignProcessToJobObject(HANDLE(job as *mut c_void), pi.hProcess);
        }
        ResumeThread(pi.hThread);
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
    }
    if let Ok(mut map) = slots().lock() {
        if let Some(slot) = map.get_mut(&id) {
            slot.pids.push(pi.dwProcessId);
        }
    }
    Ok(json!({ "desktop": id, "pid": pi.dwProcessId, "command": cmd }))
}

fn hdesk_of(raw_id: &str) -> Result<isize, String> {
    let id = clean_id(raw_id);
    let map = slots().lock().map_err(|_| "lock poisoned".to_string())?;
    map.get(&id).map(|s| s.hdesk).ok_or_else(|| format!("找不到隱藏桌面：{id}"))
}

/// 在專屬短執行緒切進目標隱藏桌面執行工作，絕不動主執行緒與實體桌面
fn run_on_desktop<F>(raw_id: &str, f: F) -> Result<Value, String>
where
    F: FnOnce(*mut c_void) -> Result<Value, String> + Send + 'static,
{
    let raw_hdesk = hdesk_of(raw_id)?;
    thread::spawn(move || {
        let hdesk = raw_hdesk as *mut c_void;
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            if SetThreadDesktop(hdesk) == 0 {
                return Err("SetThreadDesktop failed".into());
            }
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        f(hdesk)
    })
    .join()
    .map_err(|_| "desktop worker panicked".to_string())?
}

pub fn windows(raw_id: &str) -> Result<Value, String> {
    let id = clean_id(raw_id);
    let id_out = id.clone();
    run_on_desktop(&id, move |hdesk| {
        unsafe extern "system" fn each(hwnd: HWND, lparam: LPARAM) -> i32 {
            let list = unsafe { &mut *(lparam.0 as *mut Vec<isize>) };
            if unsafe { IsWindowVisible(hwnd) }.as_bool() && unsafe { GetWindowTextLengthW(hwnd) } > 0 {
                list.push(hwnd.0 as isize);
            }
            1
        }
        let mut raw_list: Vec<isize> = Vec::new();
        if unsafe { EnumDesktopWindows(hdesk, each, LPARAM(&raw mut raw_list as isize)) } == 0 {
            return Err("EnumDesktopWindows failed".into());
        }
        let rows: Vec<Value> = raw_list
            .into_iter()
            .filter_map(|raw| {
                let hwnd = HWND(raw as *mut _);
                let r = cua::window_rect(hwnd);
                let w = (r.right - r.left).max(0);
                let h = (r.bottom - r.top).max(0);
                if w < 10 || h < 10 {
                    return None;
                }
                Some(json!({
                    "hwnd": raw,
                    "title": cua::window_title(hwnd),
                    "x": r.left,
                    "y": r.top,
                    "width": w,
                    "height": h,
                    "minimized": unsafe { IsIconic(hwnd) }.as_bool()
                }))
            })
            .collect();
        Ok(json!({ "desktop": id_out, "windows": rows }))
    })
}

pub fn shot(raw_id: &str, hwnd: isize) -> Result<Value, String> {
    run_on_desktop(raw_id, move |_| cua::win_shot(hwnd))
}

pub fn elements(raw_id: &str, hwnd: isize) -> Result<Value, String> {
    run_on_desktop(raw_id, move |_| cua::win_elements(hwnd))
}

pub fn action(raw_id: &str, req: Value) -> Result<Value, String> {
    run_on_desktop(raw_id, move |_| cua::win_action(&req))
}

pub fn list() -> Value {
    let rows: Vec<Value> = slots()
        .lock()
        .map(|map| {
            map.values()
                .map(|s| json!({ "desktop": s.id, "name": s.win_name, "pids": s.pids }))
                .collect()
        })
        .unwrap_or_default();
    json!({ "desktops": rows })
}

pub fn close(raw_id: &str) -> Result<Value, String> {
    let id = clean_id(raw_id);
    let slot = slots().lock().map_err(|_| "lock poisoned".to_string())?.remove(&id);
    let Some(slot) = slot else {
        return Ok(json!({ "desktop": id, "closed": false }));
    };
    close_slot(slot);
    Ok(json!({ "desktop": id, "closed": true }))
}

pub fn cleanup_all() {
    let drained: Vec<DesktopSlot> = slots()
        .lock()
        .map(|mut map| map.drain().map(|(_, v)| v).collect())
        .unwrap_or_default();
    drained.into_iter().for_each(close_slot);
}
