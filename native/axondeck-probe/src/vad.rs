//! `axondeck-probe vad`：語音輸入的「有沒有人在說話」（Silero VAD v6，16 kHz）。
//!
//! 跟 `src/main/dictation/vad.js` 同一份權重、同一套算法（STFT → 4 層 conv → LSTM → 1 個機率，
//! 每 512 個樣本一格），JS 版留著當退路。原生版快約一個數量級，而且不佔主程序。
//!
//! stdin：u32 LE 權重長度＋safetensors 權重（JS 從 asar 裡讀出來送過來，這裡不碰路徑）＋f32 LE 樣本。
//! stdout：每格一個 f32 LE 機率。任何錯誤都 exit 1、stdout 不寫，呼叫端改跑 JS 版。

use std::io::{Read, Write};

const FRAME: usize = 512;
const CONTEXT: usize = 64;
const PAD: usize = 64;
const FFT: usize = 256;
const HOP: usize = 128;
const BINS: usize = 129;
const HIDDEN: usize = 128;

/// kernel 3 的 conv1d，權重已轉成 [out][k][in]，推論時連續讀
struct Conv {
    out_ch: usize,
    in_ch: usize,
    w: Vec<f32>,
    b: Vec<f32>,
}

struct Model {
    stft: Vec<f32>,
    convs: [Conv; 4],
    wi: Vec<f32>,
    wh: Vec<f32>,
    lstm_bias: Vec<f32>,
    last: Vec<f32>,
    last_bias: f32,
}

type Tensors = std::collections::HashMap<String, (Vec<usize>, Vec<f32>)>;

/// safetensors：8 bytes 表頭長度＋JSON 表頭＋原始資料（這份全部是 F32）
fn parse_safetensors(buf: &[u8]) -> Result<Tensors, String> {
    let header_len = buf.get(..8).map(|b| u64::from_le_bytes(b.try_into().unwrap()) as usize).ok_or("權重太短")?;
    let body = 8usize.checked_add(header_len).filter(|&n| n <= buf.len()).ok_or("權重表頭長度不對")?;
    let header: serde_json::Map<String, serde_json::Value> =
        serde_json::from_slice(&buf[8..body]).map_err(|e| format!("權重表頭：{e}"))?;
    let mut out = Tensors::new();
    for (name, meta) in header {
        if name == "__metadata__" {
            continue;
        }
        if meta["dtype"] != "F32" {
            return Err(format!("權重格式不符：{name}"));
        }
        let nums = |key: &str| -> Option<Vec<usize>> {
            meta[key].as_array()?.iter().map(|v| v.as_u64().map(|n| n as usize)).collect()
        };
        let shape = nums("shape").ok_or_else(|| format!("{name} 沒有 shape"))?;
        let offsets = nums("data_offsets").filter(|o| o.len() == 2).ok_or_else(|| format!("{name} 沒有 data_offsets"))?;
        let (from, to) = (body + offsets[0], body + offsets[1]);
        let bytes = buf.get(from..to).ok_or_else(|| format!("{name} 超出檔案範圍"))?;
        if bytes.len() != shape.iter().product::<usize>() * 4 {
            return Err(format!("{name} 大小與 shape 不符"));
        }
        let data = bytes.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect();
        out.insert(name, (shape, data));
    }
    Ok(out)
}

fn take(t: &mut Tensors, name: &str, len: usize) -> Result<Vec<f32>, String> {
    let (_, data) = t.remove(name).ok_or_else(|| format!("缺 {name}"))?;
    if data.len() != len {
        return Err(format!("{name} 長度 {} 不是 {len}", data.len()));
    }
    Ok(data)
}

fn conv(t: &mut Tensors, name: &str, in_ch: usize) -> Result<Conv, String> {
    let (shape, raw) = t.remove(&format!("{name}.weight")).ok_or_else(|| format!("缺 {name}.weight"))?;
    if shape.len() != 3 || shape[1] != in_ch || shape[2] != 3 {
        return Err(format!("{name} shape 不符：{shape:?}"));
    }
    let out_ch = shape[0];
    let mut w = vec![0f32; raw.len()];
    for o in 0..out_ch {
        for i in 0..in_ch {
            for k in 0..3 {
                w[(o * 3 + k) * in_ch + i] = raw[(o * in_ch + i) * 3 + k];
            }
        }
    }
    let b = take(t, &format!("{name}.bias"), out_ch)?;
    Ok(Conv { out_ch, in_ch, w, b })
}

