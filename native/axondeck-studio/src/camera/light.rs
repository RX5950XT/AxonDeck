//! 看畫面太白還是太暗，決定鏡頭要不要拍亮或拍暗一格（真的去調的是 `exposure`）。

use std::time::{Duration, Instant};

use super::image::Image;

/// 白到這裡就看不出形狀了
const BURNT: u8 = 245;
/// 整張平均暗到這樣就放寬到 1/32 秒（仍然跑滿 30 fps，光學進光量翻倍，暗房找手明顯更靈敏）
const TOO_DARK: f32 = 26.0;
/// 剛啟動時快速確認一次亮度，換過之後越等越久避免反覆閃爍
const FIRST_WAIT: Duration = Duration::from_millis(400);
const LONGEST_WAIT: Duration = Duration::from_secs(600);

/// 看整個畫面（不只手附近，手移來移去才不會跟著變）太白還是太暗，決定鏡頭要不要換一格。
pub struct Meter {
    /// 從什麼時候開始一直都是這個結論
    since: Instant,
    verdict: i32,
    wait: Duration,
}

impl Meter {
    pub fn new() -> Self {
        Self { since: Instant::now(), verdict: 0, wait: FIRST_WAIT }
    }

    /// 1＝拍亮一格、-1＝拍暗一格、0＝不動
    pub fn check(&mut self, image: &Image) -> i32 {
        self.decide(verdict(measure(image)), Instant::now())
    }

    fn decide(&mut self, verdict: i32, now: Instant) -> i32 {
        if verdict != self.verdict {
            (self.verdict, self.since) = (verdict, now);
        }
        if verdict == 0 || now - self.since < self.wait {
            return 0;
        }
        self.since = now;
        self.wait = (self.wait * 2).min(LONGEST_WAIT);
        verdict
    }
}

/// 平均多亮（0–255）、白掉的佔多少（0–1）。隔幾點看一次就夠。
pub fn measure(image: &Image) -> (f32, f32) {
    let (mut sum, mut burnt, mut count) = (0u64, 0u32, 0u32);
    for row in image.data.chunks_exact(image.width).step_by(8) {
        for pixel in row.iter().step_by(8) {
            sum += u64::from(pixel[1]);
            burnt += u32::from(pixel[1] >= BURNT);
            count += 1;
        }
    }
    let count = count.max(1) as f32;
    (sum as f32 / count, burnt as f32 / count)
}

/// 換一格最多差一倍，兩邊的門檻離得夠開，不會打架。
fn verdict((mean, burnt): (f32, f32)) -> i32 {
    if burnt > 0.25 && mean > 110.0 { -1 } else { i32::from(mean < TOO_DARK) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_half_burnt() {
        let mut image = Image::new(640, 360);
        for (i, pixel) in image.data.iter_mut().enumerate() {
            *pixel = [if i % 640 < 320 { 255 } else { 45 }; 4];
        }
        assert_eq!(measure(&image), (150.0, 0.5));
        assert_eq!(verdict(measure(&image)), -1);
    }

    /// 就算太亮、太暗輪流出現，也會越換越慢
    #[test]
    fn never_keeps_flickering() {
        let (mut meter, start) = (Meter::new(), Instant::now());
        let (mut side, mut changes) = (-1, 0);
        for ms in (0..600_000).step_by(33) {
            if meter.decide(side, start + Duration::from_millis(ms)) != 0 {
                side = -side;
                changes += 1;
            }
        }
        assert!(changes < 11, "{changes}");
        // 一閃而過的亮度不算
        let mut meter = Meter::new();
        assert!((0..100).all(|i| meter.decide(if i % 20 < 10 { -1 } else { 0 }, start + Duration::from_millis(i * 33)) == 0));
    }
}
