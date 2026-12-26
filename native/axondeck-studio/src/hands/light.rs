//! 鏡頭亮度。鏡頭自己決定時，房間暗就把每張拍久一點（1/8 秒），一秒只剩 8 張、手一動就糊，白衣服還會爆掉。
//! 所以固定拍 1/64 秒：寧可暗不要糊。1/32 秒時手快一點就糊到認不出來（食指差 160 像素、拖曳會斷），
//! 1/64 秒就算亮度只剩三成，食指也只差 15 像素。白掉的地方拍完再修圖救不回來（試過五種，整體都沒比原圖準）。
//! 結束時還原成使用者原本的設定。

use std::time::{Duration, Instant};

use windows::Win32::Media::DirectShow::{CameraControl_Exposure, CameraControl_Flags_Auto, CameraControl_Flags_Manual, IAMCameraControl};

use crate::camera::hub::SharedCamera;
use crate::camera::image::Image;

const EXPOSURE: i32 = CameraControl_Exposure.0;
const AUTO: i32 = CameraControl_Flags_Auto.0;
const MANUAL: i32 = CameraControl_Flags_Manual.0;
/// 曝光的單位是 2 的次方秒：平常 -6＝1/64 秒；真的太暗才到 -5＝1/32 秒，再久一秒就拍不到 30 張
const USUAL: i32 = -6;
const LONGEST: i32 = -5;

pub struct Exposure {
    control: IAMCameraControl,
    /// 原本的設定：數值、自動或手動
    before: (i32, i32),
    shortest: i32,
    /// None＝鏡頭自己決定
    now: Option<i32>,
}

impl Exposure {
    /// 鏡頭不給調就回 None，照它原本的樣子拍。
    pub fn open(camera: &SharedCamera) -> Option<Self> {
        let control: IAMCameraControl = camera.control()?;
        let (mut value, mut mode) = (0, 0);
        let (mut shortest, mut longest, mut step, mut usual, mut modes) = (0, 0, 0, 0, 0);
        unsafe {
            control.Get(EXPOSURE, &mut value, &mut mode).ok()?;
            control.GetRange(EXPOSURE, &mut shortest, &mut longest, &mut step, &mut usual, &mut modes).ok()?;
        }
        eprintln!("[hands] exposure {shortest}..{longest} modes {modes}, was {value} mode {mode}");
        if modes & MANUAL == 0 || !(shortest..=longest).contains(&LONGEST) {
            return None;
        }
        let mut exposure = Self { control, before: (value, mode), shortest, now: None };
        exposure.set(Some(USUAL.max(shortest)));
        Some(exposure)
    }

    /// 1＝拍亮一格、-1＝拍暗一格。最亮就是 1/32 秒；已經最短還是太亮，才交給鏡頭自己決定。
    pub fn step(&mut self, by: i32) {
        match self.now {
            Some(now) if by < 0 => self.set(Some(now - 1).filter(|next| *next >= self.shortest)),
            Some(now) if now < LONGEST => self.set(Some(now + 1)),
            Some(_) => {}
            None if by > 0 => self.set(Some(LONGEST)),
            None => {}
        }
    }

    fn set(&mut self, next: Option<i32>) {
        let done = unsafe { self.control.Set(EXPOSURE, next.unwrap_or(LONGEST), if next.is_some() { MANUAL } else { AUTO }) };
        eprintln!("[hands] exposure {:?} -> {next:?} ({done:?})", self.now);
        if done.is_ok() {
            self.now = next;
        }
    }
}

impl Drop for Exposure {
    fn drop(&mut self) {
        let _ = unsafe { self.control.Set(EXPOSURE, self.before.0, self.before.1) };
    }
}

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
