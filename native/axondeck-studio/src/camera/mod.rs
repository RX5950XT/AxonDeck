//! 鏡頭引擎：有程式在看虛擬鏡頭（或頁面開著預覽）才開實體鏡頭、載模型。

pub mod compose;
mod exposure;
pub mod face;
pub mod frame_follow;
pub mod hub;
pub mod image;
pub mod lens;
pub mod light;
pub mod matte;
mod pick;
mod usage;
pub mod source;
pub mod vcam;

use std::path::{Path, PathBuf};
use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
use std::time::{Duration, Instant};

use anyhow::{Result, ensure};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::engine_io::{commands, emit, emit_error};
use crate::runtime::Runtime;
use compose::{Backdrop, Composer};
use face::FaceFinder;
use frame_follow::Follower;
use image::Image;
use matte::Matter;
pub use usage::Use;
use vcam::VirtualCamera;

const IDLE_TICK: Duration = Duration::from_millis(150);
const LINGER: Duration = Duration::from_secs(2);
const RETRY_AFTER: Duration = Duration::from_secs(3);
const DETECT_EVERY: Duration = Duration::from_millis(200);
const PREVIEW_EVERY: Duration = Duration::from_millis(66);
const STATS_EVERY: Duration = Duration::from_secs(1);
const WARM_UP: Duration = Duration::from_millis(400);
const DEFAULT_SIZE: (usize, usize) = (1280, 720);
/// 自動模式：顯示卡忙到平均超過這個時間（畫面會掉格）就改用輕量模型
const SLOW_MS: f32 = 45.0;
const SLOW_FRAMES: u32 = 90;

#[derive(Deserialize, Clone, PartialEq, Default, Debug)]
#[serde(rename_all = "lowercase")]
enum Background {
    #[default]
    None,
    Blur,
    Image,
    Color,
}

#[derive(Deserialize, Clone, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
struct Config {
    enabled: bool,
    camera: String,
    background: Background,
    /// 模糊強度 0–100
    blur: f32,
    /// main 轉好的 BGRA 原始檔（1920×1080）
    image: PathBuf,
    color: [u8; 3],
    follow: bool,
    /// 取景遠近 0（遠）–100（近）
    framing: f32,
    mirror: bool,
    /// `auto`／`gpu`／`light`
    quality: String,
    gpu: i32,
}

const PICTURE: (usize, usize) = (1920, 1080);

/// 鏡頭開著時才存在的東西；丟掉就放掉鏡頭、顯存與模型。
struct Session {
    camera: hub::SharedCamera,
    matter: Option<Matter>,
    finder: Option<FaceFinder>,
    follower: Follower,
    composer: Composer,
    picture: Option<Image>,
    raw: Image,
    small: Image,
    frame: Image,
    alpha: Vec<u8>,
    detected_at: Instant,
    frame_at: Instant,
    stats: Stats,
}

struct Stats {
    since: Instant,
    frames: u32,
    work: Duration,
    infer_ms: f32,
    slow: u32,
}

struct Engine {
    runtime: Runtime,
    models: PathBuf,
    config: Config,
    vcam: VirtualCamera,
    session: Option<Session>,
    preview: bool,
    previewed_at: Instant,
    wanted_at: Option<Instant>,
    size: (usize, usize),
    failed_at: Option<Instant>,
    /// 自動模式判定顯示卡太忙或不能用，這次執行都用輕量
    fallback: bool,
    last_state: Value,
}

