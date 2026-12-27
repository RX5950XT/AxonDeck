//! `axondeck-probe cua`：Axon Computer Use 原生執行引擎（Windows）。
//!
//! 常駐 stdin/stdout 一行一筆 JSON，父程序斷線（stdin EOF）立即放開按鍵並結束：
//! - 前景跨螢幕操控：`SendInput` 搭配 `MOUSEEVENTF_VIRTUALDESK`（支援負座標副螢幕與不同 DPI），
//!   支援滑順移動、點擊／雙擊／右鍵／拖曳／滾輪、Unicode 文字輸入（含中文）、組合熱鍵與批次連招；
//!   執行期間掛載低階 hook，使用者一動真滑鼠、按滑鼠鍵、滾輪或打字，立刻中止並回報 `abort`。
//! - 背景非侵入視窗控制：對指定 `HWND` 用 `PrintWindow(PW_RENDERFULLCONTENT)` 截圖（被遮擋也拍得到）、
//!   讀 UIA 互動元件樹，並用 UIA `Invoke`/`Value`/`Toggle`/`Select` 與 `PostMessageW` 在背景操作，
//!   完全不移動實體滑鼠、不搶前景焦點，可同時操作多個視窗。

use std::cell::RefCell;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::sync::mpsc::{Sender, channel};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, EnumDisplayMonitors, GetDC, GetDIBits, HDC, HGDIOBJ, HMONITOR, ReleaseDC, ScreenToClient,
    SelectObject,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput,
    VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CWP_SKIPDISABLED, CWP_SKIPINVISIBLE, CallNextHookEx, ChildWindowFromPointEx, GetCursorPos, GetMessageW,
    GetForegroundWindow, GetSystemMetrics, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, SW_RESTORE,
    SetForegroundWindow, ShowWindow, IsIconic, IsWindow, KBDLLHOOKSTRUCT, LLKHF_INJECTED,
    LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT, PostMessageW, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN, SetWindowsHookExW, UnhookWindowsHookEx, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_CHAR, WM_KEYDOWN,
    WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_RBUTTONDOWN,
    WM_RBUTTONUP, WM_SYSKEYDOWN, WM_XBUTTONDOWN,
};
use windows::core::{BOOL, BSTR, Interface};

use crate::{apps, cua_desktop, cua_look};

#[link(name = "user32")]
unsafe extern "system" {
    fn PrintWindow(hwnd: HWND, hdc_blt: HDC, n_flags: u32) -> i32;
}

const PW_RENDERFULLCONTENT: u32 = 2;
const GONE: &str = "這個視窗已經不在了，可能是使用者關掉的。用 list_windows 確認；是使用者關的就停下來告訴他，不要自己重開";
const VK_ESCAPE: u32 = 0x1B;
const REAL_MOVE_PX: i32 = 14;
const REAL_MOVE_GAP_MS: u64 = 350;
const MAX_SHOT_SIDE: usize = 1024;
const MAX_UIA_ITEMS: usize = 240;

thread_local! {
    static CACHED_UIA: RefCell<Option<IUIAutomation>> = const { RefCell::new(None) };
}

static OUT: Mutex<()> = Mutex::new(());
static WATCHING: AtomicBool = AtomicBool::new(false);
static ABORTED: AtomicBool = AtomicBool::new(false);
static LAST_REAL_MOVE: AtomicU64 = AtomicU64::new(0);
static REAL_DIST: AtomicI32 = AtomicI32::new(0);
static LAST_REAL_X: AtomicI32 = AtomicI32::new(0);
static LAST_REAL_Y: AtomicI32 = AtomicI32::new(0);

const KINDS: [(UIA_CONTROLTYPE_ID, &str); 15] = [
    (UIA_ButtonControlTypeId, "button"),
    (UIA_CheckBoxControlTypeId, "checkbox"),
    (UIA_ComboBoxControlTypeId, "combo"),
    (UIA_DocumentControlTypeId, "document"),
    (UIA_EditControlTypeId, "edit"),
    (UIA_HyperlinkControlTypeId, "link"),
    (UIA_ListItemControlTypeId, "listitem"),
    (UIA_MenuItemControlTypeId, "menuitem"),
    (UIA_RadioButtonControlTypeId, "radio"),
    (UIA_SliderControlTypeId, "slider"),
    (UIA_SplitButtonControlTypeId, "splitbutton"),
    (UIA_TabItemControlTypeId, "tab"),
    (UIA_TreeItemControlTypeId, "treeitem"),
    (UIA_DataItemControlTypeId, "dataitem"),
    (UIA_SpinnerControlTypeId, "spinner"),
];

fn emit(v: &Value) {
    let Ok(line) = serde_json::to_string(v) else { return };
    let _guard = OUT.lock();
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes()).and_then(|_| out.write_all(b"\n")).and_then(|_| out.flush());
}

pub(crate) fn watching() -> bool {
    WATCHING.load(Ordering::SeqCst)
}

pub(crate) fn aborted() -> bool {
    ABORTED.load(Ordering::SeqCst)
}

/// 做到一半的連招立刻停手
fn stop_now() {
    WATCHING.store(false, Ordering::SeqCst);
    ABORTED.store(true, Ordering::SeqCst);
}

