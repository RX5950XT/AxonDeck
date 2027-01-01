//! 一小塊畫面 → 21 個關節（RTMPose-m）。每個能用的裝置各備一份、各自一條執行緒，正在用的卡住就把同一張交給下一個。

use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, TryRecvError, channel, sync_channel};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use ort::session::Session;
use ort::value::TensorRef;

use crate::camera::image::Image;
use crate::runtime::{Device, Runtime};

pub const POSE_SIDE: usize = 256;
pub const JOINTS: usize = 21;
/// 一格輸出是半個像素
const BINS: usize = POSE_SIDE * 2;
/// 沒有顯示卡可用時認關節要多一點人手，才趕得上一秒 30 張
const POSE_CPU_THREADS: usize = 6;
/// 認一次關節超過這麼久＝這個裝置正被別的程式佔滿（顯示卡在跑大模型時會一次卡 0.7 秒），不等了
const STALL: Duration = Duration::from_millis(40);
const MAX_GPUS: i32 = 3;
const REHEARSALS: usize = 12;

/// 模型的正規化參數（平均、標準差），照 B、G、R 排
pub type Norm = ([f32; 3], [f32; 3]);
pub const OPENMMLAB: Norm = ([103.53, 116.28, 123.675], [57.375, 57.12, 58.395]);
pub const HAGRID: Norm = ([127.0; 3], [128.0; 3]);

/// 每個關節的 x、y、可信度（來源像素）
pub type Joints = [[f32; 3]; JOINTS];

/// 一個裝置：一次交一張，答案從另一頭回來
struct Worker {
    name: String,
    asks: SyncSender<Image>,
    answers: Receiver<Result<Joints>>,
    /// 上次交的還沒回來
    busy: bool,
}

impl Worker {
    fn start(name: String, mut read: impl FnMut(&Image) -> Result<Joints> + Send + 'static) -> Self {
        let (asks, inbox) = sync_channel::<Image>(1);
        let (outbox, answers) = channel();
        std::thread::spawn(move || {
            for crop in inbox {
                if outbox.send(read(&crop)).is_err() {
                    break;
                }
            }
        });
        Self { name, asks, answers, busy: false }
    }

    /// 上次卡住的那張回來了沒；回來了才能再交
    fn free(&mut self) -> bool {
        if self.busy {
            self.busy = matches!(self.answers.try_recv(), Err(TryRecvError::Empty));
        }
        !self.busy
    }

    /// None＝等太久
    fn read(&mut self, crop: &Image, wait: Duration) -> Result<Option<Joints>> {
        self.asks.send(crop.clone()).ok().context("hand joints stopped")?;
        match self.answers.recv_timeout(wait) {
            Ok(joints) => joints.map(Some),
            Err(RecvTimeoutError::Timeout) => {
                self.busy = true;
                Ok(None)
            }
            Err(RecvTimeoutError::Disconnected) => bail!("hand joints stopped"),
        }
    }
}

pub struct Pose {
    workers: Vec<Worker>,
    current: usize,
}

impl Pose {
    /// 每個裝置都先跑幾次，最慢那次最快的排前面：正被別的程式佔滿的自然排後面。
    /// 處理器要跟找手的模型和別的程式搶，明顯比較快才先用。
    pub fn load(runtime: &Runtime, model: &Path) -> Result<Self> {
        let blank = Image::new(POSE_SIDE, POSE_SIDE);
        let rehearse = |device: Device| -> Result<(Duration, Device, Session)> {
            let mut session = runtime.session(model, device)?;
            // 第一次要等顯示卡編程式，不算
            read_joints(&mut session, &blank)?;
            let mut worst = Duration::ZERO;
            for _ in 0..REHEARSALS {
                let began = Instant::now();
                read_joints(&mut session, &blank)?;
                worst = worst.max(began.elapsed());
            }
            Ok((worst, device, session))
        };
        let gpus = (0..MAX_GPUS).map_while(|index| rehearse(Device::Gpu { index }).ok());
        let mut ready: Vec<_> = gpus.collect();
        ready.push(rehearse(Device::Cpu { threads: POSE_CPU_THREADS })?);
        ready.sort_by_key(|(worst, device, _)| if matches!(device, Device::Cpu { .. }) { *worst * 2 } else { *worst });
        eprintln!("[hands] devices {:?}", ready.iter().map(|(worst, device, _)| (device, worst.as_millis())).collect::<Vec<_>>());
        let start = |(_, device, mut session): (Duration, Device, Session)| Worker::start(format!("{device:?}"), move |crop| read_joints(&mut session, crop));
        Ok(Self { workers: ready.into_iter().map(start).collect(), current: 0 })
    }

    /// 卡住或壞掉就把同一張交給下一個有空的；全都在忙才乾等。
    pub fn read(&mut self, crop: &Image) -> Result<Joints> {
        let count = self.workers.len();
        let mut failure = None;
        for turn in 0..count {
            let at = (self.current + turn) % count;
            if !self.workers[at].free() {
                continue;
            }
            match self.workers[at].read(crop, STALL) {
                Ok(Some(joints)) => {
                    if at != self.current {
                        eprintln!("[hands] {} is stuck, switching to {}", self.workers[self.current].name, self.workers[at].name);
                        self.current = at;
                    }
                    return Ok(joints);
                }
                Ok(None) => {}
                Err(error) => failure = Some(error),
            }
        }
        if let Some(error) = failure {
            return Err(error);
        }
        // 全都在忙：等目前這個，拿到的可能是上一張的答案，差一張看不出來
        let worker = &mut self.workers[self.current];
        worker.busy = false;
        worker.answers.recv().context("hand joints stopped")?
    }
}

