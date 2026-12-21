//! 人像去背。高品質＝Robust Video Matting（有時間記憶、髮絲乾淨，跑顯示卡）；
//! 輕量＝MediaPipe Selfie（處理器幾毫秒就好，邊緣靠原圖引導補回來）。

use std::path::Path;

use anyhow::{Context, Result};
use half::f16;
use half::slice::HalfFloatSliceExt;
use ort::memory::{AllocationDevice, AllocatorType, MemoryInfo, MemoryType};
use ort::session::Session;
use ort::value::{DynValue, Tensor, TensorRef};

use super::image::Image;
use crate::runtime::{Device, Runtime};

pub enum Matter {
    Video(Box<VideoMatting>),
    Light(Box<SelfieMatting>),
}

impl Matter {
    pub fn load(runtime: &Runtime, models: &Path, gpu: Option<i32>) -> Result<Self> {
        Ok(match gpu {
            Some(index) => Self::Video(Box::new(VideoMatting::load(runtime, &models.join("rvm_mobilenetv3_fp16.onnx"), index)?)),
            None => Self::Light(Box::new(SelfieMatting::load(runtime, &models.join("selfie_landscape.onnx"))?)),
        })
    }

    /// 算出跟 `frame` 一樣大的遮罩（0–255）。
    pub fn run(&mut self, frame: &Image, alpha: &mut Vec<u8>) -> Result<()> {
        match self {
            Self::Video(model) => model.run(frame, alpha),
            Self::Light(model) => model.run(frame, alpha),
        }
    }
}

pub struct VideoMatting {
    session: Session,
    device: MemoryInfo<'static>,
    host: MemoryInfo<'static>,
    /// 前幾格的記憶，一直留在顯示卡上，不來回搬
    memory: Option<(usize, usize, Vec<DynValue>)>,
    table: [f16; 256],
    unpacked: Vec<f32>,
}

const MEMORY: [(&str, &str); 4] = [("r1i", "r1o"), ("r2i", "r2o"), ("r3i", "r3o"), ("r4i", "r4o")];
/// 模型內部先縮到長邊這麼大抓輪廓，再用原尺寸補細節（作者給上半身畫面的建議值）
const COARSE_SIDE: f32 = 480.0;

impl VideoMatting {
    fn load(runtime: &Runtime, model: &Path, index: i32) -> Result<Self> {
        Ok(Self {
            session: runtime.session(model, Device::Gpu { index })?,
            device: MemoryInfo::new(AllocationDevice::DIRECTML, 0, AllocatorType::Device, MemoryType::Default)?,
            host: MemoryInfo::new(AllocationDevice::CPU, 0, AllocatorType::Device, MemoryType::CPUOutput)?,
            memory: None,
            table: std::array::from_fn(|i| f16::from_f32(i as f32 / 255.0)),
            unpacked: Vec::new(),
        })
    }

    fn run(&mut self, frame: &Image, alpha: &mut Vec<u8>) -> Result<()> {
        let (w, h) = (frame.width, frame.height);
        let source = Tensor::from_array(([1usize, 3, h, w], planar(frame, &self.table)))?;
        let ratio = Tensor::from_array(([1usize], vec![(COARSE_SIDE / w.max(h) as f32).min(1.0)]))?;
        let memory = match self.memory.take() {
            Some((mw, mh, values)) if (mw, mh) == (w, h) => values,
            _ => MEMORY.iter().map(|_| Ok(Tensor::from_array(([1usize, 1, 1, 1], vec![f16::ZERO]))?.into_dyn())).collect::<Result<_>>()?,
        };
        let mut binding = self.session.create_binding()?;
        binding.bind_input("src", &source)?;
        binding.bind_input("downsample_ratio", &ratio)?;
        binding.bind_output_to_device("pha", &self.host)?;
        for ((input, output), value) in MEMORY.iter().zip(&memory) {
            binding.bind_input(*input, value)?;
            binding.bind_output_to_device(*output, &self.device)?;
        }
        let mut outputs = self.session.run_binding(&binding)?;
        let (_, matte) = outputs["pha"].try_extract_tensor::<f16>()?;
        self.unpacked.resize(matte.len(), 0.0);
        matte.convert_to_f32_slice(&mut self.unpacked);
        alpha.clear();
        alpha.extend(self.unpacked.iter().map(|v| (v * 255.0 + 0.5) as u8));
        let kept = MEMORY.iter().map(|(_, output)| outputs.remove(output).context("missing recurrent output")).collect::<Result<_>>()?;
        self.memory = Some((w, h, kept));
        Ok(())
    }
}

fn planar<T: Copy>(frame: &Image, table: &[T; 256]) -> Vec<T> {
    let mut out = Vec::with_capacity(frame.data.len() * 3);
    for channel in [2, 1, 0] {
        out.extend(frame.data.iter().map(|p| table[p[channel] as usize]));
    }
    out
}

pub struct SelfieMatting {
    session: Session,
    table: [f32; 256],
    previous: Vec<f32>,
}

const SMALL: (usize, usize) = (256, 144);

impl SelfieMatting {
    fn load(runtime: &Runtime, model: &Path) -> Result<Self> {
        Ok(Self {
            session: runtime.session(model, Device::Cpu { threads: 1 })?,
            table: std::array::from_fn(|i| i as f32 / 255.0),
            previous: Vec::new(),
        })
    }

