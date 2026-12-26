//! 本機喚醒詞偵測引擎：動態載入按需下載的 sherpa-onnx，
//! 16kHz 單聲道即時收音並執行 Zipformer KWS，零安裝包膨脹。
//! 收音三個平台各一份：Windows 走 WASAPI、Linux 走 PulseAudio／PipeWire、macOS 走 AudioQueue。
//! 支援 stdin 指令：`pause`（Live 通話中立刻釋放麥克風）、`resume`、`quit`，
//! 並支援 `--wav <file.wav>` 離線驗證模式。

#[cfg_attr(windows, path = "kws/wasapi.rs")]
#[cfg_attr(target_os = "linux", path = "kws/pulse.rs")]
#[cfg_attr(target_os = "macos", path = "kws/audio_queue.rs")]
mod backend;

use std::ffi::{CStr, CString, c_char, c_float, c_int, c_void};
use std::fs;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use libloading::Library;
use serde_json::json;

use crate::engine_io::{commands, emit, emit_error};
use backend::{Com, Mic};

const SAMPLE_RATE: u32 = 16_000;
/// Linux／macOS 一次交出 10 毫秒，跟 WASAPI 一包一樣長：自動增益的反應速度是照這個長度調的
#[cfg(unix)]
const PACKET: usize = SAMPLE_RATE as usize / 100;
#[cfg(windows)]
const LIBRARY: &str = "sherpa-onnx-c-api.dll";
#[cfg(target_os = "linux")]
const LIBRARY: &str = "libsherpa-onnx-c-api.so";
#[cfg(target_os = "macos")]
const LIBRARY: &str = "libsherpa-onnx-c-api.dylib";
const COOLDOWN: Duration = Duration::from_millis(1800);
const LEVEL_EVERY: Duration = Duration::from_millis(180);
const IDLE_RESET: Duration = Duration::from_millis(2500);

/// 80Hz 高通濾波＋記憶基線的自適應增益：
/// - 記住使用者平常說話需要的增益基線（speech_gain，預設 4.0），安靜時不掉回 1.0
/// - 這樣安靜很久後第一聲開口講「Hey」第 1 毫秒就有足夠音量，不會被吃掉開頭
struct AudioPrep {
    prev_x: f32,
    prev_y: f32,
    noise_floor: f32,
    speech_gain: f32,
    gain: f32,
}

impl AudioPrep {
    fn new() -> Self {
        Self { prev_x: 0.0, prev_y: 0.0, noise_floor: 0.005, speech_gain: 4.0, gain: 4.0 }
    }

    fn reset(&mut self) {
        self.prev_x = 0.0;
        self.prev_y = 0.0;
        self.noise_floor = 0.005;
        self.gain = self.speech_gain;
    }

    /// 就地處理並回傳 (原始高通後 RMS, 是否偵測到人聲活動)
    fn process(&mut self, samples: &mut [f32]) -> (f32, bool) {
        if samples.is_empty() {
            return (0.0, false);
        }
        let mut sum_sq = 0.0f32;
        for s in samples.iter_mut() {
            let x = *s;
            let y = 0.969 * (self.prev_y + x - self.prev_x);
            self.prev_x = x;
            self.prev_y = y;
            *s = y;
            sum_sq += y * y;
        }
        let rms = (sum_sq / samples.len() as f32).sqrt();
        let active = rms > (self.noise_floor * 2.0).max(0.009);
        if active {
            let wanted = (0.18 / rms.max(0.005)).clamp(1.2, 8.0);
            self.speech_gain += (wanted - self.speech_gain) * 0.08;
            let alpha = if wanted < self.gain { 0.35 } else { 0.20 };
            self.gain += (wanted - self.gain) * alpha;
        } else {
            self.noise_floor = (self.noise_floor * 0.97 + rms * 0.03).clamp(0.002, 0.025);
            // 安靜時緩慢回到記憶好的說話基線（不掉回 1.0），同時確保底噪放大後不超過 0.03
            let ceiling = (0.03 / self.noise_floor.max(0.002)).clamp(1.2, 6.0);
            let idle_target = self.speech_gain.min(ceiling);
            self.gain += (idle_target - self.gain) * 0.04;
        }
        let g = self.gain;
        for s in samples.iter_mut() {
            *s = (*s * g).tanh();
        }
        (rms, active)
    }
}