fn trigger_abort(reason: &str) {
    if !ABORTED.swap(true, Ordering::SeqCst) {
        WATCHING.store(false, Ordering::SeqCst);
        emit(&json!({ "type": "abort", "reason": reason }));
    }
}

unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && WATCHING.load(Ordering::Relaxed) && !ABORTED.load(Ordering::Relaxed) {
        let data = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        let real = data.flags & LLMHF_INJECTED == 0;
        if real && matches!(wparam.0 as u32, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN | WM_MOUSEWHEEL | WM_MOUSEHWHEEL) {
            trigger_abort("click");
        } else if real && wparam.0 as u32 == WM_MOUSEMOVE {
            let now = unsafe { GetTickCount64() };
            let prev_t = LAST_REAL_MOVE.swap(now, Ordering::Relaxed);
            let px = LAST_REAL_X.swap(data.pt.x, Ordering::Relaxed);
            let py = LAST_REAL_Y.swap(data.pt.y, Ordering::Relaxed);
            if prev_t == 0 || now.saturating_sub(prev_t) > REAL_MOVE_GAP_MS {
                REAL_DIST.store(0, Ordering::Relaxed);
            } else {
                let d = (data.pt.x - px).abs() + (data.pt.y - py).abs();
                if REAL_DIST.fetch_add(d, Ordering::Relaxed) + d >= REAL_MOVE_PX {
                    trigger_abort("mouse");
                }
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// 不會動到畫面的鍵不算插手：單獨的 Ctrl／Alt／Shift／Win（說話熱鍵常用）、輸入法切換、截圖、F13–F24、音量與媒體鍵
fn harmless_key(vk: u32) -> bool {
    matches!(vk, 0x10..=0x1A | 0x1C..=0x1F | 0x2C | 0x5B | 0x5C | 0x7C..=0x87 | 0x90 | 0x91 | 0xA0..=0xB7 | 0xFF)
}

unsafe extern "system" fn kbd_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && WATCHING.load(Ordering::Relaxed) && !ABORTED.load(Ordering::Relaxed) {
        let data = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let msg = wparam.0 as u32;
        if data.flags.0 & LLKHF_INJECTED.0 == 0
            && (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN)
            && !harmless_key(data.vkCode)
        {
            trigger_abort(if data.vkCode == VK_ESCAPE { "esc" } else { "key" });
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

fn spawn_hooks() {
    thread::spawn(|| unsafe {
        let module = GetModuleHandleW(None).ok();
        let mh = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module.map(Into::into), 0);
        let kh = SetWindowsHookExW(WH_KEYBOARD_LL, Some(kbd_hook), module.map(Into::into), 0);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {}
        if let Ok(h) = mh {
            let _ = UnhookWindowsHookEx(h);
        }
        if let Ok(h) = kh {
            let _ = UnhookWindowsHookEx(h);
        }
    });
}

fn normalize(pixel: i32, origin: i32, size: i32) -> i32 {
    let size = i64::from(size.max(1));
    let offset = i64::from(pixel - origin).clamp(0, size - 1);
    ((offset * 65536 + size - 1) / size) as i32
}

unsafe extern "system" fn on_monitor(_: HMONITOR, _: HDC, area: *mut RECT, list: LPARAM) -> BOOL {
    unsafe { (*(list.0 as *mut Vec<RECT>)).push(*area) };
    true.into()
}

pub(crate) fn all_screens() -> Vec<RECT> {
    let mut list: Vec<RECT> = Vec::new();
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(on_monitor), LPARAM(&raw mut list as isize)) };
    list
}

fn clamp_to_screens(x: i32, y: i32, screens: &[RECT]) -> (i32, i32) {
    if screens.is_empty() {
        return (x, y);
    }
    if screens.iter().any(|s| x >= s.left && x < s.right && y >= s.top && y < s.bottom) {
        return (x, y);
    }
    let best = screens
        .iter()
        .map(|s| {
            let cx = x.clamp(s.left, s.right - 1);
            let cy = y.clamp(s.top, s.bottom - 1);
            let dist = i64::from(cx - x).pow(2) + i64::from(cy - y).pow(2);
            (dist, cx, cy)
        })
        .min_by_key(|t| t.0);
    best.map(|(_, cx, cy)| (cx, cy)).unwrap_or((x, y))
}

fn send_mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, ..Default::default() },
        },
    };
    unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
}

fn cursor_pos() -> (i32, i32) {
    let mut p = POINT::default();
    if unsafe { GetCursorPos(&mut p) }.is_ok() {
        (p.x, p.y)
    } else {
        (0, 0)
    }
}

fn move_abs(x: i32, y: i32, screens: &[RECT]) -> (i32, i32) {
    let (tx, ty) = clamp_to_screens(x, y, screens);
    let m = |i| unsafe { GetSystemMetrics(i) };
    let nx = normalize(tx, m(SM_XVIRTUALSCREEN), m(SM_CXVIRTUALSCREEN));
    let ny = normalize(ty, m(SM_YVIRTUALSCREEN), m(SM_CYVIRTUALSCREEN));
    send_mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0);
    (tx, ty)
}

