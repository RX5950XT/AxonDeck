//! 鏡頭亮度。鏡頭自己決定時，房間暗就把每張拍久一點（1/8 秒），一秒只剩 8 張、手一動就糊，白衣服還會爆掉。
//! 所以固定拍 1/64 秒：寧可暗不要糊。1/32 秒時手快一點就糊到認不出來（食指差 160 像素、拖曳會斷），
//! 1/64 秒就算亮度只剩三成，食指也只差 15 像素。白掉的地方拍完再修圖救不回來（試過五種，整體都沒比原圖準）。
//! 結束時還原成使用者原本的設定。

use super::source::{Camera, Shutter};

/// 曝光的單位是 2 的次方秒：平常 -6＝1/64 秒；真的太暗才到 -5＝1/32 秒，再久一秒就拍不到 30 張
const USUAL: i32 = -6;
const LONGEST: i32 = -5;

pub struct Exposure {
    shutter: Shutter,
    /// None＝鏡頭自己決定
    now: Option<i32>,
}

impl Exposure {
    /// 鏡頭不給調就回 None，照它原本的樣子拍。
    pub fn open(camera: &Camera) -> Option<Self> {
        let shutter = camera.shutter()?;
        let (shortest, longest) = shutter.range();
        if !(shortest..=longest).contains(&LONGEST) {
            return None;
        }
        let mut exposure = Self { shutter, now: None };
        exposure.set(Some(USUAL.max(shortest)));
        Some(exposure)
    }

    /// 1＝拍亮一格、-1＝拍暗一格。最亮就是 1/32 秒；已經最短還是太亮，才交給鏡頭自己決定。
    pub fn step(&mut self, by: i32) {
        match self.now {
            Some(now) if by < 0 => self.set(Some(now - 1).filter(|next| *next >= self.shutter.range().0)),
            Some(now) if now < LONGEST => self.set(Some(now + 1)),
            Some(_) => {}
            None if by > 0 => self.set(Some(LONGEST)),
            None => {}
        }
    }

    fn set(&mut self, next: Option<i32>) {
        let done = next.map_or_else(|| self.shutter.auto(LONGEST), |value| self.shutter.fix(value));
        eprintln!("[camera] exposure {:?} -> {next:?} ({done:?})", self.now);
        if done.is_ok() {
            self.now = next;
        }
    }
}

impl Drop for Exposure {
    fn drop(&mut self) {
        self.shutter.restore();
    }
}