#[repr(C)]
struct FeatureConfig {
    sample_rate: i32,
    feature_dim: i32,
}

#[repr(C)]
struct TransducerConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    joiner: *const c_char,
}

#[repr(C)]
struct ParaformerConfig {
    encoder: *const c_char,
    decoder: *const c_char,
}

#[repr(C)]
struct Zipformer2CtcConfig {
    model: *const c_char,
}

#[repr(C)]
struct NemoCtcConfig {
    model: *const c_char,
}

#[repr(C)]
struct ToneCtcConfig {
    model: *const c_char,
}

#[repr(C)]
struct OnlineModelConfig {
    transducer: TransducerConfig,
    paraformer: ParaformerConfig,
    zipformer2_ctc: Zipformer2CtcConfig,
    tokens: *const c_char,
    num_threads: i32,
    provider: *const c_char,
    debug: i32,
    model_type: *const c_char,
    modeling_unit: *const c_char,
    bpe_vocab: *const c_char,
    tokens_buf: *const c_char,
    tokens_buf_size: i32,
    nemo_ctc: NemoCtcConfig,
    t_one_ctc: ToneCtcConfig,
}

#[repr(C)]
struct KwsConfig {
    feat_config: FeatureConfig,
    model_config: OnlineModelConfig,
    max_active_paths: i32,
    num_trailing_blanks: i32,
    keywords_score: c_float,
    keywords_threshold: c_float,
    keywords_file: *const c_char,
    keywords_buf: *const c_char,
    keywords_buf_size: i32,
}

#[repr(C)]
struct KeywordResult {
    keyword: *const c_char,
    tokens: *const c_char,
    tokens_arr: *const *const c_char,
    count: i32,
    timestamps: *mut c_float,
    start_time: c_float,
    json: *const c_char,
}

type CreateKwsFn = unsafe extern "C" fn(*const KwsConfig) -> *const c_void;
type DestroyKwsFn = unsafe extern "C" fn(*const c_void);
type CreateStreamFn = unsafe extern "C" fn(*const c_void) -> *const c_void;
type DestroyStreamFn = unsafe extern "C" fn(*const c_void);
type AcceptWaveFn = unsafe extern "C" fn(*const c_void, c_int, *const c_float, c_int);
type IsReadyFn = unsafe extern "C" fn(*const c_void, *const c_void) -> c_int;
type DecodeFn = unsafe extern "C" fn(*const c_void, *const c_void);
type ResetFn = unsafe extern "C" fn(*const c_void, *const c_void);
type GetResultFn = unsafe extern "C" fn(*const c_void, *const c_void) -> *const KeywordResult;
type DestroyResultFn = unsafe extern "C" fn(*const KeywordResult);

struct SherpaApi {
    create_kws: CreateKwsFn,
    destroy_kws: DestroyKwsFn,
    create_stream: CreateStreamFn,
    destroy_stream: DestroyStreamFn,
    accept_wave: AcceptWaveFn,
    is_ready: IsReadyFn,
    decode: DecodeFn,
    reset: ResetFn,
    get_result: GetResultFn,
    destroy_result: DestroyResultFn,
    /// 上面的函式都住在這裡面，最後才放掉
    _library: Library,
}

unsafe fn load_sym<T: Copy>(library: &Library, name: &[u8]) -> Result<T> {
    let symbol = unsafe { library.get::<T>(name) };
    Ok(*symbol.with_context(|| format!("missing symbol {}", String::from_utf8_lossy(name)))?)
}

impl SherpaApi {
    fn load(lib_dir: &Path) -> Result<Self> {
        let file = lib_dir.join(LIBRARY);
        if !file.is_file() {
            bail!("missing {}", file.display());
        }
        unsafe {
            // 旁邊的 onnxruntime：Windows 要先講去哪裡找，Linux／macOS 的檔案自己寫了「找同資料夾」
            #[cfg(windows)]
            let _ = windows::Win32::System::LibraryLoader::SetDllDirectoryW(&windows::core::HSTRING::from(lib_dir.as_os_str()));
            let module = Library::new(&file).with_context(|| format!("loading {LIBRARY}"))?;
            Ok(Self {
                create_kws: load_sym(&module, b"SherpaOnnxCreateKeywordSpotter\0")?,
                destroy_kws: load_sym(&module, b"SherpaOnnxDestroyKeywordSpotter\0")?,
                create_stream: load_sym(&module, b"SherpaOnnxCreateKeywordStream\0")?,
                destroy_stream: load_sym(&module, b"SherpaOnnxDestroyOnlineStream\0")?,
                accept_wave: load_sym(&module, b"SherpaOnnxOnlineStreamAcceptWaveform\0")?,
                is_ready: load_sym(&module, b"SherpaOnnxIsKeywordStreamReady\0")?,
                decode: load_sym(&module, b"SherpaOnnxDecodeKeywordStream\0")?,
                reset: load_sym(&module, b"SherpaOnnxResetKeywordStream\0")?,
                get_result: load_sym(&module, b"SherpaOnnxGetKeywordResult\0")?,
                destroy_result: load_sym(&module, b"SherpaOnnxDestroyKeywordResult\0")?,
                _library: module,
            })
        }
    }
}