fn glide_to(tx: i32, ty: i32, ms: u64) -> Result<(i32, i32), &'static str> {
    let screens = all_screens();
    let (tx, ty) = clamp_to_screens(tx, ty, &screens);
    let (sx, sy) = cursor_pos();
    if (tx - sx).abs() + (ty - sy).abs() <= 4 {
        move_abs(tx, ty, &screens);
        emit(&json!({ "type": "cursor", "x": tx, "y": ty, "action": "move" }));
        return Ok((tx, ty));
    }
    let steps = (ms.clamp(16, 360) / 14).max(2);
    for step in 1..=steps {
        if ABORTED.load(Ordering::Relaxed) {
            return Err("ABORTED");
        }
        let t = step as f64 / steps as f64;
        // ease-out cubic：啟動快、到達時穩準停在目標上
        let eased = 1.0 - (1.0 - t).powi(3);
        let cx = (sx as f64 + (tx - sx) as f64 * eased).round() as i32;
        let cy = (sy as f64 + (ty - sy) as f64 * eased).round() as i32;
        move_abs(cx, cy, &screens);
        emit(&json!({ "type": "cursor", "x": cx, "y": cy, "action": "move" }));
        thread::sleep(Duration::from_millis(10));
    }
    Ok((tx, ty))
}

fn send_vk(vk: u16, up: bool) {
    let extended = matches!(
        vk,
        0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0x6F | 0xA3 | 0xA5
    );
    let mut flags = if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) };
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), dwFlags: flags, ..Default::default() } },
    };
    unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
}

fn release_all_inputs() {
    send_mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0);
    send_mouse(MOUSEEVENTF_RIGHTUP, 0, 0, 0);
    send_mouse(MOUSEEVENTF_MIDDLEUP, 0, 0, 0);
    for vk in [0x10u16, 0x11, 0x12, 0x5B, 0x5C] {
        send_vk(vk, true);
    }
}

fn key_name_to_vk(raw: &str) -> Option<u16> {
    let k = raw.trim().to_ascii_lowercase();
    if k.len() == 1 {
        let ch = k.as_bytes()[0];
        if ch.is_ascii_lowercase() {
            return Some((ch - b'a' + 0x41) as u16);
        }
        if ch.is_ascii_digit() {
            return Some(ch as u16);
        }
    }
    Some(match k.as_str() {
        "ctrl" | "control" => 0x11,
        "alt" | "option" => 0x12,
        "shift" => 0x10,
        "win" | "meta" | "super" | "cmd" | "command" => 0x5B,
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "esc" | "escape" => 0x1B,
        "space" | " " => 0x20,
        "backspace" | "bs" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" => 0x21,
        "pagedown" | "pgdn" => 0x22,
        "left" | "arrowleft" => 0x25,
        "up" | "arrowup" => 0x26,
        "right" | "arrowright" => 0x27,
        "down" | "arrowdown" => 0x28,
        "f1" => 0x70,
        "f2" => 0x71,
        "f3" => 0x72,
        "f4" => 0x73,
        "f5" => 0x74,
        "f6" => 0x75,
        "f7" => 0x76,
        "f8" => 0x77,
        "f9" => 0x78,
        "f10" => 0x79,
        "f11" => 0x7A,
        "f12" => 0x7B,
        "-" | "minus" => 0xBD,
        "=" | "equal" | "plus" => 0xBB,
        "[" => 0xDB,
        "]" => 0xDD,
        ";" => 0xBA,
        "'" => 0xDE,
        "," => 0xBC,
        "." => 0xBE,
        "/" => 0xBF,
        "\\" => 0xDC,
        "`" => 0xC0,
        _ => return None,
    })
}

fn send_combo(combo: &str) -> Result<(), String> {
    let parts: Vec<&str> = combo.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return Err("empty key combo".into());
    }
    let mut vks = Vec::with_capacity(parts.len());
    for p in parts {
        let vk = key_name_to_vk(p).ok_or_else(|| format!("unknown key: {p}"))?;
        vks.push(vk);
    }
    for &vk in &vks {
        send_vk(vk, false);
        thread::sleep(Duration::from_millis(4));
    }
    thread::sleep(Duration::from_millis(8));
    for &vk in vks.iter().rev() {
        send_vk(vk, true);
        thread::sleep(Duration::from_millis(4));
    }
    Ok(())
}

fn type_unicode(text: &str) -> Result<(), &'static str> {
    let mut batch: Vec<INPUT> = Vec::with_capacity(64);
    let flush = |buf: &mut Vec<INPUT>| {
        if buf.is_empty() {
            return;
        }
        unsafe { SendInput(buf, size_of::<INPUT>() as i32) };
        buf.clear();
    };
    for unit in text.encode_utf16() {
        if ABORTED.load(Ordering::Relaxed) {
            flush(&mut batch);
            return Err("ABORTED");
        }
        if unit == 0x000A {
            flush(&mut batch);
            send_vk(0x0D, false);
            send_vk(0x0D, true);
        } else if unit == 0x0009 {
            flush(&mut batch);
            send_vk(0x09, false);
            send_vk(0x09, true);
        } else {
            batch.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0), wScan: unit, dwFlags: KEYEVENTF_UNICODE, ..Default::default() },
                },
            });
            batch.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: unit,
                        dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            });
            if batch.len() >= 64 {
                flush(&mut batch);
                thread::sleep(Duration::from_millis(2));
            }
        }
    }
    flush(&mut batch);
    Ok(())
}

