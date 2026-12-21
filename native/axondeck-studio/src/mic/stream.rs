//! 即時管線：真麥克風 → 降噪 → 自動音量 → 虛擬音源線。
//!
//! 兩個執行緒：收音緒負責推論，播放緒只從佇列拿資料。兩張卡的時脈不會一樣快，
//! 播放緒依佇列長短微調取樣速率（最多 ±0.5%，聽不出來），不會越積越多或斷斷續續。
//! 怎麼跟系統收音、送音交給 `backend`（Windows 是 WASAPI，Linux 是 PulseAudio／PipeWire）。

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::Result;

pub use super::backend::Com;
use super::backend::{capture, realtime, render};
use super::denoise::{Denoiser, HOP};
use super::level::{Leveler, rms_db};
use crate::runtime::Runtime;

/// 播放佇列想維持的長度（樣本）與上限；超過上限代表卡過，直接丟舊的追上即時
const TARGET_QUEUE: f32 = 960.0;
const MAX_QUEUE: usize = 4800;

/// 執行中可以改的設定與量到的數字（f32 以位元存）。
#[derive(Default)]
pub struct Shared {
    pub keep: AtomicU32,
    pub auto_level: AtomicBool,
    pub input_db: AtomicU32,
    pub output_db: AtomicU32,
    pub infer_us: AtomicU32,
    /// 試聽錄音：原音與處理後各一份
    pub sample: Mutex<Option<Sample>>,
    pub(super) stop: AtomicBool,
    failed: AtomicBool,
}

pub struct Sample {
    pub remaining: usize,
    pub before: Vec<f32>,
    pub after: Vec<f32>,
}

impl Shared {
    pub fn load(cell: &AtomicU32) -> f32 {
        f32::from_bits(cell.load(Ordering::Relaxed))
    }
    pub fn store(cell: &AtomicU32, value: f32) {
        cell.store(value.to_bits(), Ordering::Relaxed);
    }
    pub(super) fn stopping(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }
}

pub type Queue = Mutex<VecDeque<f32>>;

pub struct Stream {
    pub shared: Arc<Shared>,
    threads: Vec<JoinHandle<()>>,
}

impl Stream {
    /// `output` 是 None 時只處理不送出（還沒裝虛擬麥克風也能試聽）。
    pub fn start(runtime: &Runtime, model: &Path, input: &str, output: Option<&str>, shared: Arc<Shared>) -> Result<Self> {
        let denoiser = Denoiser::new(runtime, model)?;
        shared.stop.store(false, Ordering::Relaxed);
        shared.failed.store(false, Ordering::Relaxed);
        let queue = Arc::new(Queue::new(VecDeque::with_capacity(MAX_QUEUE * 2)));
        let mut threads = Vec::new();
        if let Some(id) = output.map(str::to_owned) {
            let (shared, queue) = (shared.clone(), queue.clone());
            threads.push(spawn(shared, move |shared| render(&id, &queue, shared)));
        }
        let (id, sink) = (input.to_owned(), output.map(|_| queue));
        threads.push(spawn(shared.clone(), move |shared| {
            let mut processor = Processor { denoiser, leveler: Leveler::default(), pending: VecDeque::new(), sink: sink.as_deref() };
            capture(&id, &mut processor, shared)
        }));
        Ok(Self { shared, threads })
    }

    pub fn failed(&self) -> bool {
        self.shared.failed.load(Ordering::Relaxed)
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
        for cell in [&self.shared.input_db, &self.shared.output_db] {
            Shared::store(cell, -100.0);
        }
    }
}

fn spawn(shared: Arc<Shared>, body: impl FnOnce(&Shared) -> Result<()> + Send + 'static) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let result = Com::start().and_then(|_com| realtime(|| body(&shared)));
        if let Err(error) = result {
            eprintln!("[audio] {error:#}");
            shared.failed.store(true, Ordering::Relaxed);
        }
    })
}