struct Spotter {
    api: Arc<SherpaApi>,
    kws: *const c_void,
    stream: *const c_void,
    _keep: Vec<CString>,
}

// Spotter 只在單一工作執行緒內持有並使用
unsafe impl Send for Spotter {}

impl Drop for Spotter {
    fn drop(&mut self) {
        unsafe {
            (self.api.destroy_stream)(self.stream);
            (self.api.destroy_kws)(self.kws);
        }
    }
}

fn find_file(dir: &Path, prefix: &str, prefer_substr: &str, suffix: &str, exclude_substr: &str) -> Result<PathBuf> {
    let mut matches: Vec<PathBuf> = fs::read_dir(dir)
        .with_context(|| format!("read_dir {}", dir.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                n.starts_with(prefix) && n.ends_with(suffix) && (exclude_substr.is_empty() || !n.contains(exclude_substr))
            })
        })
        .collect();
    matches.sort();
    if let Some(best) = matches.iter().find(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.contains(prefer_substr))) {
        return Ok(best.clone());
    }
    matches.into_iter().next().with_context(|| format!("missing {prefix}*{suffix} in {}", dir.display()))
}

fn cstr(path: &Path) -> Result<CString> {
    CString::new(path.to_string_lossy().as_bytes()).context("path contains NUL")
}

impl Spotter {
    fn new(api: Arc<SherpaApi>, model_dir: &Path, keywords_file: &Path, score: f32, threshold: f32) -> Result<Self> {
        // 優先載入完整精度 chunk-8 模型（320ms 低延遲、反應比 chunk-16 快一倍且命中率相同）
        let encoder = find_file(model_dir, "encoder", "chunk-8", ".onnx", ".int8.")
            .or_else(|_| find_file(model_dir, "encoder", "chunk-16", ".onnx", ".int8."))
            .or_else(|_| find_file(model_dir, "encoder", "chunk-8", ".onnx", ""))?;
        let prefer = if encoder.to_string_lossy().contains("chunk-8") { "chunk-8" } else { "chunk-16" };
        let decoder = find_file(model_dir, "decoder", prefer, ".onnx", "")?;
        let joiner = find_file(model_dir, "joiner", prefer, ".onnx", ".int8.")
            .or_else(|_| find_file(model_dir, "joiner", prefer, ".onnx", ""))?;
        let tokens = model_dir.join("tokens.txt");
        if !tokens.is_file() {
            bail!("missing tokens.txt in {}", model_dir.display());
        }
        if !keywords_file.is_file() {
            bail!("missing keywords file {}", keywords_file.display());
        }

        let c_enc = cstr(&encoder)?;
        let c_dec = cstr(&decoder)?;
        let c_join = cstr(&joiner)?;
        let c_tok = cstr(&tokens)?;
        let c_kw = cstr(keywords_file)?;
        let c_prov = CString::new("cpu")?;
        let c_empty = CString::new("")?;

        let cfg = KwsConfig {
            feat_config: FeatureConfig { sample_rate: SAMPLE_RATE as i32, feature_dim: 80 },
            model_config: OnlineModelConfig {
                transducer: TransducerConfig { encoder: c_enc.as_ptr(), decoder: c_dec.as_ptr(), joiner: c_join.as_ptr() },
                paraformer: ParaformerConfig { encoder: ptr::null(), decoder: ptr::null() },
                zipformer2_ctc: Zipformer2CtcConfig { model: ptr::null() },
                tokens: c_tok.as_ptr(),
                num_threads: 2,
                provider: c_prov.as_ptr(),
                debug: 0,
                model_type: c_empty.as_ptr(),
                modeling_unit: ptr::null(),
                bpe_vocab: ptr::null(),
                tokens_buf: ptr::null(),
                tokens_buf_size: 0,
                nemo_ctc: NemoCtcConfig { model: ptr::null() },
                t_one_ctc: ToneCtcConfig { model: ptr::null() },
            },
            max_active_paths: 4,
            num_trailing_blanks: 1,
            keywords_score: score,
            keywords_threshold: threshold,
            keywords_file: c_kw.as_ptr(),
            keywords_buf: ptr::null(),
            keywords_buf_size: 0,
        };

        let kws = unsafe { (api.create_kws)(&cfg) };
        if kws.is_null() {
            bail!("SherpaOnnxCreateKeywordSpotter returned null");
        }
        let stream = unsafe { (api.create_stream)(kws) };
        if stream.is_null() {
            unsafe { (api.destroy_kws)(kws) };
            bail!("SherpaOnnxCreateKeywordStream returned null");
        }

        Ok(Self { api, kws, stream, _keep: vec![c_enc, c_dec, c_join, c_tok, c_kw, c_prov, c_empty] })
    }