/// 把標題含有這段字的視窗叫到最前面（縮小的會還原），不用去工作列找圖示點
fn focus_window(title: &str) -> Result<(), String> {
    // Edge 的標題中間夾了看不見的零寬空格
    let plain = |raw: &str| raw.replace('\u{200b}', "").to_lowercase();
    let wanted = plain(title.trim());
    if wanted.is_empty() {
        return Err("focus 要給 title（視窗標題的一部分）".into());
    }
    let target = apps::all_windows()
        .into_iter()
        .map(|raw| HWND(raw as *mut _))
        .find(|hwnd| plain(&window_title(*hwnd)).contains(&wanted))
        .ok_or_else(|| format!("沒有標題含「{title}」的視窗"))?;
    unsafe {
        let front = GetWindowThreadProcessId(GetForegroundWindow(), None);
        let mine = GetCurrentThreadId();
        // 不接上前景執行緒的輸入佇列的話，SetForegroundWindow 會被系統靜靜地忽略
        let _ = AttachThreadInput(mine, front, true);
        if IsIconic(target).as_bool() {
            let _ = ShowWindow(target, SW_RESTORE);
        }
        let _ = SetForegroundWindow(target);
        let _ = AttachThreadInput(mine, front, false);
    }
    for _ in 0..12 {
        if unsafe { GetForegroundWindow() } == target {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(25));
    }
    // 沒成功就不能往下打字，會打進別的視窗
    Err(format!("系統不讓「{title}」跳到前面，請改點工作列圖示"))
}

fn run_fg_action(act: &Value) -> Result<(), String> {
    if ABORTED.load(Ordering::Relaxed) {
        return Err("ABORTED".into());
    }
    let op = act["op"].as_str().unwrap_or("");
    let opt_xy = || -> Option<(i32, i32)> { Some((act["x"].as_i64()? as i32, act["y"].as_i64()? as i32)) };
    match op {
        "move" => {
            let (x, y) = opt_xy().ok_or("move requires x, y")?;
            let ms = act["ms"].as_u64().unwrap_or(45);
            glide_to(x, y, ms).map_err(String::from)?;
        }
        "click" | "double_click" | "right_click" | "middle_click" => {
            let (cx, cy) = if let Some((x, y)) = opt_xy() {
                glide_to(x, y, act["ms"].as_u64().unwrap_or(45)).map_err(String::from)?
            } else {
                cursor_pos()
            };
            if ABORTED.load(Ordering::Relaxed) {
                return Err("ABORTED".into());
            }
            emit(&json!({ "type": "cursor", "x": cx, "y": cy, "action": op }));
            let (down, up, times) = match op {
                "right_click" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 1),
                "middle_click" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, 1),
                "double_click" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 2),
                _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 1),
            };
            for i in 0..times {
                send_mouse(down, 0, 0, 0);
                thread::sleep(Duration::from_millis(10));
                send_mouse(up, 0, 0, 0);
                if i + 1 < times {
                    thread::sleep(Duration::from_millis(28));
                }
            }
        }
        "drag" => {
            let x1 = act["x1"].as_i64().ok_or("drag requires x1")? as i32;
            let y1 = act["y1"].as_i64().ok_or("drag requires y1")? as i32;
            let x2 = act["x2"].as_i64().ok_or("drag requires x2")? as i32;
            let y2 = act["y2"].as_i64().ok_or("drag requires y2")? as i32;
            glide_to(x1, y1, 45).map_err(String::from)?;
            emit(&json!({ "type": "cursor", "x": x1, "y": y1, "action": "drag" }));
            send_mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
            thread::sleep(Duration::from_millis(20));
            let res = glide_to(x2, y2, act["ms"].as_u64().unwrap_or(120));
            send_mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0);
            res.map_err(String::from)?;
        }
        "scroll" => {
            if let Some((x, y)) = opt_xy() {
                glide_to(x, y, 35).map_err(String::from)?;
            }
            let dy = act["dy"].as_i64().unwrap_or(0).clamp(-30, 30) as i32;
            let dx = act["dx"].as_i64().unwrap_or(0).clamp(-30, 30) as i32;
            if dy != 0 {
                send_mouse(MOUSEEVENTF_WHEEL, 0, 0, dy * 120);
            }
            if dx != 0 {
                send_mouse(MOUSEEVENTF_HWHEEL, 0, 0, dx * 120);
            }
        }
        "type" => {
            let text = act["text"].as_str().unwrap_or("");
            type_unicode(text).map_err(String::from)?;
        }
        "key" => {
            let combo = act["combo"].as_str().unwrap_or("");
            send_combo(combo)?;
        }
        "focus" => focus_window(act["title"].as_str().unwrap_or(""))?,
        "wait" => {
            let mut left = act["ms"].as_u64().unwrap_or(200).min(5000);
            while left > 0 {
                if ABORTED.load(Ordering::Relaxed) {
                    return Err("ABORTED".into());
                }
                let step = left.min(25);
                thread::sleep(Duration::from_millis(step));
                left -= step;
            }
        }
        _ => return Err(format!("unknown fg action: {op}")),
    }
    Ok(())
}

/* ── 背景非侵入視窗控制（不移動實體滑鼠、不搶焦點，可同時多視窗並行） ── */

pub(crate) fn window_rect(hwnd: HWND) -> RECT {
    let mut r = RECT::default();
    let ok = unsafe {
        DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, (&raw mut r).cast(), size_of::<RECT>() as u32)
    }
    .is_ok();
    if !ok || r.right <= r.left || r.bottom <= r.top {
        let _ = unsafe { GetWindowRect(hwnd, &mut r) };
    }
    r
}

