//! DPDFNet-2 48 kHz HR 的串流推論：20 ms 窗、10 ms 一格，跟官方 `StreamEnhancer` 同一套算法。

use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use ort::session::Session;
use ort::value::TensorRef;
use realfft::num_complex::Complex32;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};

use crate::runtime::{Device, Runtime};

pub const SAMPLE_RATE: u32 = 48_000;
pub const HOP: usize = 480;
const WINDOW: usize = HOP * 2;
const BINS: usize = HOP + 1;
/// 輸出比輸入晚幾個樣本（50 ms，互相關實測）；保留原音時要對齊，不然會有回音感
const LATENCY: usize = HOP * 5;
/// 連續這麼多格完全無聲（麥克風靜音）就不推論
const SILENT_HOPS: u32 = 50;
const SILENCE_PEAK: f32 = 1e-5;

pub struct Denoiser {
    session: Session,
    initial_state: Vec<f32>,
    state: Vec<f32>,
    window: [f32; WINDOW],
    input: [f32; WINDOW],
    overlap: [f32; HOP],
    dry: std::collections::VecDeque<f32>,
    forward: Arc<dyn RealToComplex<f32>>,
    inverse: Arc<dyn ComplexToReal<f32>>,
    silent: u32,
}

fn initial_state(session: &Session) -> Result<Vec<f32>> {
    let meta = session.metadata()?;
    let field = |key: &str| meta.custom(key).with_context(|| format!("model metadata {key}"));
    let list = |key: &str| -> Result<Vec<f32>> { field(key)?.split(',').map(|v| Ok(v.trim().parse()?)).collect() };
    let size: usize = field("state_size")?.parse()?;
    let head = [list("erb_norm_init")?, list("spec_norm_init")?].concat();
    ensure!(head.len() <= size, "model state metadata does not fit");
    let mut state = head;
    state.resize(size, 0.0);
    Ok(state)
}

impl Denoiser {
    pub fn new(runtime: &Runtime, model: &Path) -> Result<Self> {
        let session = runtime.session(model, Device::Cpu { threads: 1 })?;
        let initial_state = initial_state(&session)?;
        let mut planner = RealFftPlanner::<f32>::new();
        let window = std::array::from_fn(|i| {
            let s = (0.5 * std::f32::consts::PI * (i as f32 + 0.5) / HOP as f32).sin();
            (0.5 * std::f32::consts::PI * s * s).sin()
        });
        Ok(Self {
            session,
            state: initial_state.clone(),
            initial_state,
            window,
            input: [0.0; WINDOW],
            overlap: [0.0; HOP],
            dry: std::iter::repeat_n(0.0, LATENCY).collect(),
            forward: planner.plan_fft_forward(WINDOW),
            inverse: planner.plan_fft_inverse(WINDOW),
            silent: 0,
        })
    }

    /// 吃一格、吐一格。`keep` 是保留多少原音（0＝全降噪）。
    pub fn process(&mut self, hop: &[f32; HOP], keep: f32) -> Result<[f32; HOP]> {
        self.input.copy_within(HOP.., 0);
        self.input[HOP..].copy_from_slice(hop);
        self.dry.extend(hop);
        let dry: [f32; HOP] = std::array::from_fn(|_| self.dry.pop_front().unwrap_or(0.0));

        self.silent = if hop.iter().all(|s| s.abs() < SILENCE_PEAK) { self.silent.saturating_add(1) } else { 0 };
        if self.silent > SILENT_HOPS {
            if self.silent == SILENT_HOPS + 1 {
                self.state.copy_from_slice(&self.initial_state);
                self.overlap = [0.0; HOP];
            }
            return Ok([0.0; HOP]);
        }

        let mut frame: Vec<f32> = self.input.iter().zip(&self.window).map(|(s, w)| s * w).collect();
        let mut bins = vec![Complex32::default(); BINS];
        self.forward.process(&mut frame, &mut bins).map_err(|e| anyhow::anyhow!("{e}"))?;
        let spec: Vec<f32> = bins.iter().flat_map(|c| [c.re, c.im]).collect();
        {
            let outputs = self.session.run(ort::inputs![
                "spec" => TensorRef::from_array_view(([1usize, 1, BINS, 2], spec.as_slice()))?,
                "state_in" => TensorRef::from_array_view(([self.state.len()], self.state.as_slice()))?,
            ])?;
            let (_, enhanced) = outputs["spec_e"].try_extract_tensor::<f32>()?;
            for (bin, pair) in bins.iter_mut().zip(enhanced.chunks_exact(2)) {
                *bin = Complex32::new(pair[0], pair[1]);
            }
            self.state.copy_from_slice(outputs["state_out"].try_extract_tensor::<f32>()?.1);
        }
        // 實數 FFT 的頭尾兩格虛部必須是 0，模型不保證
        bins[0].im = 0.0;
        bins[BINS - 1].im = 0.0;
        self.inverse.process(&mut bins, &mut frame).map_err(|e| anyhow::anyhow!("{e}"))?;
        let scale = 1.0 / WINDOW as f32;
        for (sample, w) in frame.iter_mut().zip(&self.window) {
            *sample *= w * scale;
        }
        let out = std::array::from_fn(|i| (frame[i] + self.overlap[i]) * (1.0 - keep) + dry[i] * keep);
        self.overlap.copy_from_slice(&frame[HOP..]);
        Ok(out)
    }
}
