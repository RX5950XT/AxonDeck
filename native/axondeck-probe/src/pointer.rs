//! `axondeck-probe pointer`：手勢滑鼠（`hands/pointer.js`）。常駐一支，把 stdin 的指令變成真的滑鼠訊號。
//!
//! stdin 一行一個指令：
//!   `m <dx> <dy> <ms>` 相對移動（實體像素，可帶小數），在 ms 毫秒內平均走完——鏡頭一秒只有 30 張，不補會一格一格跳
//!   `d l|r`／`u l|r`  按下／放開　`c l|r` 點一下
//!   `w <dy> <dx>`     滾輪（120＝一格）　`x` 放開所有按鍵
//! stdout：`READY`／`M` 使用者碰了真的滑鼠／`E` 按了 Esc（不吞）。
//!
//! 真滑鼠優先：碰到就放開按住的鍵，並丟掉之後 2 秒的指令。stdin 斷掉＝父程序走了，放開按鍵後結束。

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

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
use windows::core::BOOL;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetCursorPos, GetMessageW, GetSystemMetrics, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG,
    MSLLHOOKSTRUCT, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SetWindowsHookExW,
    WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_MOUSEMOVE, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

const VK_ESCAPE: u32 = 0x1B;
/// 碰了真滑鼠之後讓出多久
const YIELD: Duration = Duration::from_millis(2000);
/// 桌子震一下、滑鼠自己漂一格不算「使用者要用滑鼠」
const REAL_MOVE_PX: i32 = 6;
const REAL_MOVE_GAP_MS: u64 = 300;
/// `M` 最多這麼久報一次
const REPORT_MS: u64 = 200;
/// 補間的步長
const STEP: Duration = Duration::from_millis(4);
const CLICK_HOLD: Duration = Duration::from_millis(15);

#[derive(Clone, Copy, Debug, PartialEq)]
enum Button {
    Left,
    Right,
}

#[derive(Debug, PartialEq)]
enum Cmd {
    Move(f64, f64, u64),
    Down(Button),
    Up(Button),
    Click(Button),
    Wheel(i32, i32),
    Release,
    /// 使用者碰了真滑鼠（只從 hook 來）
    Real,
}

static TX: OnceLock<Sender<Cmd>> = OnceLock::new();
static OUT: Mutex<()> = Mutex::new(());
static LAST_MOVE: AtomicU64 = AtomicU64::new(0);
static LAST_REPORT: AtomicU64 = AtomicU64::new(0);
static MOVED: AtomicI32 = AtomicI32::new(0);
static ESC_HELD: AtomicBool = AtomicBool::new(false);

fn emit(line: &str) {
    let _guard = OUT.lock();
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes()).and_then(|_| out.write_all(b"\n")).and_then(|_| out.flush());
}

fn parse(line: &str) -> Option<Cmd> {
    let mut it = line.split_whitespace();
    let number = |s: Option<&str>| s?.parse::<f64>().ok().filter(|v| v.is_finite()).map(|v| v.clamp(-20_000.0, 20_000.0));
    let button = |s: Option<&str>| match s? {
        "l" => Some(Button::Left),
        "r" => Some(Button::Right),
        _ => None,
    };
    Some(match it.next()? {
        "m" => Cmd::Move(number(it.next())?, number(it.next())?, number(it.next())?.clamp(0.0, 200.0) as u64),
        "d" => Cmd::Down(button(it.next())?),
        "u" => Cmd::Up(button(it.next())?),
        "c" => Cmd::Click(button(it.next())?),
        "w" => Cmd::Wheel(number(it.next())? as i32, number(it.next())? as i32),
        "x" => Cmd::Release,
        _ => return None,
    })
}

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

fn screens() -> Vec<RECT> {
    let mut list: Vec<RECT> = Vec::new();
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(on_screen), LPARAM(&raw mut list as isize)) };
    list
}

/// 幾塊螢幕高低不齊時，邊界有一段沒接到隔壁，Windows 會讓游標卡在那裡：改成順著滑進隔壁那塊
fn land(x: i32, y: i32, screens: &[RECT]) -> (i32, i32) {
    let across = screens.iter().filter(|s| (s.left..s.right).contains(&x)).map(|s| y.clamp(s.top, s.bottom - 1));
    (x, across.min_by_key(|near| (near - y).abs()).unwrap_or(y))
}