impl Model {
    fn load(buf: &[u8]) -> Result<Model, String> {
        let mut t = parse_safetensors(buf)?;
        let stft = take(&mut t, "stft_conv.weight", 2 * BINS * FFT)?;
        let c1 = conv(&mut t, "conv1", BINS)?;
        let c2 = conv(&mut t, "conv2", c1.out_ch)?;
        let c3 = conv(&mut t, "conv3", c2.out_ch)?;
        let c4 = conv(&mut t, "conv4", c3.out_ch)?;
        if c4.out_ch != HIDDEN {
            return Err(format!("conv4 輸出 {} 不是 {HIDDEN}", c4.out_ch));
        }
        let gates = HIDDEN * 4;
        let wi = take(&mut t, "lstm_cell.weight_ih", gates * HIDDEN)?;
        let wh = take(&mut t, "lstm_cell.weight_hh", gates * HIDDEN)?;
        let bi = take(&mut t, "lstm_cell.bias_ih", gates)?;
        let bh = take(&mut t, "lstm_cell.bias_hh", gates)?;
        let lstm_bias = bi.iter().zip(&bh).map(|(a, b)| a + b).collect();
        let last = take(&mut t, "final_conv.weight", HIDDEN)?;
        let last_bias = take(&mut t, "final_conv.bias", 1)?[0];
        Ok(Model { stft, convs: [c1, c2, c3, c4], wi, wh, lstm_bias, last, last_bias })
    }
}

/// 內積。整個 crate 用 opt-level "s"（省體積）不會自動向量化，這裡明寫 SIMD：
/// x86_64 的 SSE、aarch64 的 NEON 都是該架構必備，不用偵測 CPU。
fn dot(a: &[f32], b: &[f32]) -> f32 {
    let n = a.len().min(b.len());
    let tail = n / 8 * 8;
    let rest: f32 = a[tail..n].iter().zip(&b[tail..n]).map(|(x, y)| x * y).sum();
    // SAFETY：只讀 [0, tail)，tail ≤ 兩邊長度；loadu／vld1q 不要求對齊
    #[cfg(target_arch = "x86_64")]
    unsafe {
        use std::arch::x86_64::*;
        let (mut s0, mut s1) = (_mm_setzero_ps(), _mm_setzero_ps());
        for i in (0..tail).step_by(8) {
            s0 = _mm_add_ps(s0, _mm_mul_ps(_mm_loadu_ps(a.as_ptr().add(i)), _mm_loadu_ps(b.as_ptr().add(i))));
            s1 = _mm_add_ps(s1, _mm_mul_ps(_mm_loadu_ps(a.as_ptr().add(i + 4)), _mm_loadu_ps(b.as_ptr().add(i + 4))));
        }
        let mut lanes = [0f32; 4];
        _mm_storeu_ps(lanes.as_mut_ptr(), _mm_add_ps(s0, s1));
        lanes.iter().sum::<f32>() + rest
    }
    #[cfg(target_arch = "aarch64")]
    unsafe {
        use std::arch::aarch64::*;
        let (mut s0, mut s1) = (vdupq_n_f32(0.0), vdupq_n_f32(0.0));
        for i in (0..tail).step_by(8) {
            s0 = vfmaq_f32(s0, vld1q_f32(a.as_ptr().add(i)), vld1q_f32(b.as_ptr().add(i)));
            s1 = vfmaq_f32(s1, vld1q_f32(a.as_ptr().add(i + 4)), vld1q_f32(b.as_ptr().add(i + 4)));
        }
        vaddvq_f32(vaddq_f32(s0, s1)) + rest
    }
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    {
        a[..tail].iter().zip(&b[..tail]).map(|(x, y)| x * y).sum::<f32>() + rest
    }
}

/// 左右各補 1 格的 conv1d＋ReLU；資料排成 [time][channel] 攤平
fn conv_relu(x: &[f32], c: &Conv, stride: usize) -> Vec<f32> {
    let len = x.len() / c.in_ch;
    let out_len = (len - 1) / stride + 1;
    let mut out = vec![0f32; c.out_ch * out_len];
    for t in 0..out_len {
        for o in 0..c.out_ch {
            let mut sum = c.b[o];
            for k in 0..3 {
                let Some(at) = (t * stride + k).checked_sub(1).filter(|&at| at < len) else { continue };
                sum += dot(&c.w[(o * 3 + k) * c.in_ch..][..c.in_ch], &x[at * c.in_ch..][..c.in_ch]);
            }
            out[t * c.out_ch + o] = sum.max(0.0);
        }
    }
    out
}

/// STFT 的振幅：補在尾巴的是鏡射
fn magnitudes(m: &Model, frame: &[f32; CONTEXT + FRAME]) -> Vec<f32> {
    let total = CONTEXT + FRAME;
    let mut x = [0f32; CONTEXT + FRAME + PAD];
    x[..total].copy_from_slice(frame);
    for i in 0..PAD {
        x[total + i] = frame[total - 2 - i];
    }
    let steps = (x.len() - FFT) / HOP + 1;
    let mut out = vec![0f32; BINS * steps];
    for t in 0..steps {
        let seg = &x[t * HOP..][..FFT];
        for b in 0..BINS {
            let re = dot(&m.stft[b * FFT..][..FFT], seg);
            let im = dot(&m.stft[(b + BINS) * FFT..][..FFT], seg);
            out[t * BINS + b] = (re * re + im * im).sqrt();
        }
    }
    out
}

