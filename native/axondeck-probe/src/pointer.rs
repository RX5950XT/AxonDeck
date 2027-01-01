//! `axondeck-probe pointer`：手勢滑鼠（`hands/pointer.js`）。常駐一支，把 stdin 的指令變成真的滑鼠訊號。
//!
//! stdin 一行一個指令：
//!   `m <dx> <dy> <ms>` 相對移動（Windows／X11 是實體像素，macOS 是點；可帶小數），在 ms 毫秒內平均走完——鏡頭一秒只有 30 張，不補會一格一格跳
//!   `d l|r`／`u l|r`  按下／放開　`c l|r` 點一下
//!   `w <dy> <dx>`     滾輪（120＝一格）　`x` 放開所有按鍵
//! stdout：`READY`／`M` 使用者碰了真的滑鼠／`E` 按了 Esc（不吞）；開不起來是 `ERR <代碼>`
//!   （`NO_ACCESS` macOS 沒開輔助使用、`WAYLAND` 桌面不讓程式控制滑鼠、`FAILED`）。
//! 作業系統的部分：pointer_windows.rs、desktop/pointer.rs。
//!
//! 真滑鼠優先：碰到就放開按住的鍵，並丟掉之後 2 秒的指令。stdin 斷掉＝父程序走了，放開按鍵後結束。