/// 收音緒：收到的樣本湊滿一格（10 ms）就降噪、調音量，送進播放佇列。
pub struct Processor<'a> {
    denoiser: Denoiser,
    leveler: Leveler,
    pending: VecDeque<f32>,
    sink: Option<&'a Queue>,
}

impl Processor<'_> {
    pub fn push(&mut self, samples: impl IntoIterator<Item = f32>, shared: &Shared) -> Result<()> {
        self.pending.extend(samples);
        while self.pending.len() >= HOP {
            let raw: [f32; HOP] = std::array::from_fn(|_| self.pending.pop_front().unwrap_or(0.0));
            let started = Instant::now();
            let mut clean = self.denoiser.process(&raw, Shared::load(&shared.keep))?;
            self.leveler.process(&mut clean, shared.auto_level.load(Ordering::Relaxed));
            publish(shared, &raw, &clean, started.elapsed());
            if let Some(sink) = self.sink {
                let mut queue = sink.lock().unwrap_or_else(|e| e.into_inner());
                queue.extend(clean);
                if queue.len() > MAX_QUEUE {
                    let extra = queue.len() - TARGET_QUEUE as usize;
                    queue.drain(..extra);
                }
            }
        }
        Ok(())
    }
}

fn publish(shared: &Shared, raw: &[f32], clean: &[f32], took: Duration) {
    let hold = |cell: &AtomicU32, now: f32| Shared::store(cell, now.max(Shared::load(cell) - 0.4));
    hold(&shared.input_db, rms_db(raw));
    hold(&shared.output_db, rms_db(clean));
    let previous = Shared::load(&shared.infer_us);
    Shared::store(&shared.infer_us, previous + (took.as_micros() as f32 - previous) * 0.02);
    if let Some(sample) = shared.sample.lock().unwrap_or_else(|e| e.into_inner()).as_mut()
        && sample.remaining > 0
    {
        sample.before.extend(raw);
        sample.after.extend(clean);
        sample.remaining = sample.remaining.saturating_sub(raw.len());
    }
}

/// 依佇列長度微調速率的線性內插取樣器。
#[derive(Default)]
pub struct Drift {
    position: f32,
    previous: f32,
    current: f32,
    primed: bool,
}

impl Drift {
    pub fn next(&mut self, queue: &mut VecDeque<f32>) -> f32 {
        if !self.primed {
            // 先存到目標長度再開始放，開頭才不會斷斷續續
            if (queue.len() as f32) < TARGET_QUEUE {
                return 0.0;
            }
            self.primed = true;
        }
        self.position += 1.0 + ((queue.len() as f32 - TARGET_QUEUE) / TARGET_QUEUE * 0.005).clamp(-0.005, 0.005);
        while self.position >= 1.0 {
            let Some(sample) = queue.pop_front() else {
                (self.primed, self.position) = (false, 0.0);
                return 0.0;
            };
            (self.previous, self.current) = (self.current, sample);
            self.position -= 1.0;
        }
        self.previous + (self.current - self.previous) * self.position
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 兩邊時脈差 0.2%（很差的 USB 麥克風）跑十分鐘：佇列要穩住，不能溢位也不能斷音
    #[test]
    fn drift_keeps_queue_stable_when_clocks_differ() {
        for speed in [0.998f64, 1.002] {
            let mut queue = VecDeque::new();
            let mut drift = Drift::default();
            let (mut owed, mut gaps) = (0.0, 0);
            for tick in 0..60_000 {
                owed += HOP as f64 * speed;
                while owed >= HOP as f64 {
                    queue.extend([0.5f32; HOP]);
                    owed -= HOP as f64;
                }
                let silent = (0..HOP).filter(|_| drift.next(&mut queue) == 0.0).count();
                if tick > 10 && silent > 0 {
                    gaps += 1;
                }
                assert!(queue.len() < MAX_QUEUE);
            }
            assert_eq!(gaps, 0, "speed {speed}");
        }
    }
}