fn sigmoid(v: f32) -> f32 {
    1.0 / (1.0 + (-v).exp())
}

/// 一格 LSTM（閘門順序跟 PyTorch 一樣：input、forget、cell、output）
fn lstm_step(m: &Model, x: &[f32], h: &mut [f32; HIDDEN], c: &mut [f32; HIDDEN]) {
    let mut gates = [0f32; HIDDEN * 4];
    for (g, gate) in gates.iter_mut().enumerate() {
        *gate = m.lstm_bias[g] + dot(&m.wi[g * HIDDEN..][..HIDDEN], x) + dot(&m.wh[g * HIDDEN..][..HIDDEN], h);
    }
    for i in 0..HIDDEN {
        c[i] = sigmoid(gates[HIDDEN + i]) * c[i] + sigmoid(gates[i]) * gates[HIDDEN * 2 + i].tanh();
        h[i] = sigmoid(gates[HIDDEN * 3 + i]) * c[i].tanh();
    }
}

/// 每 32 ms 一個「有人在說話」的機率（0～1）。尾巴不足一格的補零。
fn speech_probabilities(m: &Model, samples: &[f32]) -> Vec<f32> {
    let mut probs = Vec::with_capacity(samples.len().div_ceil(FRAME));
    let mut frame = [0f32; CONTEXT + FRAME];
    let (mut h, mut c) = ([0f32; HIDDEN], [0f32; HIDDEN]);
    for chunk in samples.chunks(FRAME) {
        frame.copy_within(FRAME.., 0);
        frame[CONTEXT..].fill(0.0);
        frame[CONTEXT..CONTEXT + chunk.len()].copy_from_slice(chunk);
        let [c1, c2, c3, c4] = &m.convs;
        let x = conv_relu(&conv_relu(&conv_relu(&conv_relu(&magnitudes(m, &frame), c1, 1), c2, 2), c3, 2), c4, 1);
        lstm_step(m, &x[..HIDDEN], &mut h, &mut c);
        let sum = m.last_bias + h.iter().zip(&m.last).filter(|(v, _)| **v > 0.0).map(|(v, w)| v * w).sum::<f32>();
        probs.push(sigmoid(sum));
    }
    probs
}

fn infer(input: &[u8]) -> Result<Vec<f32>, String> {
    let weights_len = input.get(..4).map(|b| u32::from_le_bytes(b.try_into().unwrap()) as usize).ok_or("輸入太短")?;
    let weights = input.get(4..4 + weights_len).ok_or("權重長度超出輸入")?;
    let pcm = &input[4 + weights_len..];
    if pcm.len() % 4 != 0 {
        return Err("樣本長度不是 4 的倍數".into());
    }
    let model = Model::load(weights)?;
    let samples: Vec<f32> = pcm.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect();
    Ok(speech_probabilities(&model, &samples))
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const WEIGHTS: &[u8] = include_bytes!("../../../src/main/dictation/silero-vad/silero_vad_16k.safetensors");

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(6))]
        /// 每一格都有一個 0～1 的答案；安靜的時候不會說成有人講話
        #[test]
        fn silence_is_never_speech(len in 1usize..12_000, noise in prop::collection::vec(-1.0f32..1.0, 1..3_000)) {
            let model = Model::load(WEIGHTS).expect("權重載得起來");
            let quiet = speech_probabilities(&model, &vec![0f32; len]);
            prop_assert_eq!(quiet.len(), len.div_ceil(FRAME));
            prop_assert!(quiet.iter().all(|p| *p < 0.3), "{:?}", quiet);
            prop_assert!(speech_probabilities(&model, &noise).iter().all(|p| (0.0..=1.0).contains(p)));
        }
    }

    proptest! {
        /// 加速版的乘加跟一個一個算一樣
        #[test]
        fn fast_dot_matches_the_slow_one(pairs in prop::collection::vec((-10.0f32..10.0, -10.0f32..10.0), 0..100)) {
            let (a, b): (Vec<f32>, Vec<f32>) = pairs.into_iter().unzip();
            let slow: f64 = a.iter().zip(&b).map(|(x, y)| f64::from(*x) * f64::from(*y)).sum();
            prop_assert!((f64::from(dot(&a, &b)) - slow).abs() < 1e-2);
        }
    }
}

pub fn run() -> i32 {
    let mut input = Vec::new();
    if let Err(e) = std::io::stdin().lock().read_to_end(&mut input) {
        eprintln!("vad: 讀不到輸入：{e}");
        return 1;
    }
    match infer(&input) {
        Ok(probs) => {
            let bytes: Vec<u8> = probs.iter().flat_map(|p| p.to_le_bytes()).collect();
            let mut out = std::io::stdout().lock();
            if out.write_all(&bytes).and_then(|_| out.flush()).is_ok() { 0 } else { 1 }
        }
        Err(e) => {
            eprintln!("vad: {e}");
            1
        }
    }
}
