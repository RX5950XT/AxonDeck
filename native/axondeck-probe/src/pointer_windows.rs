//! pointer.rs 的 Windows 部分：`SendInput` 送訊號、低階 hook 盯真的滑鼠與 Esc。

use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};

use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_MOUSE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetCursorPos, GetMessageW, GetSystemMetrics, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG,
    MSLLHOOKSTRUCT, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SetWindowsHookExW,
    WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_MOUSEMOVE, WM_SYSKEYDOWN, WM_SYSKEYUP,
};
use windows::core::BOOL;

use super::{Area, Button, REAL_MOVE_GAP, REAL_MOVE_PX, on_escape, on_real};

const VK_ESCAPE: u32 = 0x1B;

static LAST_MOVE: AtomicU64 = AtomicU64::new(0);
static MOVED: AtomicI32 = AtomicI32::new(0);
static ESC_HELD: AtomicBool = AtomicBool::new(false);

/// 螢幕座標換成 SendInput 要的 0–65535；無條件進位，Windows 換算回來才會落在同一格
fn normalize(pixel: i32, origin: i32, size: i32) -> i32 {
    let size = i64::from(size.max(1));
    let offset = i64::from(pixel - origin).clamp(0, size - 1);
    ((offset * 65536 + size - 1) / size) as i32
}

fn send(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, ..Default::default() } },
    };
    unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
}

fn cursor() -> Option<POINT> {
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p) }.ok().map(|_| p)
}

unsafe extern "system" fn on_screen(_: HMONITOR, _: HDC, area: *mut RECT, list: LPARAM) -> BOOL {
    unsafe { (*(list.0 as *mut Vec<RECT>)).push(*area) };
    true.into()
}

fn areas() -> Vec<RECT> {
    let mut list: Vec<RECT> = Vec::new();
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(on_screen), LPARAM(&raw mut list as isize)) };
    list
}

pub struct Mouse;

impl Mouse {
    pub fn open() -> Self {
        Self
    }

    pub fn cursor(&mut self) -> Option<(i32, i32)> {
        cursor().map(|p| (p.x, p.y))
    }

    pub fn screens(&mut self) -> Vec<Area> {
        areas().iter().map(|r| Area { left: r.left, top: r.top, right: r.right, bottom: r.bottom }).collect()
    }

    pub fn move_to(&mut self, (x, y): (i32, i32)) {
        let m = |i| unsafe { GetSystemMetrics(i) };
        let nx = normalize(x, m(SM_XVIRTUALSCREEN), m(SM_CXVIRTUALSCREEN));
        let ny = normalize(y, m(SM_YVIRTUALSCREEN), m(SM_CYVIRTUALSCREEN));
        send(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0);
    }

    pub fn press(&mut self, button: Button, down: bool) {
        let flags = match (button, down) {
            (Button::Left, true) => MOUSEEVENTF_LEFTDOWN,
            (Button::Left, false) => MOUSEEVENTF_LEFTUP,
            (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN,
            (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
        };
        send(flags, 0, 0, 0);
    }

    pub fn wheel(&mut self, dy: i32, dx: i32) {
        if dy != 0 {
            send(MOUSEEVENTF_WHEEL, 0, 0, dy);
        }
        if dx != 0 {
            send(MOUSEEVENTF_HWHEEL, 0, 0, dx);
        }
    }
}

/// 使用者真的在用滑鼠：按鍵、滾輪立刻算，移動要累積一小段
fn real_use(message: u32, at: POINT, now: u64) -> bool {
    if message != WM_MOUSEMOVE {
        return true;
    }
    if now.saturating_sub(LAST_MOVE.swap(now, Ordering::Relaxed)) > REAL_MOVE_GAP.as_millis() as u64 {
        MOVED.store(0, Ordering::Relaxed);
    }
    let Some(from) = cursor() else { return false };
    let step = (at.x - from.x).abs() + (at.y - from.y).abs();
    MOVED.fetch_add(step, Ordering::Relaxed) + step >= REAL_MOVE_PX
}

unsafe extern "system" fn on_mouse(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let data = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        let now = unsafe { GetTickCount64() };
        if data.flags & LLMHF_INJECTED == 0
            && real_use(wparam.0 as u32, data.pt, now)
        {
            on_real();
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

unsafe extern "system" fn on_key(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let data = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        if data.vkCode == VK_ESCAPE && data.flags.0 & LLKHF_INJECTED.0 == 0 {
            match wparam.0 as u32 {
                // 按住會一直重送，只報第一下
                WM_KEYDOWN | WM_SYSKEYDOWN if !ESC_HELD.swap(true, Ordering::Relaxed) => on_escape(),
                WM_KEYUP | WM_SYSKEYUP => ESC_HELD.store(false, Ordering::Relaxed),
                _ => {}
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// 盯住使用者的滑鼠與 Esc，盯到了才叫 `started`；一直待在這裡直到結束。
/// 少了哪一個都不能動：沒有滑鼠 hook 會跟使用者搶，沒有鍵盤 hook 就沒有緊急停止
pub fn watch(started: impl FnOnce()) -> Result<(), &'static str> {
    // 沒宣告的話，縮放不是 100% 的螢幕拿到的座標是假的
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let hooked = unsafe {
        let module = GetModuleHandleW(None).ok();
        SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module.map(Into::into), 0).and(SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module.map(Into::into), 0))
    };
    hooked.map_err(|_| "FAILED")?;
    started();
    // 低階 hook 靠這條執行緒的訊息迴圈才會被呼叫
    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {}
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::normalize;
    use proptest::prelude::*;

    proptest! {
        /// Windows 換回像素時不管捨去或四捨五入都要是原來那一格（含副螢幕在左邊、原點是負的）
        #[test]
        fn pixels_survive_normalizing(origin in -16_000i32..16_000, size in 1i32..32_000, at in 0.0f64..1.0) {
            let pixel = origin + (at * f64::from(size)) as i32;
            let back = f64::from(normalize(pixel, origin, size)) * f64::from(size) / 65536.0;
            prop_assert_eq!((back.floor() as i32 + origin, back.round() as i32 + origin), (pixel, pixel));
        }
    }
}