pub fn run(runtime_dir: &Path, models: &Path) -> Result<()> {
    let _media = source::MediaRuntime::start()?;
    let mut engine = Engine {
        runtime: Runtime::load(runtime_dir)?,
        models: models.to_owned(),
        config: Config::default(),
        vcam: VirtualCamera::default(),
        session: None,
        preview: false,
        previewed_at: Instant::now(),
        wanted_at: None,
        size: DEFAULT_SIZE,
        failed_at: None,
        fallback: false,
        last_state: Value::Null,
    };
    let inbox = commands();
    emit(json!({ "type": "ready" }));
    loop {
        let command = if engine.session.is_some() {
            match inbox.try_recv() {
                Ok(command) => Some(command),
                Err(TryRecvError::Empty) => None,
                Err(TryRecvError::Disconnected) => return Ok(()),
            }
        } else {
            match inbox.recv_timeout(IDLE_TICK) {
                Ok(command) => Some(command),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
        };
        if let Some(command) = command {
            engine.handle(&command);
            continue;
        }
        engine.sync();
        engine.step();
    }
}

impl Engine {
    fn handle(&mut self, command: &Value) {
        match command["cmd"].as_str() {
            Some("config") => match serde_json::from_value::<Config>(command["config"].clone()) {
                Ok(config) => self.configure(config),
                Err(error) => eprintln!("bad config: {error}"),
            },
            Some("preview") => self.preview = command["on"] == true,
            other => eprintln!("unknown command {other:?}"),
        }
    }

    fn configure(&mut self, config: Config) {
        let old = &self.config;
        // 換鏡頭、換模型、開關置中會影響要開多大的畫面：整組重開最單純
        let reopen = config.camera != old.camera || config.quality != old.quality || config.gpu != old.gpu || config.follow != old.follow;
        let new_picture = config.image != old.image;
        self.config = config;
        self.failed_at = None;
        if reopen {
            self.session = None;
            self.fallback = false;
        }
        let Some(mut session) = self.session.take() else { return };
        if new_picture {
            session.picture = None;
        }
        // 開關背景只換模型，鏡頭不重開；載不起來就整組收掉，不會送出沒去背的畫面
        if self.config.background == Background::None {
            session.matter = None;
        } else if session.matter.is_none() {
            match self.load_matter() {
                Ok(matter) => session.matter = Some(matter),
                Err(error) => return self.fail("CAMERA_OPEN", &error),
            }
        }
        self.session = Some(session);
    }

    /// 依現在有沒有程式在看，決定實體鏡頭要不要開。
    fn sync(&mut self) {
        let client = if self.config.enabled { self.vcam.client() } else { None };
        if client.is_some() || self.preview {
            self.wanted_at = Some(Instant::now());
            self.size = client.unwrap_or(DEFAULT_SIZE);
        }
        if self.wanted_at.is_none_or(|t| t.elapsed() > LINGER) {
            self.session = None;
        } else if self.session.is_none() && self.failed_at.is_none_or(|t| t.elapsed() >= RETRY_AFTER) {
            match self.open() {
                Ok(session) => self.session = Some(session),
                Err(error) => self.fail("CAMERA_OPEN", &error),
            }
        }
        let state = json!({
            "type": "state",
            "running": self.session.is_some(),
            "live": client.is_some(),
        });
        if state != self.last_state {
            emit(state.clone());
            self.last_state = state;
        }
    }

    fn fail(&mut self, code: &str, error: &anyhow::Error) {
        self.session = None;
        self.failed_at = Some(Instant::now());
        emit_error(code, error);
    }

    fn open(&mut self) -> Result<Session> {
        // 置中會裁切放大，多拿一點像素才不會糊
        let width = if self.config.follow || self.size.0 > DEFAULT_SIZE.0 { 1920 } else { 1280 };
        // 先載模型再開鏡頭：鏡頭燈亮起來的時候已經準備好去背
        let matter = if self.config.background == Background::None { None } else { Some(self.load_matter()?) };
        let finder = if self.config.follow { Some(FaceFinder::start(&self.runtime, &self.models.join("yunet.onnx"))?) } else { None };
        let now = Instant::now();
        Ok(Session {
            camera: hub::SharedCamera::open(&self.config.camera, width, Use::Vcam)?,
            matter,
            finder,
            follower: Follower::default(),
            composer: Composer::default(),
            picture: None,
            raw: Image::default(),
            small: Image::default(),
            frame: Image::default(),
            alpha: Vec::new(),
            detected_at: now,
            frame_at: now,
            stats: Stats { since: now, frames: 0, work: Duration::ZERO, infer_ms: 0.0, slow: 0 },
        })
    }

    fn load_matter(&mut self) -> Result<Matter> {
        let gpu = (self.config.quality != "light" && !self.fallback).then_some(self.config.gpu.max(0));
        match Matter::load(&self.runtime, &self.models, gpu) {
            Err(error) if gpu.is_some() => {
                eprintln!("[matte] GPU model unavailable: {error:#}");
                self.use_light("GPU_UNAVAILABLE");
                Matter::load(&self.runtime, &self.models, None)
            }
            result => result,
        }
    }

    fn use_light(&mut self, code: &str) {
        self.fallback = true;
        emit(json!({ "type": "notice", "code": code }));
    }

    fn step(&mut self) {
        let Some(mut session) = self.session.take() else { return };
        match session.advance(&self.config, self.size) {
            Ok(()) => {}
            // 去背失敗絕不能把沒去背的畫面送出去；這格直接不送，換輕量模型重來
            Err(error) if !self.fallback && matches!(session.matter, Some(Matter::Video(_))) => {
                eprintln!("[matte] {error:#}");
                self.use_light("GPU_UNAVAILABLE");
                return;
            }
            Err(error) => return self.fail("CAMERA_LOST", &error),
        }
        if self.config.enabled {
            self.vcam.send(&session.frame);
        }
        if self.preview && self.previewed_at.elapsed() >= PREVIEW_EVERY {
            self.previewed_at = Instant::now();
            send_preview(&session.frame);
        }
        let work = session.frame_at.elapsed();
        if work > WARM_UP {
            // 模型第一格要先編譯，不算進統計
            (session.stats.since, session.stats.frames, session.stats.work) = (Instant::now(), 0, Duration::ZERO);
        } else {
            session.stats.work += work;
            session.stats.frames += 1;
        }
        if session.stats.since.elapsed() >= STATS_EVERY {
            session.report();
        }
        // 已經是輕量就沒得再退，別一直重開鏡頭
        if self.config.quality == "auto" && !self.fallback && session.stats.slow >= SLOW_FRAMES {
            self.use_light("GPU_BUSY");
            return;
        }
        self.session = Some(session);
    }
}

impl Session {
    /// 讀一張、處理好放進 `self.frame`。
    fn advance(&mut self, config: &Config, size: (usize, usize)) -> Result<()> {
        self.camera.read(&mut self.raw)?;
        let elapsed = self.frame_at.elapsed().as_secs_f32();
        self.frame_at = Instant::now();
        self.frame.resize(size.0, size.1);
        let aspect = size.0 as f32 / size.1 as f32;
        let crop = match &self.finder {
            None => self.raw.cover(size.0, size.1),
            Some(finder) => {
                if let Some(faces) = finder.poll(&self.raw) {
                    // 取景 0–100 → 臉高佔畫面 18%–42%
                    let share = 0.18 + config.framing.clamp(0.0, 100.0) * 0.0024;
                    self.follower.observe(&faces, &self.raw, aspect, share, DETECT_EVERY.as_secs_f32());
                }
                if self.detected_at.elapsed() >= DETECT_EVERY && finder.submit(&self.raw) {
                    self.detected_at = Instant::now();
                }
                self.follower.crop(&self.raw, aspect, elapsed)
            }
        };
        self.raw.crop_into(crop, config.mirror, &mut self.frame);
        if self.matter.is_some() {
            self.replace_background(config, crop)?;
        }
        Ok(())
    }

    fn replace_background(&mut self, config: &Config, crop: image::Crop) -> Result<()> {
        let Some(matter) = &mut self.matter else { return Ok(()) };
        let full = (self.frame.width, self.frame.height);
        let started = Instant::now();
        if full.0 > DEFAULT_SIZE.0 {
            self.small.resize(DEFAULT_SIZE.0, DEFAULT_SIZE.1);
            self.raw.crop_into(crop, config.mirror, &mut self.small);
            matter.run(&self.small, &mut self.alpha)?;
            self.alpha = matte::scale_alpha(&self.alpha, DEFAULT_SIZE, full);
        } else {
            matter.run(&self.frame, &mut self.alpha)?;
        }
        let took = started.elapsed().min(WARM_UP).as_secs_f32() * 1000.0;
        self.stats.infer_ms += (took - self.stats.infer_ms) * 0.05;
        self.stats.slow = if self.stats.infer_ms > SLOW_MS { self.stats.slow + 1 } else { 0 };
        ensure!(self.alpha.len() == self.frame.data.len(), "matte size mismatch");
        let backdrop = match config.background {
            Background::Image => {
                if self.picture.as_ref().is_none_or(|p| (p.width, p.height) != full) {
                    self.picture = Some(load_picture(&config.image, full)?);
                }
                match &self.picture {
                    Some(picture) => Backdrop::Picture(picture),
                    None => Backdrop::Color(config.color),
                }
            }
            Background::Color => Backdrop::Color(config.color),
            _ => Backdrop::Blur((2.0 + config.blur.clamp(0.0, 100.0) * 0.18 * full.1 as f32 / 720.0) as usize),
        };
        self.composer.apply(&mut self.frame, &self.alpha, &backdrop);
        Ok(())
    }

    fn report(&mut self) {
        let seconds = self.stats.since.elapsed().as_secs_f32();
        emit(json!({
            "type": "stats",
            "fps": self.stats.frames as f32 / seconds,
            "workMs": self.stats.work.as_secs_f32() * 1000.0 / self.stats.frames.max(1) as f32,
            "matteMs": self.stats.infer_ms,
            "engine": match self.matter { Some(Matter::Video(_)) => "gpu", Some(Matter::Light(_)) => "light", None => "off" },
            "width": self.frame.width,
            "height": self.frame.height,
        }));
        (self.stats.since, self.stats.frames, self.stats.work) = (Instant::now(), 0, Duration::ZERO);
    }
}

fn load_picture(path: &Path, size: (usize, usize)) -> Result<Image> {
    let bytes = std::fs::read(path)?;
    ensure!(bytes.len() == PICTURE.0 * PICTURE.1 * 4, "background picture has the wrong size");
    let data = bytes.chunks_exact(4).map(|p| [p[0], p[1], p[2], p[3]]).collect();
    let whole = Image { width: PICTURE.0, height: PICTURE.1, data };
    let mut fitted = Image::new(size.0, size.1);
    whole.crop_into(whole.cover(size.0, size.1), false, &mut fitted);
    Ok(fitted)
}

fn send_preview(frame: &Image) {
    let small = frame.shrink((frame.width / 640).max(1));
    let pixels = small.data.as_flattened();
    let mut jpeg = Vec::with_capacity(64 * 1024);
    let encoder = jpeg_encoder::Encoder::new(&mut jpeg, 82);
    match encoder.encode(pixels, small.width as u16, small.height as u16, jpeg_encoder::ColorType::Bgra) {
        Ok(()) => emit(json!({ "type": "preview", "jpeg": base64::engine::general_purpose::STANDARD.encode(&jpeg) })),
        Err(error) => eprintln!("[preview] {error}"),
    }
}