pub(crate) fn window_title(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) }.max(0) as usize;
    String::from_utf16_lossy(&buf[..len])
}

fn list_windows() -> Value {
    let rows: Vec<Value> = apps::windows_by_recent()
        .into_iter()
        .map(|raw| {
            let hwnd = HWND(raw as *mut _);
            let r = window_rect(hwnd);
            json!({
                "hwnd": raw,
                "title": window_title(hwnd),
                "x": r.left,
                "y": r.top,
                "width": (r.right - r.left).max(0),
                "height": (r.bottom - r.top).max(0),
                "minimized": unsafe { IsIconic(hwnd) }.as_bool()
            })
        })
        .collect();
    json!({ "windows": rows })
}

pub(crate) fn b64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

pub(crate) fn win_shot(raw_hwnd: isize) -> Result<Value, String> {
    let hwnd = HWND(raw_hwnd as *mut _);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(GONE.into());
    }
    let mut wr = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut wr) }.map_err(|e| e.to_string())?;
    let w = (wr.right - wr.left).max(0) as usize;
    let h = (wr.bottom - wr.top).max(0) as usize;
    if w < 10 || h < 10 {
        return Err("window too small or minimized".into());
    }
    unsafe {
        let screen_dc = GetDC(None);
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bmp = CreateCompatibleBitmap(screen_dc, w as i32, h as i32);
        let old = SelectObject(mem_dc, HGDIOBJ(bmp.0));
        let mut ok = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT) != 0;
        if !ok {
            ok = PrintWindow(hwnd, mem_dc, 0) != 0;
        }
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; w * h * 4];
        let lines = if ok {
            GetDIBits(mem_dc, bmp, 0, h as u32, Some(pixels.as_mut_ptr().cast()), &mut bmi, DIB_RGB_COLORS)
        } else {
            0
        };
        SelectObject(mem_dc, old);
        let _ = DeleteObject(HGDIOBJ(bmp.0));
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        if lines <= 0 {
            return Err("PrintWindow failed".into());
        }
        let max_side = w.max(h);
        let (out_w, out_h, out_buf) = if max_side > MAX_SHOT_SIDE {
            let nw = (w * MAX_SHOT_SIDE / max_side).max(1);
            let nh = (h * MAX_SHOT_SIDE / max_side).max(1);
            let mut small = vec![0u8; nw * nh * 4];
            for ny in 0..nh {
                let sy = ny * h / nh;
                for nx in 0..nw {
                    let sx = nx * w / nw;
                    let src = (sy * w + sx) * 4;
                    let dst = (ny * nw + nx) * 4;
                    small[dst..dst + 4].copy_from_slice(&pixels[src..src + 4]);
                    small[dst + 3] = 255;
                }
            }
            (nw, nh, small)
        } else {
            for px in pixels.chunks_exact_mut(4) {
                px[3] = 255;
            }
            (w, h, pixels)
        };
        Ok(json!({
            "hwnd": raw_hwnd,
            "title": window_title(hwnd),
            "width": out_w,
            "height": out_h,
            "rect": { "x": wr.left, "y": wr.top, "width": w, "height": h },
            "bgraBase64": b64_encode(&out_buf)
        }))
    }
}

fn connect_uia() -> Result<IUIAutomation, String> {
    CACHED_UIA.with(|slot| {
        if let Some(existing) = slot.borrow().as_ref() {
            return Ok(existing.clone());
        }
        let auto: IUIAutomation = unsafe {
            let a: IUIAutomation =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
            if let Ok(limits) = a.cast::<IUIAutomation2>() {
                let _ = limits.SetConnectionTimeout(1500);
                let _ = limits.SetTransactionTimeout(2500);
            }
            a
        };
        *slot.borrow_mut() = Some(auto.clone());
        Ok(auto)
    })
}

fn collect_uia_elements(auto: &IUIAutomation, hwnd: HWND) -> Result<(RECT, Vec<Element>), String> {
    let frame = window_rect(hwnd);
    if frame.right <= frame.left || frame.bottom <= frame.top {
        return Err("window has empty bounds".into());
    }
    unsafe {
        let shown = auto.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false)).map_err(|e| e.to_string())?;
        let wanted = auto.CreateAndCondition(&auto.ControlViewCondition().map_err(|e| e.to_string())?, &shown).map_err(|e| e.to_string())?;
        let root = auto.ElementFromHandle(hwnd).map_err(|e| e.to_string())?;
        // 要讀的欄位一次帶回來；一個一個跨程式問，按鈕多的視窗會慢好幾倍
        let cache = auto.CreateCacheRequest().map_err(|e| e.to_string())?;
        for property in [UIA_NamePropertyId, UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId] {
            cache.AddProperty(property).map_err(|e| e.to_string())?;
        }
        let found = root.FindAllBuildCache(TreeScope_Descendants, &wanted, &cache).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let len = found.Length().unwrap_or(0);
        for i in 0..len {
            if out.len() >= MAX_UIA_ITEMS {
                break;
            }
            let Ok(el) = found.GetElement(i) else { continue };
            let Ok(ct) = el.CachedControlType() else { continue };
            let Some((_, kind)) = KINDS.iter().find(|(id, _)| *id == ct) else { continue };
            let Ok(r) = el.CachedBoundingRectangle() else { continue };
            if r.right - r.left < 4 || r.bottom - r.top < 4 {
                continue;
            }
            let name = el.CachedName().map(|s| s.to_string()).unwrap_or_default();
            let clean = name.split_whitespace().collect::<Vec<_>>().join(" ");
            out.push((el, *kind, r, clean));
        }
        Ok((frame, out))
    }
}