    fn feed(&self, sample_rate: i32, samples: &[f32]) -> Option<String> {
        if samples.is_empty() {
            return None;
        }
        unsafe {
            (self.api.accept_wave)(self.stream, sample_rate, samples.as_ptr(), samples.len() as i32);
            let mut hit: Option<String> = None;
            while (self.api.is_ready)(self.kws, self.stream) != 0 {
                (self.api.decode)(self.kws, self.stream);
                let res = (self.api.get_result)(self.kws, self.stream);
                if !res.is_null() {
                    let kw = if (*res).keyword.is_null() {
                        String::new()
                    } else {
                        CStr::from_ptr((*res).keyword).to_string_lossy().trim().to_owned()
                    };
                    (self.api.destroy_result)(res);
                    if !kw.is_empty() {
                        (self.api.reset)(self.kws, self.stream);
                        hit = Some(kw);
                    }
                }
            }
            hit
        }
    }

    fn reset(&self) {
        unsafe { (self.api.reset)(self.kws, self.stream) };
    }
}

fn read_wav_16bit(path: &Path) -> Result<(i32, Vec<f32>)> {
    let bytes = fs::read(path).with_context(|| format!("read {}", path.display()))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        bail!("unsupported wav header");
    }
    let mut pos = 12usize;
    let mut sample_rate = 16_000i32;
    let mut channels = 1u16;
    let mut bits = 16u16;
    let mut data_slice: Option<&[u8]> = None;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        let body_start = pos + 8;
        let body_end = (body_start + size).min(bytes.len());
        if id == b"fmt " && body_end - body_start >= 16 {
            channels = u16::from_le_bytes(bytes[body_start + 2..body_start + 4].try_into().unwrap());
            sample_rate = u32::from_le_bytes(bytes[body_start + 4..body_start + 8].try_into().unwrap()) as i32;
            bits = u16::from_le_bytes(bytes[body_start + 14..body_start + 16].try_into().unwrap());
        } else if id == b"data" {
            data_slice = Some(&bytes[body_start..body_end]);
        }
        pos = body_start + size + (size & 1);
    }
    let raw = data_slice.ok_or_else(|| anyhow!("missing wav data chunk"))?;
    if bits != 16 || channels == 0 {
        bail!("expected 16-bit PCM wav, got {bits}-bit {channels}ch");
    }
    let step = channels as usize * 2;
    let mut out = Vec::with_capacity(raw.len() / step);
    for frame in raw.chunks_exact(step) {
        let mut sum = 0.0f32;
        for ch in 0..channels as usize {
            let s = i16::from_le_bytes([frame[ch * 2], frame[ch * 2 + 1]]);
            sum += s as f32 / 32768.0;
        }
        out.push(sum / channels as f32);
    }
    Ok((sample_rate, out))
}

fn opt_str(flag: &str) -> Option<String> {
    let mut args = std::env::args();
    args.find(|a| a == flag).and_then(|_| args.next())
}