fn set_cursor(x: i32, y: i32) {
    let (x, y) = land(x, y, &screens());
    let m = |i| unsafe { GetSystemMetrics(i) };
    let nx = normalize(x, m(SM_XVIRTUALSCREEN), m(SM_CXVIRTUALSCREEN));
    let ny = normalize(y, m(SM_YVIRTUALSCREEN), m(SM_CYVIRTUALSCREEN));
    send(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0);
}

/// 還沒走完的位移，隨時間平均放出去
#[derive(Default)]
struct Glide {
    left: (f64, f64),
    last: Option<Instant>,
    until: Option<Instant>,
}

impl Glide {
    fn add(&mut self, dx: f64, dy: f64, ms: u64, now: Instant) {
        if self.until.is_none() {
            self.last = Some(now);
        }
        self.left = (self.left.0 + dx, self.left.1 + dy);
        self.until = Some(now + Duration::from_millis(ms));
    }

    fn take(&mut self, now: Instant) -> (f64, f64) {
        let (Some(last), Some(until)) = (self.last, self.until) else { return (0.0, 0.0) };
        if now >= until {
            self.until = None;
            return std::mem::take(&mut self.left);
        }
        let part = (now - last).as_secs_f64() / (until - last).as_secs_f64();
        self.last = Some(now);
        let step = (self.left.0 * part, self.left.1 * part);
        self.left = (self.left.0 - step.0, self.left.1 - step.1);
        step
    }

    fn finish(&mut self) -> (f64, f64) {
        self.until = None;
        std::mem::take(&mut self.left)
    }
}

#[derive(Default)]
struct Hand {
    at: (f64, f64),
    glide: Glide,
    held: Vec<Button>,
    quiet_until: Option<Instant>,
}

impl Hand {
    /// 小數留著累加；跟實際位置差太多（撞到螢幕邊、被真滑鼠移走）就以實際為準
    fn shift(&mut self, (dx, dy): (f64, f64)) {
        if dx == 0.0 && dy == 0.0 {
            return;
        }
        let Some(now) = cursor() else { return };
        let real = (f64::from(now.x), f64::from(now.y));
        if (self.at.0 - real.0).abs() > 1.5 || (self.at.1 - real.1).abs() > 1.5 {
            self.at = real;
        }
        self.at = (self.at.0 + dx, self.at.1 + dy);
        let next = (self.at.0.round() as i32, self.at.1.round() as i32);
        if next != (now.x, now.y) {
            set_cursor(next.0, next.1);
        }
    }