pub(crate) fn win_elements(raw_hwnd: isize) -> Result<Value, String> {
    let hwnd = HWND(raw_hwnd as *mut _);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(GONE.into());
    }
    let auto = connect_uia()?;
    let (frame, list) = collect_uia_elements(&auto, hwnd)?;
    let part = |v: i32, a: i32, b: i32| -> i32 {
        (((v - a) as f64 / (b - a).max(1) as f64).clamp(0.0, 1.0) * 1000.0).round() as i32
    };
    let items: Vec<Value> = list
        .iter()
        .enumerate()
        .map(|(i, (_, kind, r, name))| {
            json!({
                "id": i + 1,
                "kind": kind,
                "name": name,
                "box": [part(r.left, frame.left, frame.right), part(r.top, frame.top, frame.bottom), part(r.right, frame.left, frame.right), part(r.bottom, frame.top, frame.bottom)]
            })
        })
        .collect();
    Ok(json!({
        "hwnd": raw_hwnd,
        "title": window_title(hwnd),
        "rect": { "x": frame.left, "y": frame.top, "width": frame.right - frame.left, "height": frame.bottom - frame.top },
        "items": items
    }))
}

fn post_click(hwnd: HWND, screen_x: i32, screen_y: i32, right: bool) -> Result<(), String> {
    unsafe {
        let mut pt = POINT { x: screen_x, y: screen_y };
        let _ = ScreenToClient(hwnd, &mut pt);
        let child = ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED);
        let target = if !child.is_invalid() && child != hwnd {
            let mut cpt = POINT { x: screen_x, y: screen_y };
            let _ = ScreenToClient(child, &mut cpt);
            pt = cpt;
            child
        } else {
            hwnd
        };
        let lparam = LPARAM((((pt.y & 0xFFFF) << 16) | (pt.x & 0xFFFF)) as isize);
        let (down, up, mk) = if right {
            (WM_RBUTTONDOWN, WM_RBUTTONUP, 0x0002usize)
        } else {
            (WM_LBUTTONDOWN, WM_LBUTTONUP, 0x0001usize)
        };
        let _ = PostMessageW(Some(target), WM_MOUSEMOVE, WPARAM(0), lparam);
        let _ = PostMessageW(Some(target), down, WPARAM(mk), lparam);
        thread::sleep(Duration::from_millis(20));
        let _ = PostMessageW(Some(target), up, WPARAM(0), lparam);
    }
    Ok(())
}

/// 會跳出選單或對話框的按鈕，對方要等它關掉才回話（卡滿 2 秒）；按下去就好，不等
fn invoke_soon(button: IUIAutomationInvokePattern) -> Result<(), String> {
    struct Carry(IUIAutomationInvokePattern);
    // UIA 物件在多執行緒公寓（MTA）裡本來就能跨執行緒用
    unsafe impl Send for Carry {}
    let carry = Carry(button);
    let (tell, told) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let Carry(button) = { carry };
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let _ = tell.send(unsafe { button.Invoke() }.map_err(|e| e.to_string()));
    });
    told.recv_timeout(Duration::from_millis(350)).unwrap_or(Ok(()))
}