pub fn run(lib_dir: &Path, model_dir: &Path, keywords_file: &Path) -> Result<()> {
    let score = opt_str("--score").and_then(|v| v.parse::<f32>().ok()).unwrap_or(2.0);
    let threshold = opt_str("--threshold").and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.20);
    let wanted_device = opt_str("--device").unwrap_or_default();
    let api = Arc::new(SherpaApi::load(lib_dir)?);
    let spotter = Spotter::new(Arc::clone(&api), model_dir, keywords_file, score, threshold)?;

    // 離線 WAV 驗證模式
    if let Some(wav_path) = opt_str("--wav") {
        let (rate, mut samples) = read_wav_16bit(Path::new(&wav_path))?;
        samples.resize(samples.len() + (rate as usize * 6 / 10), 0.0);
        let chunk = (rate as usize / 10).max(160);
        let mut prep = AudioPrep::new();
        for slice in samples.chunks_mut(chunk) {
            prep.process(slice);
            if let Some(kw) = spotter.feed(rate, slice) {
                emit(json!({ "type": "wake", "keyword": kw }));
            }
        }
        emit(json!({ "type": "done" }));
        return Ok(());
    }

    // 即時麥克風監聽模式
    let stop = Arc::new(AtomicBool::new(false));
    let paused = Arc::new(AtomicBool::new(false));
    let stop_w = Arc::clone(&stop);
    let paused_w = Arc::clone(&paused);

    let worker = std::thread::spawn(move || {
        let _com = match Com::start() {
            Ok(c) => c,
            Err(e) => {
                emit_error("KWS_COM", &e);
                return;
            }
        };
        let mut last_wake: Option<Instant> = None;
        let mut prep = AudioPrep::new();
        while !stop_w.load(Ordering::Relaxed) {
            if paused_w.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(80));
                continue;
            }
            let mut mic = match Mic::open(&wanted_device) {
                Ok(mic) => mic,
                Err(error) => {
                    emit_error("KWS_MIC", &error);
                    std::thread::sleep(Duration::from_secs(2));
                    continue;
                }
            };
            spotter.reset();
            prep.reset();
            let mut last_level = Instant::now();
            let mut last_speech = Instant::now();
            let mut needs_idle_reset = false;
            let mut peak_rms = 0.0f32;
            emit(json!({ "type": "listening", "device": mic.name }));

            while !stop_w.load(Ordering::Relaxed) && !paused_w.load(Ordering::Relaxed) {
                let heard = mic.read(&mut |buf| {
                    let (rms, active) = prep.process(buf);
                    if rms > peak_rms {
                        peak_rms = rms;
                    }
                    if active {
                        last_speech = Instant::now();
                        needs_idle_reset = true;
                    } else if needs_idle_reset && last_speech.elapsed() >= IDLE_RESET {
                        // 靜音滿 2.5 秒自動清空流式狀態，避免背景雜訊累積導致下次第一聲漏認
                        spotter.reset();
                        needs_idle_reset = false;
                    }
                    if let Some(kw) = spotter.feed(SAMPLE_RATE as i32, buf) {
                        if last_wake.is_none_or(|t| t.elapsed() >= COOLDOWN) {
                            last_wake = Some(Instant::now());
                            needs_idle_reset = false;
                            emit(json!({ "type": "wake", "keyword": kw }));
                        }
                    }
                });
                match heard {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(error) => {
                        emit_error("KWS_READ", &error);
                        // 工具開得起來卻馬上結束時，不要一直重開
                        #[cfg(unix)]
                        std::thread::sleep(Duration::from_secs(1));
                        break;
                    }
                }
                if last_level.elapsed() >= LEVEL_EVERY {
                    last_level = Instant::now();
                    emit(json!({ "type": "level", "rms": (peak_rms * 1000.0).round() / 1000.0 }));
                    peak_rms = 0.0;
                }
            }
            // 先放開麥克風再說「暫停了」：接著開的即時語音要用同一支
            drop(mic);
            if paused_w.load(Ordering::Relaxed) && !stop_w.load(Ordering::Relaxed) {
                emit(json!({ "type": "paused" }));
            }
        }
    });

    let inbox = commands();
    emit(json!({ "type": "ready" }));
    loop {
        match inbox.recv_timeout(Duration::from_millis(120)) {
            Ok(cmd) => match cmd["cmd"].as_str() {
                Some("pause") => paused.store(true, Ordering::Relaxed),
                Some("resume") => paused.store(false, Ordering::Relaxed),
                Some("quit") => break,
                _ => {}
            },
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    stop.store(true, Ordering::Relaxed);
    let _ = worker.join();
    Ok(())
}
