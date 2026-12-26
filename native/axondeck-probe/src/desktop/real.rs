//! 盯著「真的」滑鼠與 Esc 的規則：Computer Use 與手勢滑鼠都要在使用者伸手時讓出來，只是靈敏度不同。

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use super::{WATCHING, trigger_abort};

#[derive(Clone, Copy, PartialEq)]
pub enum Real {
    Move,
    /// 按鍵或滾輪
    Press,
    Escape,
    /// 盯不到了
    Lost,
}

pub struct Rules {
    /// 連續動多遠才算；桌子震一下不算
    pub far: f64,
    /// 停多久就重新算
    pub gap: Duration,
    /// 按鍵與滾輪也算
    pub presses: bool,
    pub active: fn() -> bool,
    pub tell: fn(Real),
}

pub const COMPUTER_USE: Rules = Rules {
    far: 14.0,
    gap: Duration::from_millis(350),
    presses: false,
    active: || WATCHING.load(Ordering::Relaxed),
    // 盯不到了就當成使用者要停
    tell: |real| trigger_abort(if real == Real::Escape { "esc" } else { "mouse" }),
};

/// 上次動的時間、連續動了多遠
#[derive(Default)]
pub struct Travel(Option<(Instant, f64)>);

impl Travel {
    pub const fn new() -> Self {
        Self(None)
    }

    pub fn add(&mut self, step: f64, rules: &Rules) {
        let total = match self.0 {
            Some((when, total)) if (rules.active)() && when.elapsed() <= rules.gap => total + step,
            _ => 0.0,
        };
        self.0 = Some((Instant::now(), total));
        if total >= rules.far {
            (rules.tell)(Real::Move);
        }
    }
}
