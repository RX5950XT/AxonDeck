//! 麥克風引擎：只在有程式收「虛擬麥克風」（或使用者正在試聽、看音量）時才開真的麥克風。
//! 收音與送出：Windows 走 WASAPI＋VB-CABLE，Linux 走 PulseAudio／PipeWire（`pulse.rs`）。

#[cfg_attr(windows, path = "wasapi.rs")]
#[cfg_attr(target_os = "linux", path = "pulse.rs")]
pub mod backend;
#[cfg(windows)]
mod defaults;
pub mod denoise;
#[cfg_attr(target_os = "linux", path = "devices_pulse.rs")]
pub mod devices;
pub mod level;
pub mod stream;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::engine_io::{commands, emit, emit_error};
use crate::runtime::Runtime;
#[cfg(windows)]
pub use defaults::{guard as guard_defaults, name_cable};
use denoise::SAMPLE_RATE;
use stream::{Com, Sample, Shared, Stream};

const TICK: Duration = Duration::from_millis(100);
/// 看虛擬麥克風有沒有人用的間隔，與沒人用之後多久才關掉真的麥克風
const WATCH_EVERY: Duration = Duration::from_millis(300);
const LINGER: Duration = Duration::from_secs(3);
const RETRY_AFTER: Duration = Duration::from_secs(3);

#[derive(Deserialize, Clone, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
struct Config {
    enabled: bool,
    input: String,
    /// 降噪強度 0–100
    strength: f32,
    auto_level: bool,
}

struct Engine {
    runtime: Runtime,
    model: PathBuf,
    config: Config,
    shared: Arc<Shared>,
    stream: Option<(Stream, bool)>,
    /// 頁面開著「看音量」
    meter: bool,
    sample_dir: Option<PathBuf>,
    used_at: Option<Instant>,
    watched_at: Option<Instant>,
    failed_at: Option<Instant>,
    last_state: Value,
}