type Element = (IUIAutomationElement, &'static str, RECT, String);

/// 沒指定編號時要打在哪：游標所在的那格，再來是唯一的編輯區，再來是唯一的欄位。
/// 有好幾格就不猜，猜錯會把字打進網址列或別的欄位；一格都沒有回 `None`（自繪的視窗，直接把字送過去）
fn typing_target(list: &[Element]) -> Result<Option<&Element>, String> {
    let fields: Vec<&Element> = list.iter().filter(|(_, kind, ..)| matches!(*kind, "document" | "edit")).collect();
    if let Some(focused) = fields.iter().find(|(el, ..)| unsafe { el.CurrentHasKeyboardFocus() }.is_ok_and(|on| on.as_bool())) {
        return Ok(Some(*focused));
    }
    for wanted in ["document", "edit"] {
        let mut same = fields.iter().filter(|(_, kind, ..)| *kind == wanted);
        if let (Some(only), None) = (same.next(), same.next()) {
            return Ok(Some(*only));
        }
    }
    if fields.is_empty() { Ok(None) } else { Err("這個視窗有好幾個輸入欄位，請用 index 指定要打在哪一格".into()) }
}

fn run_win_action_with_list(
    hwnd: HWND,
    req: &Value,
    cached_list: &mut Option<Vec<Element>>,
) -> Result<Value, String> {
    let action = req["action"].as_str().unwrap_or("");
    match action {
        "invoke" | "set_value" => {
            let idx = req["index"].as_u64().ok_or("missing element index")? as usize;
            if cached_list.is_none() {
                let auto = connect_uia()?;
                let (_frame, list) = collect_uia_elements(&auto, hwnd)?;
                *cached_list = Some(list);
            }
            let list = cached_list.as_ref().unwrap();
            let (el, _kind, r, name) = list.get(idx.saturating_sub(1)).ok_or("element index out of range")?;
            unsafe {
                if action == "set_value" {
                    let text = req["text"].as_str().unwrap_or("");
                    if let Ok(vp) = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                        vp.SetValue(&BSTR::from(text)).map_err(|e| e.to_string())?;
                        return Ok(json!({ "ok": true, "method": "uia_value", "name": name }));
                    }
                    // 沒支援 ValuePattern 時退回 PostMessage 送字
                    let _ = post_click(hwnd, (r.left + r.right) / 2, (r.top + r.bottom) / 2, false);
                    for u in text.encode_utf16() {
                        let _ = PostMessageW(Some(hwnd), WM_CHAR, WPARAM(u as usize), LPARAM(0));
                    }
                    return Ok(json!({ "ok": true, "method": "post_char", "name": name }));
                }
                if let Ok(inv) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                    invoke_soon(inv)?;
                    return Ok(json!({ "ok": true, "method": "uia_invoke", "name": name }));
                }
                if let Ok(tog) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                    tog.Toggle().map_err(|e| e.to_string())?;
                    return Ok(json!({ "ok": true, "method": "uia_toggle", "name": name }));
                }
                if let Ok(sel) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                    sel.Select().map_err(|e| e.to_string())?;
                    return Ok(json!({ "ok": true, "method": "uia_select", "name": name }));
                }
                post_click(hwnd, (r.left + r.right) / 2, (r.top + r.bottom) / 2, false)?;
                Ok(json!({ "ok": true, "method": "post_click", "name": name }))
            }
        }
        "click" | "rclick" => {
            let frame = window_rect(hwnd);
            let rx = req["x"].as_f64().unwrap_or(500.0).clamp(0.0, 1000.0);
            let ry = req["y"].as_f64().unwrap_or(500.0).clamp(0.0, 1000.0);
            let sx = frame.left + ((frame.right - frame.left) as f64 * rx / 1000.0).round() as i32;
            let sy = frame.top + ((frame.bottom - frame.top) as f64 * ry / 1000.0).round() as i32;
            post_click(hwnd, sx, sy, action == "rclick")?;
            Ok(json!({ "ok": true, "method": "post_click", "x": sx, "y": sy }))
        }
        "type" => {
            let text = req["text"].as_str().unwrap_or("");
            if cached_list.is_none() {
                if let Ok(auto) = connect_uia() {
                    if let Ok((_frame, list)) = collect_uia_elements(&auto, hwnd) {
                        *cached_list = Some(list);
                    }
                }
            }
            if let Some(list) = cached_list.as_ref() {
                let target_idx = req["index"].as_u64().map(|n| n as usize);
                let picked = match target_idx {
                    Some(idx) => Some(list.get(idx.wrapping_sub(1)).ok_or("element index out of range")?),
                    None => typing_target(list)?,
                };
                if let Some((el, _kind, r, name)) = picked {
                    unsafe {
                        if let Ok(vp) = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                            let ro = vp.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(false);
                            if !ro {
                                let cur = vp.CurrentValue().map(|b| b.to_string()).unwrap_or_default();
                                let next = format!("{cur}{text}");
                                if vp.SetValue(&BSTR::from(next.as_str())).is_ok() {
                                    return Ok(json!({
                                        "ok": true,
                                        "method": "uia_value_append",
                                        "name": name,
                                        "chars": text.chars().count()
                                    }));
                                }
                            }
                        }
                    }
                    // 不能直接填：先點進指定的那一格，字才不會跑到別格
                    if target_idx.is_some() {
                        post_click(hwnd, (r.left + r.right) / 2, (r.top + r.bottom) / 2, false)?;
                    }
                }
            }
            for u in text.encode_utf16() {
                unsafe {
                    let _ = PostMessageW(Some(hwnd), WM_CHAR, WPARAM(u as usize), LPARAM(0));
                }
            }
            Ok(json!({ "ok": true, "method": "post_char", "chars": text.chars().count() }))
        }
        "key" => {
            let combo = req["combo"].as_str().unwrap_or("");
            let vk = key_name_to_vk(combo).ok_or_else(|| format!("背景視窗只收單一按鍵，不收組合鍵「{combo}」：請改 invoke 選單或按鈕、用 set_value 填字，或由前景 fg_act 按"))?;
            unsafe {
                let _ = PostMessageW(Some(hwnd), WM_KEYDOWN, WPARAM(vk as usize), LPARAM(0));
                thread::sleep(Duration::from_millis(10));
                let _ = PostMessageW(Some(hwnd), WM_KEYUP, WPARAM(vk as usize), LPARAM(0));
            }
            Ok(json!({ "ok": true, "method": "post_key", "key": combo }))
        }
        _ => Err(format!("unknown win_action: {action}")),
    }
}

pub(crate) fn win_action(req: &Value) -> Result<Value, String> {
    let raw_hwnd = req["hwnd"].as_i64().ok_or("missing hwnd")? as isize;
    let hwnd = HWND(raw_hwnd as *mut _);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(GONE.into());
    }
    let mut cached = None;
    run_win_action_with_list(hwnd, req, &mut cached)
}