    fn run(&mut self, frame: &Image, alpha: &mut Vec<u8>) -> Result<()> {
        let mut small = Image::new(SMALL.0, SMALL.1);
        let whole = super::image::Crop { x: 0.0, y: 0.0, width: frame.width as f32, height: frame.height as f32 };
        frame.crop_into(whole, false, &mut small);
        let input = planar(&small, &self.table);
        let outputs = self.session.run(ort::inputs![
            "pixel_values" => TensorRef::from_array_view(([1usize, 3, SMALL.1, SMALL.0], input.as_slice()))?
        ])?;
        let (_, matte) = outputs["alphas"].try_extract_tensor::<f32>()?;
        if self.previous.len() != matte.len() {
            self.previous = matte.to_vec();
        }
        // 變化小（雜訊）就多留上一格，變化大（揮手）就跟上
        for (old, new) in self.previous.iter_mut().zip(matte) {
            let change = (new - *old).abs();
            *old += (new - *old) * (0.35 + change * 2.0).min(1.0);
        }
        guided_upsample(&small, &self.previous, frame, alpha);
        Ok(())
    }
}

fn luma(p: &[u8; 4]) -> f32 {
    (p[2] as f32 * 0.299 + p[1] as f32 * 0.587 + p[0] as f32 * 0.114) / 255.0
}

/// 引導濾波放大：小遮罩的邊界會貼到原圖真正的輪廓上。
fn guided_upsample(small: &Image, matte: &[f32], frame: &Image, alpha: &mut Vec<u8>) {
    const RADIUS: usize = 3;
    const EPSILON: f32 = 3e-3;
    let (sw, sh) = (small.width, small.height);
    let guide: Vec<f32> = small.data.iter().map(luma).collect();
    let mean = |values: Vec<f32>| box_mean(&values, sw, sh, RADIUS);
    let mean_guide = mean(guide.clone());
    // 模型給的邊緣霧霧的，先收緊再對齊
    let matte: Vec<f32> = matte.iter().map(|m| { let t = ((m - 0.25) / 0.5).clamp(0.0, 1.0); t * t * (3.0 - 2.0 * t) }).collect();
    let mean_matte = mean(matte.clone());
    let mean_square = mean(guide.iter().map(|g| g * g).collect());
    let mean_cross = mean(guide.iter().zip(&matte).map(|(g, m)| g * m).collect());
    let slope: Vec<f32> = (0..sw * sh)
        .map(|i| (mean_cross[i] - mean_guide[i] * mean_matte[i]) / (mean_square[i] - mean_guide[i] * mean_guide[i] + EPSILON))
        .collect();
    let offset = mean((0..sw * sh).map(|i| mean_matte[i] - slope[i] * mean_guide[i]).collect());
    let slope = mean(slope);
    // 離人很遠／很裡面的地方不准動，背景的花紋才不會浮出來
    let wide = box_mean(&matte, sw, sh, 2);

    alpha.clear();
    alpha.reserve(frame.data.len());
    let columns: Vec<(usize, f32)> = (0..frame.width).map(|x| cell(x, frame.width, sw)).collect();
    for (y, line) in frame.data.chunks_exact(frame.width).enumerate() {
        let (top, ty) = cell(y, frame.height, sh);
        let row = |values: &[f32]| -> Vec<f32> {
            (0..sw).map(|x| values[top * sw + x] + (values[(top + 1) * sw + x] - values[top * sw + x]) * ty).collect()
        };
        let (slopes, offsets, trust) = (row(&slope), row(&offset), row(&wide));
        alpha.extend(line.iter().zip(&columns).map(|(p, &(left, tx))| {
            let s = slopes[left] + (slopes[left + 1] - slopes[left]) * tx;
            let o = offsets[left] + (offsets[left + 1] - offsets[left]) * tx;
            let near = trust[left] + (trust[left + 1] - trust[left]) * tx;
            // 上下限跟著附近的遮罩走；兩端殘留的薄霧順便收掉
            let edge = (s * luma(p) + o).clamp(near * 2.0 - 1.0, near * 2.0);
            (((edge - 0.1) / 0.8).clamp(0.0, 1.0) * 255.0) as u8
        }));
    }
}

fn cell(index: usize, count: usize, limit: usize) -> (usize, f32) {
    let at = ((index as f32 + 0.5) * limit as f32 / count as f32 - 0.5).clamp(0.0, limit as f32 - 1.001);
    (at as usize, at.fract())
}

fn box_mean(values: &[f32], width: usize, height: usize, radius: usize) -> Vec<f32> {
    let pass = |input: &[f32], len: usize, lines: usize, at: &dyn Fn(usize, usize) -> usize| {
        let mut out = vec![0.0; input.len()];
        for line in 0..lines {
            let get = |i: isize| input[at(line, i.clamp(0, len as isize - 1) as usize)];
            let mut sum: f32 = (-(radius as isize)..=radius as isize).map(get).sum();
            for i in 0..len {
                out[at(line, i)] = sum / (radius * 2 + 1) as f32;
                sum += get(i as isize + radius as isize + 1) - get(i as isize - radius as isize);
            }
        }
        out
    };
    let rows = pass(values, width, height, &|line, i| line * width + i);
    pass(&rows, height, width, &|line, i| i * width + line)
}

/// 遮罩放大到輸出尺寸（1080p 時遮罩只在 720p 算）。
pub fn scale_alpha(alpha: &[u8], from: (usize, usize), to: (usize, usize)) -> Vec<u8> {
    let columns: Vec<(usize, f32)> = (0..to.0).map(|x| cell(x, to.0, from.0)).collect();
    let mut out = Vec::with_capacity(to.0 * to.1);
    for y in 0..to.1 {
        let (top, ty) = cell(y, to.1, from.1);
        let (upper, lower) = alpha[top * from.0..(top + 2) * from.0].split_at(from.0);
        let row: Vec<f32> = upper.iter().zip(lower).map(|(&a, &b)| a as f32 + (b as f32 - a as f32) * ty).collect();
        out.extend(columns.iter().map(|&(left, tx)| (row[left] + (row[left + 1] - row[left]) * tx + 0.5) as u8));
    }
    out
}