pub fn run(runtime_dir: &Path, model: &Path) -> Result<()> {
    let _com = Com::start()?;
    let mut engine = Engine {
        runtime: Runtime::load(runtime_dir)?,
        model: model.to_owned(),
        config: Config::default(),
        shared: Arc::new(Shared::default()),
        stream: None,
        meter: false,
        sample_dir: None,
        used_at: None,
        watched_at: None,
        failed_at: None,
        last_state: Value::Null,
    };
    let inbox = commands();
    emit(json!({ "type": "ready" }));
    loop {
        match inbox.recv_timeout(TICK) {
            Ok(command) => engine.handle(&command),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
        engine.tick();
    }
}

impl Engine {
    fn handle(&mut self, command: &Value) {
        match command["cmd"].as_str() {
            Some("config") => match serde_json::from_value::<Config>(command["config"].clone()) {
                Ok(config) => self.configure(config),
                Err(error) => eprintln!("bad config: {error}"),
            },
            Some("meter") => self.meter = command["on"] == true,
            Some("sample") => {
                let seconds = command["seconds"].as_u64().unwrap_or(5).clamp(1, 15) as usize;
                self.sample_dir = command["dir"].as_str().map(PathBuf::from);
                let empty = Sample { remaining: seconds * SAMPLE_RATE as usize, before: Vec::new(), after: Vec::new() };
                *self.shared.sample.lock().unwrap_or_else(|e| e.into_inner()) = Some(empty);
            }
            other => eprintln!("unknown command {other:?}"),
        }
    }

    fn configure(&mut self, config: Config) {
        if config.input != self.config.input {
            self.stream = None;
        }
        Shared::store(&self.shared.keep, 1.0 - (config.strength / 100.0).clamp(0.0, 1.0));
        self.shared.auto_level.store(config.auto_level, Ordering::Relaxed);
        self.config = config;
        self.failed_at = None;
        self.watched_at = None;
    }

    fn tick(&mut self) {
        if self.stream.as_ref().is_some_and(|(s, _)| s.failed()) {
            // 麥克風被拔掉之類：收掉，幾秒後再試
            self.stream = None;
            self.failed_at = Some(Instant::now());
            emit(json!({ "type": "error", "code": "MIC_LOST" }));
        }
        if self.watched_at.is_none_or(|t| t.elapsed() >= WATCH_EVERY) {
            self.watched_at = Some(Instant::now());
            if let Err(error) = self.sync() {
                self.stream = None;
                self.failed_at = Some(Instant::now());
                emit_error("MIC_OPEN", &error);
            }
        }
        self.finish_sample();
        if self.meter && self.stream.is_some() {
            emit(json!({
                "type": "level",
                "input": Shared::load(&self.shared.input_db),
                "output": Shared::load(&self.shared.output_db),
                "inferMs": Shared::load(&self.shared.infer_us) / 1000.0,
            }));
        }
    }

    /// 依現在有沒有人要用，決定麥克風開或關。
    fn sync(&mut self) -> Result<()> {
        let cable = devices::find_cable()?;
        // Linux 的虛擬麥克風在音訊伺服器重開（登出、重開機）後就不見了，開著功能就補建
        #[cfg(target_os = "linux")]
        let cable = match cable {
            None if self.config.enabled => Some(devices::ensure_cable()?),
            other => other,
        };
        let live = self.config.enabled && cable.as_ref().is_some_and(|c| devices::in_use(&c.capture.id).unwrap_or(false));
        if live {
            self.used_at = Some(Instant::now());
        }
        let in_call = self.config.enabled && self.used_at.is_some_and(|t| t.elapsed() < LINGER);
        let wanted = in_call || self.meter || self.sample_dir.is_some();
        if !wanted {
            self.stream = None;
        } else if self.stream.as_ref().is_none_or(|(_, output)| *output != in_call) && self.failed_at.is_none_or(|t| t.elapsed() >= RETRY_AFTER) {
            self.stream = None;
            let input = devices::pick_input(&self.config.input)?;
            let output = cable.as_ref().filter(|_| in_call).map(|c| c.render.id.as_str());
            let stream = Stream::start(&self.runtime, &self.model, &input.id, output, self.shared.clone())?;
            self.stream = Some((stream, in_call));
            self.failed_at = None;
        }
        let state = json!({
            "type": "state",
            "running": self.stream.is_some(),
            "live": live,
            "device": cable.map(|c| c.capture.name),
        });
        if state != self.last_state {
            emit(state.clone());
            self.last_state = state;
        }
        Ok(())
    }

    fn finish_sample(&mut self) {
        let mut slot = self.shared.sample.lock().unwrap_or_else(|e| e.into_inner());
        if !slot.as_ref().is_some_and(|s| s.remaining == 0) {
            return;
        }
        let (Some(sample), Some(dir)) = (slot.take(), self.sample_dir.take()) else { return };
        drop(slot);
        let saved = write_wav(&dir.join("before.wav"), &sample.before).and_then(|_| write_wav(&dir.join("after.wav"), &sample.after));
        match saved {
            Ok(()) => emit(json!({ "type": "sample" })),
            Err(error) => emit_error("SAMPLE_WRITE", &error),
        }
    }
}

pub fn write_wav(path: &Path, samples: &[f32]) -> Result<()> {
    let bytes = samples.len() as u32 * 2;
    let mut out = Vec::with_capacity(44 + bytes as usize);
    out.extend(b"RIFF");
    out.extend((36 + bytes).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(SAMPLE_RATE.to_le_bytes());
    out.extend((SAMPLE_RATE * 2).to_le_bytes());
    out.extend(2u16.to_le_bytes());
    out.extend(16u16.to_le_bytes());
    out.extend(b"data");
    out.extend(bytes.to_le_bytes());
    out.extend(samples.iter().flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes()));
    std::fs::write(path, out)?;
    Ok(())
}

/// 離線跑一個 48 kHz 單聲道 WAV（驗證音質用）。
pub fn enhance_file(runtime_dir: &Path, model: &Path, input: &Path, output: &Path) -> Result<()> {
    let bytes = std::fs::read(input)?;
    let data = bytes.windows(4).position(|w| w == b"data").ok_or_else(|| anyhow::anyhow!("not a WAV file"))? + 8;
    let samples: Vec<f32> = bytes[data..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    let runtime = Runtime::load(runtime_dir)?;
    let mut denoiser = denoise::Denoiser::new(&runtime, model)?;
    let started = Instant::now();
    let mut clean = Vec::with_capacity(samples.len());
    for chunk in samples.chunks_exact(denoise::HOP) {
        clean.extend(denoiser.process(chunk.try_into()?, 0.0)?);
    }
    let seconds = samples.len() as f64 / SAMPLE_RATE as f64;
    emit(json!({ "type": "enhanced", "seconds": seconds, "rtf": started.elapsed().as_secs_f64() / seconds }));
    write_wav(output, &clean)
}