    fn press(&mut self, button: Button, down: bool) {
        self.held.retain(|b| *b != button);
        if down {
            self.held.push(button);
        }
        send(
            match (button, down) {
                (Button::Left, true) => MOUSEEVENTF_LEFTDOWN,
                (Button::Left, false) => MOUSEEVENTF_LEFTUP,
                (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN,
                (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
            },
            0,
            0,
            0,
        );
    }

    fn release(&mut self) {
        self.glide = Glide::default();
        for button in std::mem::take(&mut self.held) {
            self.press(button, false);
        }
    }

    fn apply(&mut self, cmd: Cmd) {
        let now = Instant::now();
        if cmd == Cmd::Real {
            self.release();
            self.quiet_until = Some(now + YIELD);
            return;
        }
        if self.quiet_until.is_some_and(|t| now < t) {
            return;
        }
        match cmd {
            Cmd::Move(dx, dy, ms) => return self.glide.add(dx, dy, ms, now),
            Cmd::Release => return self.release(),
            _ => {}
        }
        // 按鍵與滾輪要落在最後的位置上，沒走完的先走完
        let rest = self.glide.finish();
        self.shift(rest);
        match cmd {
            Cmd::Down(b) => self.press(b, true),
            Cmd::Up(b) if self.held.contains(&b) => self.press(b, false),
            Cmd::Click(b) => {
                self.press(b, true);
                std::thread::sleep(CLICK_HOLD);
                self.press(b, false);
            }
            Cmd::Wheel(dy, dx) => {
                if dy != 0 {
                    send(MOUSEEVENTF_WHEEL, 0, 0, dy);
                }
                if dx != 0 {
                    send(MOUSEEVENTF_HWHEEL, 0, 0, dx);
                }
            }
            _ => {}
        }
    }
}

fn work(rx: Receiver<Cmd>) {
    let mut hand = Hand::default();
    loop {
        let next = if hand.glide.until.is_some() {
            rx.recv_timeout(STEP)
        } else {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        };
        match next {
            Ok(cmd) => hand.apply(cmd),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        let step = hand.glide.take(Instant::now());
        hand.shift(step);
    }
}

/// 使用者真的在用滑鼠：按鍵、滾輪立刻算，移動要累積一小段
fn real_use(message: u32, at: POINT, now: u64) -> bool {
    if message != WM_MOUSEMOVE {
        return true;
    }
    if now.saturating_sub(LAST_MOVE.swap(now, Ordering::Relaxed)) > REAL_MOVE_GAP_MS {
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
            && now.saturating_sub(LAST_REPORT.load(Ordering::Relaxed)) >= REPORT_MS
        {
            LAST_REPORT.store(now, Ordering::Relaxed);
            if let Some(tx) = TX.get() {
                let _ = tx.send(Cmd::Real);
            }
            emit("M");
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
                WM_KEYDOWN | WM_SYSKEYDOWN if !ESC_HELD.swap(true, Ordering::Relaxed) => emit("E"),
                WM_KEYUP | WM_SYSKEYUP => ESC_HELD.store(false, Ordering::Relaxed),
                _ => {}
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

pub fn run() -> i32 {
    // 沒宣告的話，縮放不是 100% 的螢幕拿到的座標是假的
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let (tx, rx) = channel();
    let _ = TX.set(tx.clone());
    let hooks = unsafe {
        let module = GetModuleHandleW(None).ok();
        (
            SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module.map(Into::into), 0),
            SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module.map(Into::into), 0),
        )
    };
    // 少了哪一個都不能動：沒有滑鼠 hook 會跟使用者搶，沒有鍵盤 hook 就沒有緊急停止
    if hooks.0.is_err() || hooks.1.is_err() {
        emit("ERR hook");
        return 3;
    }
    std::thread::spawn(move || work(rx));
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if let Some(cmd) = parse(&line) {
                let _ = tx.send(cmd);
            }
        }
        let _ = tx.send(Cmd::Release);
        // 等上面那個放開送出去；這時已經沒有人會再送指令
        std::thread::sleep(Duration::from_millis(50));
        std::process::exit(0);
    });
    emit("READY");
    // 低階 hook 靠這條執行緒的訊息迴圈才會被呼叫
    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {}
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_commands() {
        assert_eq!(parse("m 1.5 -2 33"), Some(Cmd::Move(1.5, -2.0, 33)));
        assert_eq!(parse("m 1e9 0 9999"), Some(Cmd::Move(20_000.0, 0.0, 200)));
        assert_eq!(parse("c r"), Some(Cmd::Click(Button::Right)));
        assert_eq!(parse("w -120 0"), Some(Cmd::Wheel(-120, 0)));
        for bad in ["", "m 1", "m NaN 0 1", "d q", "q"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    /// Windows 換回像素時不管捨去或四捨五入都要是原來那一格（含副螢幕在左邊、原點是負的）
    #[test]
    fn pixels_survive_normalizing() {
        for (origin, size) in [(0, 1920), (-2560, 6400), (0, 65)] {
            for pixel in origin..origin + size {
                let n = f64::from(normalize(pixel, origin, size)) * f64::from(size) / 65536.0;
                assert_eq!(n.floor() as i32 + origin, pixel);
                assert_eq!(n.round() as i32 + origin, pixel);
            }
        }
    }

    /// 左邊 1440 高、右邊 1080 高：從左邊下半部往右不能卡住
    #[test]
    fn uneven_screens_do_not_block() {
        let screens = [(0, 0, 2560, 1440), (2560, 0, 4480, 1080)].map(|(left, top, right, bottom)| RECT { left, top, right, bottom });
        assert_eq!(land(2570, 1300, &screens), (2570, 1079));
        assert_eq!(land(2550, 1300, &screens), (2550, 1300));
        assert_eq!(land(100, 1500, &screens), (100, 1439));
        assert_eq!(land(9000, 1500, &screens), (9000, 1500));
    }

    #[test]
    fn glide_spreads_then_lands_exactly() {
        let t = Instant::now();
        let at = |ms| t + Duration::from_millis(ms);
        let mut g = Glide::default();
        g.add(30.0, -10.0, 30, t);
        let a = g.take(at(10));
        assert!((a.0 - 10.0).abs() < 1e-9, "{a:?}");
        g.add(3.0, 0.0, 30, at(10));
        let b = g.take(at(41));
        assert!((a.0 + b.0 - 33.0).abs() < 1e-9 && (a.1 + b.1 + 10.0).abs() < 1e-9);
        assert_eq!(g.take(at(60)), (0.0, 0.0));
    }
}