use std::io::{BufRead, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

#[cfg(windows)]
#[path = "pointer_windows.rs"]
mod os;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use crate::desktop::pointer as os;

use os::Mouse;

/// 碰了真滑鼠之後讓出多久
const YIELD: Duration = Duration::from_millis(2000);
/// 桌子震一下、滑鼠自己漂一格不算「使用者要用滑鼠」
pub const REAL_MOVE_PX: i32 = 6;
pub const REAL_MOVE_GAP: Duration = Duration::from_millis(300);
/// `M` 最多這麼久報一次
const REPORT_GAP: Duration = Duration::from_millis(200);
/// 補間的步長
const STEP: Duration = Duration::from_millis(4);
const CLICK_HOLD: Duration = Duration::from_millis(15);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Button {
    Left,
    Right,
}

/// 一塊螢幕
#[cfg_attr(test, derive(Debug))]
pub struct Area {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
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
static LAST_REPORT: Mutex<Option<Instant>> = Mutex::new(None);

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

/// 使用者碰了真的滑鼠
pub fn on_real() {
    let mut last = LAST_REPORT.lock().unwrap_or_else(PoisonError::into_inner);
    if last.is_some_and(|at| at.elapsed() < REPORT_GAP) {
        return;
    }
    *last = Some(Instant::now());
    if let Some(tx) = TX.get() {
        let _ = tx.send(Cmd::Real);
    }
    emit("M");
}

/// 使用者按了 Esc
pub fn on_escape() {
    emit("E");
}

/// 幾塊螢幕高低不齊時，邊界有一段沒接到隔壁，游標會卡在那裡：改成順著滑進隔壁那塊。整個超出去就停在最近的邊上
fn land((x, y): (i32, i32), screens: &[Area]) -> (i32, i32) {
    let inside = |s: &Area| (x.clamp(s.left, s.right - 1), y.clamp(s.top, s.bottom - 1));
    let nearest = screens.iter().map(inside).min_by_key(|near| ((near.0 - x).abs(), (near.1 - y).abs()));
    nearest.unwrap_or((x, y))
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

struct Hand {
    mouse: Mouse,
    at: (f64, f64),
    glide: Glide,
    held: Vec<Button>,
    quiet_until: Option<Instant>,
}

impl Hand {
    fn new(mouse: Mouse) -> Self {
        Self { mouse, at: (0.0, 0.0), glide: Glide::default(), held: Vec::new(), quiet_until: None }
    }

    /// 小數留著累加；跟實際位置差太多（撞到螢幕邊、被真滑鼠移走）就以實際為準
    fn shift(&mut self, (dx, dy): (f64, f64)) {
        if dx == 0.0 && dy == 0.0 {
            return;
        }
        let Some(now) = self.mouse.cursor() else { return };
        let real = (f64::from(now.0), f64::from(now.1));
        if (self.at.0 - real.0).abs() > 1.5 || (self.at.1 - real.1).abs() > 1.5 {
            self.at = real;
        }
        self.at = (self.at.0 + dx, self.at.1 + dy);
        let next = (self.at.0.round() as i32, self.at.1.round() as i32);
        if next != now {
            let to = land(next, &self.mouse.screens());
            self.mouse.move_to(to);
        }
    }

    fn press(&mut self, button: Button, down: bool) {
        self.held.retain(|b| *b != button);
        if down {
            self.held.push(button);
        }
        self.mouse.press(button, down);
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
            Cmd::Wheel(dy, dx) => self.mouse.wheel(dy, dx),
            _ => {}
        }
    }
}

fn work(mut hand: Hand, rx: Receiver<Cmd>) {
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

/// 放開所有按鍵再結束
pub fn quit(code: i32) -> ! {
    if let Some(tx) = TX.get() {
        let _ = tx.send(Cmd::Release);
    }
    // 等另一條執行緒把放開送出去
    std::thread::sleep(Duration::from_millis(50));
    std::process::exit(code)
}

fn listen(tx: Sender<Cmd>) -> ! {
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if let Some(cmd) = parse(&line) {
            let _ = tx.send(cmd);
        }
    }
    quit(0)
}

pub fn run() -> i32 {
    let (tx, rx) = channel();
    let _ = TX.set(tx.clone());
    let watched = os::watch(move || {
        std::thread::spawn(move || work(Hand::new(Mouse::open()), rx));
        std::thread::spawn(move || listen(tx));
        emit("READY");
    });
    watched.map_or_else(|code| { emit(&format!("ERR {code}")); 3 }, |()| 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn screens() -> impl Strategy<Value = Vec<Area>> {
        let side = (-5_000i32..5_000, -5_000i32..5_000, 1i32..4_000, 1i32..3_000);
        prop::collection::vec(side.prop_map(|(left, top, width, height)| Area { left, top, right: left + width, bottom: top + height }), 1..4)
    }

    proptest! {
        /// 手勢那端送什麼來都不會讓滑鼠亂飛
        #[test]
        fn commands_are_bounded(x: f64, y: f64, ms: f64, junk in ".{0,20}") {
            if let Some(Cmd::Move(dx, dy, time)) = parse(&format!("m {x} {y} {ms}")) {
                prop_assert!(dx.abs() <= 20_000.0 && dy.abs() <= 20_000.0 && time <= 200);
                prop_assert!(x.abs() > 20_000.0 || dx == x);
            } else {
                prop_assert!(!(x.is_finite() && y.is_finite() && ms.is_finite()));
            }
            parse(&junk);
        }

        /// 不管幾台螢幕、怎麼排：本來在畫面裡就不動，跑出去就停在最近的邊，不會卡住或消失
        #[test]
        fn the_cursor_always_lands_on_a_screen(screens in screens(), x in -9_000i32..9_000, y in -9_000i32..9_000) {
            let on = |(x, y): (i32, i32)| screens.iter().any(|s| (s.left..s.right).contains(&x) && (s.top..s.bottom).contains(&y));
            let to = land((x, y), &screens);
            prop_assert!(on(to));
            prop_assert!(!on((x, y)) || to == (x, y));
        }

        /// 分成很多小步走：加起來剛好是要走的距離，不多不少
        #[test]
        fn small_steps_add_up(moves in prop::collection::vec((-500.0f64..500.0, -500.0f64..500.0, 0u64..200, 0u64..100), 1..12)) {
            let (mut glide, mut now) = (Glide::default(), Instant::now());
            let (mut wanted, mut walked) = ((0.0, 0.0), (0.0, 0.0));
            for (dx, dy, ms, wait) in moves {
                glide.add(dx, dy, ms, now);
                wanted = (wanted.0 + dx, wanted.1 + dy);
                now += Duration::from_millis(wait);
                let step = glide.take(now);
                walked = (walked.0 + step.0, walked.1 + step.1);
            }
            let rest = glide.take(now + Duration::from_secs(1));
            prop_assert!((walked.0 + rest.0 - wanted.0).abs() < 1e-6 && (walked.1 + rest.1 - wanted.1).abs() < 1e-6);
            prop_assert_eq!(glide.take(now + Duration::from_secs(2)), (0.0, 0.0));
        }
    }
}
