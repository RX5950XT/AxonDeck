//! pointer.rs 在 macOS／Linux 的部分：送訊號用 `Desk`，跟 Computer Use 同一套。

use std::time::{Duration, Instant};

use super::os::Desk;
use super::real::{Real, Rules};
use crate::pointer::{Area, Button, REAL_MOVE_GAP, REAL_MOVE_PX, on_escape, on_real, quit};

/// 剛送出去的位置，系統要一下才會回報
const SETTLE: Duration = Duration::from_millis(100);
/// 同一個地方連按兩下，隔這麼短才算雙擊
const DOUBLE: Duration = Duration::from_millis(500);
const DOUBLE_PX: i32 = 4;

const RULES: Rules = Rules {
    far: REAL_MOVE_PX as f64,
    gap: REAL_MOVE_GAP,
    presses: true,
    active: || true,
    tell: |real| match real {
        Real::Move | Real::Press => on_real(),
        Real::Escape => on_escape(),
        // 一邊打字一邊用手勢是正常的
        Real::Key => {}
        // 盯不到就不能再動：會跟使用者搶，也沒有緊急停止
        Real::Lost => quit(3),
    },
};

pub struct Mouse {
    desk: Desk,
    sent: Option<(Instant, (i32, i32))>,
    /// 上一次按下：什麼時候、哪裡、連續第幾下
    clicked: Option<(Instant, (i32, i32), i64)>,
    /// 還沒捲出去的滾輪（橫、直）
    wheel: (i32, i32),
}

fn report(done: Result<(), String>) {
    if let Err(error) = done {
        eprintln!("{error}");
    }
}

impl Mouse {
    pub fn open() -> Self {
        Self { desk: Desk::open(), sent: None, clicked: None, wheel: (0, 0) }
    }

    pub fn cursor(&mut self) -> Option<(i32, i32)> {
        match self.sent {
            Some((when, at)) if when.elapsed() < SETTLE => Some(at),
            _ => self.desk.cursor().ok(),
        }
    }

    pub fn screens(&mut self) -> Vec<Area> {
        self.desk.screens().unwrap_or_default().iter().map(|r| Area { left: r.left, top: r.top, right: r.right, bottom: r.bottom }).collect()
    }

    pub fn move_to(&mut self, at: (i32, i32)) {
        report(self.desk.move_to(at.0, at.1));
        self.sent = Some((Instant::now(), at));
    }

    pub fn press(&mut self, button: Button, down: bool) {
        if down {
            let at = self.cursor().unwrap_or_default();
            let near = |was: (i32, i32)| (was.0 - at.0).abs() <= DOUBLE_PX && (was.1 - at.1).abs() <= DOUBLE_PX;
            let count = self.clicked.filter(|(when, was, _)| when.elapsed() < DOUBLE && near(*was)).map_or(1, |(_, _, count)| count + 1);
            self.clicked = Some((Instant::now(), at, count));
        }
        let button = match button {
            Button::Left => super::Button::Left,
            Button::Right => super::Button::Right,
        };
        report(self.desk.press(button, down, self.clicked.map_or(1, |(_, _, count)| count)));
    }

    /// 手勢一次只給一點點（120＝一格）；只能整格捲的系統把剩下的留到下次
    pub fn wheel(&mut self, dy: i32, dx: i32) {
        let keep = |left: i32, more: i32| if left.signum() * more.signum() < 0 { more } else { left + more };
        let (x, y) = (keep(self.wheel.0, dx), keep(self.wheel.1, dy));
        self.wheel = self.desk.wheel(x, y).unwrap_or_else(|error| { report(Err(error)); (0, 0) });
    }
}

pub fn watch(started: impl FnOnce()) -> Result<(), &'static str> {
    super::os::can_point()?;
    super::os::watch(&RULES).map_err(|error| { eprintln!("{error}"); "FAILED" })?;
    started();
    loop {
        std::thread::park();
    }
}
