//! 自動置中：依臉的位置決定裁切框，用臨界阻尼彈簧慢慢跟，小動作不動鏡頭。

use super::image::{Crop, Image};

/// 臉中心放在畫面由上往下 42% 的地方（上方留一點頭頂空間）
const FACE_HEIGHT: f32 = 0.42;
/// 彈簧角頻率（1/秒）：約一秒走到定位
const OMEGA: f32 = 2.4;
/// 臉偏離目前構圖超過這個比例（相對裁切框高）才重新取景
const MOVE_THRESHOLD: f32 = 0.07;
const ZOOM_THRESHOLD: f32 = 0.16;
/// 臉不見多久才慢慢退回全景
const LOST_AFTER: f32 = 2.0;
/// 最多放大幾倍：再大畫面就糊了
const MAX_ZOOM: f32 = 2.2;
/// 臉靠邊時最多再縮到原本取景的幾成
const TIGHTEN: f32 = 0.7;

/// 臉的外框（來源像素）。
#[derive(Clone, Copy, Debug)]
pub struct Face {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub score: f32,
}

/// 彈簧追的三個量：裁切框中心與高度。
type Pose = [f32; 3];

#[derive(Default)]
pub struct Follower {
    pose: Option<Pose>,
    velocity: Pose,
    target: Pose,
    lost: f32,
}

/// 把要入鏡的臉包成一個框：最大那張，加上至少有它一半大的（旁邊的同事）。
fn group(faces: &[Face]) -> Option<Face> {
    let largest = faces.iter().copied().max_by(|a, b| a.height.total_cmp(&b.height))?;
    Some(faces.iter().filter(|f| f.height >= largest.height * 0.5).fold(largest, |all, f| {
        let (x, y) = (all.x.min(f.x), all.y.min(f.y));
        let (right, bottom) = ((all.x + all.width).max(f.x + f.width), (all.y + all.height).max(f.y + f.height));
        Face { x, y, width: right - x, height: all.height.max(bottom - y), score: all.score }
    }))
}

impl Follower {
    /// 新的偵測結果。`size` 是臉高佔畫面高的比例（取景遠近）。
    pub fn observe(&mut self, faces: &[Face], source: &Image, aspect: f32, size: f32, elapsed: f32) {
        let full = full_pose(source, aspect);
        let Some(face) = group(faces) else {
            self.lost += elapsed;
            if self.lost > LOST_AFTER {
                self.target = full;
            }
            return;
        };
        self.lost = 0.0;
        // 多人時寬度也要裝得下
        let height = (face.height / size).max(face.width * 1.6 / aspect);
        let (cx, cy) = (face.x + face.width / 2.0, face.y + face.height / 2.0);
        // 臉太靠邊時照原大小裁會頂到畫面邊緣，拉近一點才真的置中
        let centred = 2.0 * cx.min(source.width as f32 - cx) / aspect;
        let height = height.min(centred.max(height * TIGHTEN)).clamp(full[2] / MAX_ZOOM, full[2]);
        let (half_w, half_h) = (height * aspect / 2.0, height / 2.0);
        let wanted = [
            cx.clamp(half_w, (source.width as f32 - half_w).max(half_w)),
            (cy + (0.5 - FACE_HEIGHT) * height).clamp(half_h, (source.height as f32 - half_h).max(half_h)),
            height,
        ];
        let moved = (wanted[0] - self.target[0]).abs().max((wanted[1] - self.target[1]).abs()) > height * MOVE_THRESHOLD;
        let zoomed = (wanted[2] / self.target[2].max(1.0) - 1.0).abs() > ZOOM_THRESHOLD;
        if self.pose.is_none() || moved || zoomed {
            self.target = wanted;
        }
    }

    pub fn crop(&mut self, source: &Image, aspect: f32, elapsed: f32) -> Crop {
        let full = full_pose(source, aspect);
        if self.target[2] == 0.0 {
            self.target = full;
        }
        let pose = self.pose.get_or_insert(full);
        let dt = elapsed.min(0.1);
        for i in 0..3 {
            let pull = OMEGA * OMEGA * (self.target[i] - pose[i]) - 2.0 * OMEGA * self.velocity[i];
            self.velocity[i] += pull * dt;
            pose[i] += self.velocity[i] * dt;
        }
        let height = pose[2].clamp(full[2] / MAX_ZOOM, full[2]);
        let width = height * aspect;
        Crop {
            x: (pose[0] - width / 2.0).clamp(0.0, source.width as f32 - width),
            y: (pose[1] - height / 2.0).clamp(0.0, source.height as f32 - height),
            width,
            height,
        }
    }
}

fn full_pose(source: &Image, aspect: f32) -> Pose {
    let (w, h) = (source.width as f32, source.height as f32);
    [w / 2.0, h / 2.0, h.min(w / aspect)]
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const ASPECT: f32 = 16.0 / 9.0;

    /// 跑幾秒；每一格都不能超出畫面、不能突然跳走
    fn settle(follower: &mut Follower, source: &Image, faces: &[Face], seconds: f32) -> Result<Crop, TestCaseError> {
        let mut crop = follower.crop(source, ASPECT, 0.0);
        for frame in 0..(seconds * 30.0) as i32 {
            if frame % 6 == 0 {
                follower.observe(faces, source, ASPECT, 0.3, 0.2);
            }
            let next = follower.crop(source, ASPECT, 1.0 / 30.0);
            prop_assert!((next.x - crop.x).abs() < 80.0 && (next.height - crop.height).abs() < 40.0, "跳走了 {crop:?} -> {next:?}");
            prop_assert!(next.x >= 0.0 && next.y >= 0.0 && next.x + next.width <= 1920.5 && next.y + next.height <= 1080.5);
            crop = next;
        }
        Ok(crop)
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(64))]
        /// 臉在哪裡都拍得到，坐著小晃鏡頭不跟著晃，人離開就回到全景
        #[test]
        fn the_face_stays_in_view(x in 0.0f32..1700.0, y in 0.0f32..800.0, height in 60.0f32..270.0, sway in prop::collection::vec(-3.0f32..3.0, 1..12)) {
            let source = Image::new(1920, 1080);
            let mut follower = Follower::default();
            let face = Face { x, y, width: height * 0.8, height, score: 0.9 };
            let crop = settle(&mut follower, &source, &[face], 6.0)?;
            let (cx, cy) = (face.x + face.width / 2.0, face.y + face.height / 2.0);
            prop_assert!(cx > crop.x && cx < crop.x + crop.width && cy > crop.y && cy < crop.y + crop.height, "{crop:?}");
            let mut moves = 0;
            for off in sway {
                let before = follower.target;
                follower.observe(&[Face { x: x + off, ..face }], &source, ASPECT, 0.3, 0.2);
                moves += usize::from(follower.target != before);
            }
            prop_assert!(moves <= 1, "小晃 {moves} 次都重新取景");
            prop_assert!(settle(&mut follower, &source, &[], 8.0)?.height > 1075.0);
        }
    }
}