fn read_joints(pose: &mut Session, crop: &Image) -> Result<Joints> {
    let input = planar(crop, [POSE_SIDE; 2], [2, 1, 0], OPENMMLAB);
    let outputs = pose.run(ort::inputs!["input" => TensorRef::from_array_view(([1usize, 3, POSE_SIDE, POSE_SIDE], input.as_slice()))?]).context("hand joints")?;
    let (_, across) = outputs["simcc_x"].try_extract_tensor::<f32>()?;
    let (_, down) = outputs["simcc_y"].try_extract_tensor::<f32>()?;
    anyhow::ensure!(across.len() == JOINTS * BINS && down.len() == JOINTS * BINS, "unexpected hand model output");
    Ok(std::array::from_fn(|joint| {
        let at = joint * BINS..(joint + 1) * BINS;
        let ((x, sx), (y, sy)) = (peak(&across[at.clone()]), peak(&down[at]));
        [x, y, sx.min(sy)]
    }))
}

/// 一條分數裡最高的位置（像素）與分數。旁邊幾格一起加權，比半像素一跳來得穩。
fn peak(bins: &[f32]) -> (f32, f32) {
    let (top, score) = bins.iter().enumerate().fold((0, f32::MIN), |best, (i, &v)| if v > best.1 { (i, v) } else { best });
    let (mut sum, mut weight) = (0.0, 0.0);
    for (i, &v) in bins.iter().enumerate().take(top + 4).skip(top.saturating_sub(3)) {
        let w = v.max(0.0) * v.max(0.0);
        sum += w * i as f32;
        weight += w;
    }
    (if weight > 0.0 { sum / weight } else { top as f32 } / 2.0, score)
}

/// 輕輕糊兩次：暗的時候鏡頭雜點多，關節會被雜點帶歪。左右兩邊各 2 像素會混到隔壁列，不影響辨識。
pub fn soften(image: &mut Image) {
    for step in [1, image.width, 1, image.width] {
        let source = image.data.clone();
        for i in 2 * step..source.len() - 2 * step {
            let at = [source[i - 2 * step], source[i - step], source[i], source[i + step], source[i + 2 * step]];
            image.data[i] = std::array::from_fn(|c| {
                let [a, b, c, d, e] = at.map(|pixel| pixel[c] as u16);
                ((a + 4 * b + 6 * c + 4 * d + e + 8) >> 4) as u8
            });
        }
    }
}

/// BGRX → 模型要的「一個顏色一整張」，右邊與下面不足的補灰。
pub fn planar(image: &Image, [wide, high]: [usize; 2], order: [usize; 3], (mean, std): Norm) -> Vec<f32> {
    let mut out = Vec::with_capacity(3 * wide * high);
    for c in order {
        let table: [f32; 256] = std::array::from_fn(|v| (v as f32 - mean[c]) / std[c]);
        let start = out.len();
        out.resize(start + wide * high, table[114]);
        for (line, row) in out[start..].chunks_exact_mut(wide).zip(image.data.chunks_exact(image.width)) {
            for (value, pixel) in line.iter_mut().zip(row) {
                *value = table[pixel[c] as usize];
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn worker(mark: usize, nap: u64) -> Worker {
        Worker::start(format!("worker {mark}"), move |_| {
            std::thread::sleep(Duration::from_millis(nap));
            Ok([[mark as f32; 3]; JOINTS])
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(6))]
        /// 正在用的裝置突然被佔滿：同一張馬上交給別的，不會整個停住
        #[test]
        fn a_stuck_device_hands_the_picture_over(count in 2usize..5, stuck in any::<prop::sample::Index>()) {
            let stuck = stuck.index(count);
            let mut pose = Pose { workers: (0..count).map(|i| worker(i, if i == stuck { 2_000 } else { 0 })).collect(), current: stuck };
            let began = Instant::now();
            let joints = pose.read(&Image::new(4, 4)).unwrap();
            prop_assert!(began.elapsed() < Duration::from_millis(1_500), "{:?}", began.elapsed());
            prop_assert!(pose.current != stuck && joints[0][0] == pose.current as f32);
            prop_assert!(!pose.workers[stuck].free());
        }
    }

    proptest! {
        /// 最高的那格在哪就答哪（一格半個像素），兩格一樣高就答中間
        #[test]
        fn the_peak_is_where_the_score_is(at in 4usize..BINS - 5, score in 0.1f32..1.0, twin: bool, noise in prop::collection::vec(-1.0f32..1.0, 1..BINS)) {
            let mut bins = [0.0; BINS];
            bins[at] = score;
            if twin { bins[at + 1] = score; }
            let (pixel, top) = peak(&bins);
            prop_assert!((pixel - (at as f32 + f32::from(u8::from(twin)) / 2.0) / 2.0).abs() < 1e-2);
            prop_assert_eq!(top, score);
            let (pixel, top) = peak(&noise);
            prop_assert!((0.0..=noise.len() as f32 / 2.0).contains(&pixel) && noise.iter().all(|v| *v <= top));
        }
    }
}