/// 連招中途失敗要講前面做到哪，不然模型會整串重做，字就打了兩次。`step`＝模型寫的第幾步（一步可能拆成好幾個動作）
fn step_failed(act: &Value, done: usize, error: String) -> String {
    match act["step"].as_u64().unwrap_or(done as u64 + 1) {
        step if error == "ABORTED" => format!("ABORTED:{step}"),
        _ if done == 0 => error,
        step => format!("第 {step} 步失敗（在它前面的都已經做了，不要重做）：{error}"),
    }
}

fn win_batch(req: &Value) -> Result<Value, String> {
    let raw_hwnd = req["hwnd"].as_i64().ok_or("missing hwnd")? as isize;
    let hwnd = HWND(raw_hwnd as *mut _);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(GONE.into());
    }
    let list = req["actions"].as_array().ok_or("win_batch requires actions array")?;
    let mut cached = None;
    let mut results = Vec::with_capacity(list.len());
    for act in list {
        let done = results.len();
        results.push(run_win_action_with_list(hwnd, act, &mut cached).map_err(|error| step_failed(act, done, error))?);
    }
    Ok(json!({ "hwnd": raw_hwnd, "results": results }))
}

fn handle(req: &Value) -> Result<Value, String> {
    match req["op"].as_str().unwrap_or("") {
        "arm" => {
            ABORTED.store(false, Ordering::SeqCst);
            REAL_DIST.store(0, Ordering::Relaxed);
            LAST_REAL_MOVE.store(0, Ordering::Relaxed);
            WATCHING.store(true, Ordering::SeqCst);
            Ok(json!({ "armed": true }))
        }
        "disarm" => {
            // 收到時已經停過一次，但那時 arm 可能還沒做完，又被它打開
            stop_now();
            release_all_inputs();
            Ok(json!({ "armed": false }))
        }
        "batch" => {
            let list = req["actions"].as_array().ok_or("batch requires actions array")?;
            for (done, act) in list.iter().enumerate() {
                if let Err(error) = run_fg_action(act) {
                    release_all_inputs();
                    return Err(step_failed(act, done, error));
                }
            }
            let (cx, cy) = cursor_pos();
            Ok(json!({ "done": list.len(), "cursor": { "x": cx, "y": cy } }))
        }
        "look" => cua_look::look(req),
        // 使用者正在用的視窗
        "front" => {
            let hwnd = unsafe { GetForegroundWindow() };
            if hwnd.is_invalid() {
                return Ok(Value::Null);
            }
            let area = window_rect(hwnd);
            Ok(json!({ "hwnd": hwnd.0 as isize, "title": window_title(hwnd), "x": (area.left + area.right) / 2, "y": (area.top + area.bottom) / 2 }))
        }
        "list_windows" => Ok(list_windows()),
        "win_shot" => win_shot(req["hwnd"].as_i64().ok_or("missing hwnd")? as isize),
        "win_elements" => win_elements(req["hwnd"].as_i64().ok_or("missing hwnd")? as isize),
        "win_action" => win_action(req),
        "win_batch" => win_batch(req),
        "desktop_create" => cua_desktop::create(req["desktop"].as_str().unwrap_or("desk1")),
        "desktop_launch" => cua_desktop::launch(
            req["desktop"].as_str().unwrap_or("desk1"),
            req["command"].as_str().unwrap_or(""),
            req["args"].as_str().unwrap_or(""),
        ),
        "desktop_windows" => cua_desktop::windows(req["desktop"].as_str().unwrap_or("desk1")),
        "desktop_shot" => cua_desktop::shot(
            req["desktop"].as_str().unwrap_or("desk1"),
            req["hwnd"].as_i64().ok_or("missing hwnd")? as isize,
        ),
        "desktop_elements" => cua_desktop::elements(
            req["desktop"].as_str().unwrap_or("desk1"),
            req["hwnd"].as_i64().ok_or("missing hwnd")? as isize,
        ),
        "desktop_action" => cua_desktop::action(req["desktop"].as_str().unwrap_or("desk1"), req.clone()),
        "desktop_list" => Ok(cua_desktop::list()),
        "desktop_close" => cua_desktop::close(req["desktop"].as_str().unwrap_or("desk1")),
        op => Err(format!("unknown op: {op}")),
    }
}

/// 一行一筆收指令，直到 quit 或 stdin 關掉。喊停（disarm、quit）不能排在連招後面，收到就先停手
fn listen(tell: &Sender<Value>) {
    for line in std::io::stdin().lock().lines().map_while(Result::ok).filter(|line| !line.trim().is_empty()) {
        let Ok(req) = serde_json::from_str::<Value>(&line) else {
            emit(&json!({ "id": 0, "ok": false, "error": "invalid json" }));
            continue;
        };
        if req["op"] == "disarm" {
            stop_now();
        }
        if req["op"] == "quit" || tell.send(req).is_err() {
            break;
        }
    }
    stop_now();
}

pub fn run() -> i32 {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    spawn_hooks();
    emit(&json!({ "type": "ready" }));
    let (tell, asked) = channel();
    thread::spawn(move || listen(&tell));
    for req in asked {
        let id = req["id"].as_u64().unwrap_or(0);
        match handle(&req) {
            Ok(data) => emit(&json!({ "id": id, "ok": true, "data": data })),
            Err(error) => emit(&json!({ "id": id, "ok": false, "error": error })),
        }
    }
    WATCHING.store(false, Ordering::SeqCst);
    release_all_inputs();
    cua_desktop::cleanup_all();
    0
}
