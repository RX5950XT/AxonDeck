//! Axon 多螢幕扭頭／眼神跟隨引擎（Windows）：
//! 讀實體鏡頭（640px、只取最新一張）→ 每秒約 10 次跑 YuNet（232 KB，CPU 單緒）取 5 臉部關鍵點
//! → 計算抗頭部歪斜的水平轉向（yaw）與俯仰（pitch），再從雙眼區塊估算虹膜偏移（戴眼鏡反光時自動降權退回純頭向）。
//! 畫面不存檔、不上傳，只往 stdout 送一行一個 JSON 角度數值；stdin 斷線立即釋放鏡頭並結束。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::TryRecvError;
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::{Error, Result};
use ort::session::Session;
use ort::value::TensorRef;
use serde_json::json;

use crate::camera::hub::SharedCamera;
use crate::camera::image::{Crop, Image};
use crate::camera::source::{MfRuntime, list};
use crate::engine_io::{commands, emit, emit_error};
use crate::runtime::{Device, Runtime};

const CAPTURE_WIDTH: u32 = 640;
const SIDE: usize = 640;
/// 側轉 45°–60° 看邊緣螢幕時 YuNet 分數會掉到 0.45–0.60，放寬門檻並改用眼距幾何過濾假臉
const MIN_SCORE: f32 = 0.42;
const MIN_EYE_DIST_PX: f32 = 12.0;
const SAMPLE_INTERVAL: Duration = Duration::from_millis(50);
const LISTEN_WAIT: Duration = Duration::from_millis(60);

type Problem = (&'static str, Error);

#[derive(Default)]
struct FrameSlot {
    latest: Mutex<Option<Result<Image, Problem>>>,
    arrived: Condvar,
    stop: AtomicBool,
}

impl FrameSlot {
    fn put(&self, item: Result<Image, Problem>) {
        *self.latest.lock().unwrap_or_else(PoisonError::into_inner) = Some(item);
        self.arrived.notify_one();
    }
}

struct GazeCamera {
    slot: Arc<FrameSlot>,
    reader: Option<JoinHandle<()>>,
}

impl GazeCamera {
    fn open(wanted: String) -> Self {
        let slot = Arc::<FrameSlot>::default();
        let theirs = slot.clone();
        let reader = std::thread::spawn(move || {
            if let Err(problem) = capture_loop(&wanted, &theirs) {
                theirs.put(Err(problem));
            }
        });
        Self { slot, reader: Some(reader) }
    }

    fn take_latest(&self, wait: Duration) -> Result<Option<Image>, Problem> {
        let guard = self.slot.latest.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut guard, _) = self
            .slot
            .arrived
            .wait_timeout_while(guard, wait, |v| v.is_none())
            .unwrap_or_else(PoisonError::into_inner);
        guard.take().transpose()
    }
}

impl Drop for GazeCamera {
    fn drop(&mut self) {
        self.slot.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.reader.take() {
            let _ = handle.join();
        }
    }
}

fn camera_reason(error: &Error) -> &'static str {
    const ACCESS_DENIED: i32 = 0x8007_0005_u32 as i32;
    if error
        .chain()
        .filter_map(|e| e.downcast_ref::<windows::core::Error>())
        .any(|e| e.code().0 == ACCESS_DENIED)
    {
        "CAMERA_DENIED"
    } else if list().is_ok_and(|devices| devices.is_empty()) {
        "CAMERA_NONE"
    } else {
        "CAMERA_BUSY"
    }
}

fn resolve_camera_id(wanted: &str) -> String {
    if wanted.is_empty() {
        return String::new();
    }
    let Ok(devices) = list() else { return wanted.to_owned() };
    if let Some(exact) = devices.iter().find(|d| d.id == wanted || d.name == wanted) {
        return exact.id.clone();
    }
    if let Some(prefix) = devices.iter().find(|d| wanted.starts_with(&d.name)) {
        return prefix.id.clone();
    }
    String::new()
}

fn capture_loop(wanted: &str, slot: &FrameSlot) -> Result<(), Problem> {
    let refused = |error: Error| (camera_reason(&error), error);
    let _media = MfRuntime::start().map_err(refused)?;
    let cam_id = resolve_camera_id(wanted);
    let mut camera = SharedCamera::open(&cam_id, CAPTURE_WIDTH, false).map_err(refused)?;
    let mut started = false;
    while !slot.stop.load(Ordering::Relaxed) {
        let mut frame = Image::default();
        camera
            .read(&mut frame)
            .map_err(|error| if started { ("CAMERA_LOST", error) } else { refused(error) })?;
        started = true;
        slot.put(Ok(frame));
    }
    Ok(())
}

struct FaceLandmarks {
    score: f32,
    area_weight: f32,
    /// 5 點依序：右眼（圖左）、左眼（圖右）、鼻尖、右嘴角、左嘴角（已還原成來源像素座標）
    pts: [(f32, f32); 5],
}

fn detect_primary_face(session: &mut Session, source: &Image, input: &mut [f32]) -> Result<Option<FaceLandmarks>> {
    if source.width == 0 || source.height == 0 {
        return Ok(None);
    }
    let scale = SIDE as f32 / source.width.max(source.height) as f32;
    let sw = ((source.width as f32 * scale).round() as usize).clamp(1, SIDE);
    let sh = ((source.height as f32 * scale).round() as usize).clamp(1, SIDE);
    let mut small = Image::new(sw, sh);
    let whole = Crop { x: 0.0, y: 0.0, width: source.width as f32, height: source.height as f32 };
    source.crop_into(whole, false, &mut small);

    input.fill(0.0);
    for (y, line) in small.data.chunks_exact(small.width).take(SIDE).enumerate() {
        for (x, p) in line.iter().enumerate() {
            input[y * SIDE + x] = p[0] as f32;
            input[(SIDE + y) * SIDE + x] = p[1] as f32;
            input[(2 * SIDE + y) * SIDE + x] = p[2] as f32;
        }
    }

    let outputs = session.run(ort::inputs!["input" => TensorRef::from_array_view(([1usize, 3, SIDE, SIDE], &*input))?])?;
    let inv_scale = 1.0 / scale;
    let mut best: Option<FaceLandmarks> = None;

    for stride in [8usize, 16, 32] {
        let read = |name: &str| outputs[format!("{name}_{stride}").as_str()].try_extract_tensor::<f32>().map(|(_, data)| data);
        let (class, object, boxes, kps) = (read("cls")?, read("obj")?, read("bbox")?, read("kps")?);
        let cols = SIDE / stride;
        let s = stride as f32;
        for i in 0..class.len() {
            let score = (class[i].clamp(0.0, 1.0) * object[i].clamp(0.0, 1.0)).sqrt();
            if score < MIN_SCORE {
                continue;
            }
            let b = &boxes[i * 4..i * 4 + 4];
            let k = &kps[i * 10..i * 10 + 10];
            let width = b[2].exp() * s;
            let height = b[3].exp() * s;
            let area_weight = score * (width * height).max(1.0).sqrt();
            if best.as_ref().is_some_and(|cur| cur.area_weight >= area_weight) {
                continue;
            }
            let col = (i % cols) as f32;
            let row = (i / cols) as f32;
            let mut pts = [(0.0f32, 0.0f32); 5];
            for j in 0..5 {
                pts[j] = ((col + k[j * 2]) * s * inv_scale, (row + k[j * 2 + 1]) * s * inv_scale);
            }
            let eye_dist = (pts[1].0 - pts[0].0).hypot(pts[1].1 - pts[0].1);
            if eye_dist < MIN_EYE_DIST_PX {
                continue;
            }
            best = Some(FaceLandmarks { score, area_weight, pts });
        }
    }
    Ok(best)
}

/// 在單眼區域內找暗虹膜質心；反光過強或對比過低時 confidence 降為 0，自動退回純頭向。
fn estimate_eye_offset(frame: &Image, cx: f32, cy: f32, eye_dist: f32) -> (f32, f32, f32) {
    let hw = (eye_dist * 0.22).clamp(6.0, 44.0);
    let hh = (eye_dist * 0.12).clamp(4.0, 24.0);
    let x0 = (cx - hw).floor() as isize;
    let x1 = (cx + hw).ceil() as isize;
    let y0 = (cy - hh).floor() as isize;
    let y1 = (cy + hh).ceil() as isize;
    if x0 < 0 || y0 < 0 || x1 >= frame.width as isize || y1 >= frame.height as isize || x1 <= x0 + 3 || y1 <= y0 + 2 {
        return (0.0, 0.0, 0.0);
    }

    let mut min_y = 255.0f32;
    let mut max_y = 0.0f32;
    let mut sum_y = 0.0f32;
    let mut bright = 0usize;
    let mut count = 0usize;

    for y in y0..=y1 {
        let row = &frame.data[y as usize * frame.width..(y as usize + 1) * frame.width];
        for x in x0..=x1 {
            let p = row[x as usize];
            // BGRA
            let luma = 0.114 * p[0] as f32 + 0.587 * p[1] as f32 + 0.299 * p[2] as f32;
            if luma < min_y {
                min_y = luma;
            }
            if luma > max_y {
                max_y = luma;
            }
            if luma > 235.0 {
                bright += 1;
            }
            sum_y += luma;
            count += 1;
        }
    }

    let contrast = max_y - min_y;
    let glare_ratio = bright as f32 / count.max(1) as f32;
    if contrast < 24.0 || glare_ratio > 0.25 {
        return (0.0, 0.0, 0.0);
    }

    let mean_y = sum_y / count.max(1) as f32;
    let dark_cut = min_y + (mean_y - min_y) * 0.45;
    let mut wx = 0.0f32;
    let mut wy = 0.0f32;
    let mut wsum = 0.0f32;

    for y in y0..=y1 {
        let ny = (y as f32 - cy) / hh;
        let row = &frame.data[y as usize * frame.width..(y as usize + 1) * frame.width];
        for x in x0..=x1 {
            let p = row[x as usize];
            let luma = 0.114 * p[0] as f32 + 0.587 * p[1] as f32 + 0.299 * p[2] as f32;
            if luma >= dark_cut {
                continue;
            }
            let nx = (x as f32 - cx) / hw;
            // 柔和的中心權重，避免眼角陰影與眉毛搶走虹膜質心
            let prior = (-0.85 * (nx * nx + ny * ny)).exp();
            let d = (dark_cut - luma) / contrast.max(1.0);
            let w = d * d * prior;
            wx += nx * w;
            wy += ny * w;
            wsum += w;
        }
    }

    if wsum <= 1e-5 {
        return (0.0, 0.0, 0.0);
    }
    // 影像沒鏡射：人往自己右邊看時，瞳孔往影像左邊（nx < 0）移，取負號與 head_yaw 同向
    let eye_yaw = (-(wx / wsum)).clamp(-1.0, 1.0);
    let eye_pitch = (wy / wsum).clamp(-1.0, 1.0);
    let conf = (((contrast - 24.0) / 70.0).clamp(0.0, 1.0) * (1.0 - glare_ratio * 3.0).clamp(0.0, 1.0)).clamp(0.0, 1.0);
    (eye_yaw, eye_pitch, conf)
}

fn compute_gaze(frame: &Image, face: &FaceLandmarks) -> serde_json::Value {
    let [re, le, nose, rm, lm] = face.pts;
    let dx = le.0 - re.0;
    let dy = le.1 - re.1;
    let eye_dist = (dx * dx + dy * dy).sqrt().max(1.0);
    let ux = dx / eye_dist;
    let uy = dy / eye_dist;
    let vx = -uy;
    let vy = ux;

    let emx = (re.0 + le.0) * 0.5;
    let emy = (re.1 + le.1) * 0.5;
    let mmx = (rm.0 + lm.0) * 0.5;
    let mmy = (rm.1 + lm.1) * 0.5;

    let mouth_v = ((mmx - emx) * vx + (mmy - emy) * vy).max(eye_dist * 0.45);
    // 臉部水平參考中軸取雙眼中點與嘴角中點的加權中心，減少大角度側頭遠側眼被鼻樑遮擋時的飄移
    let cx = emx * 0.65 + mmx * 0.35;
    let cy = emy * 0.65 + mmy * 0.35;
    let nose_u = (nose.0 - cx) * ux + (nose.1 - cy) * uy;
    let nose_v = (nose.0 - emx) * vx + (nose.1 - emy) * vy;

    // 側轉 40°–60° 時 eye_dist 會隨 cos(θ) 縮水而使比值暴衝；改用不隨水平轉頭縮水的 mouth_v 撐住分母，再以 atan 壓回線性角度
    let face_scale = eye_dist.max(mouth_v * 1.05).max(1.0);
    // 往使用者右邊轉頭 → 鼻尖移向影像左側（nose_u < 0）→ head_yaw > 0
    let head_yaw = (-nose_u / face_scale).atan().clamp(-1.2, 1.2);
    // 往下看 → 鼻尖靠近嘴巴（ratio 變大）→ head_pitch > 0
    let head_pitch = (((nose_v / mouth_v) - 0.55) * 1.6).clamp(-1.2, 1.2);

    // 大角度側頭（> ~28°）時遠側眼會被鼻樑半遮擋，眼睛偏移反而會把數值往回拉，此時平滑退回純頭向
    let eye_gate = (1.0 - ((head_yaw.abs() - 0.22).max(0.0) / 0.20)).clamp(0.0, 1.0);
    let (eye_yaw, eye_pitch, eye_conf) = if eye_gate > 0.01 {
        let (ry, rp, rc) = estimate_eye_offset(frame, re.0, re.1, eye_dist);
        let (ly, lp, lc) = estimate_eye_offset(frame, le.0, le.1, eye_dist);
        let c_sum = rc + lc;
        if c_sum > 1e-4 {
            ((ry * rc + ly * lc) / c_sum, (rp * rc + lp * lc) / c_sum, ((c_sum * 0.5) * eye_gate).clamp(0.0, 1.0))
        } else {
            (0.0, 0.0, 0.0)
        }
    } else {
        (0.0, 0.0, 0.0)
    };

    // 640px 鏡頭的暗質心虹膜估計在橫向掃視寬螢幕或眨眼時易有雜訊；壓低權重只作微調，避免看寬螢幕邊緣時把數值推過鄰近螢幕邊界
    let yaw = head_yaw + 0.08 * eye_conf * eye_yaw;
    let pitch = head_pitch + 0.08 * eye_conf * eye_pitch;
    let round4 = |v: f32| (v * 10000.0).round() / 10000.0;

    json!({
        "type": "gaze",
        "face": true,
        "yaw": round4(yaw),
        "pitch": round4(pitch),
        "headYaw": round4(head_yaw),
        "headPitch": round4(head_pitch),
        "eyeYaw": round4(eye_yaw),
        "eyeConf": round4(eye_conf),
        "score": round4(face.score),
    })
}

pub fn run(runtime_dir: &Path, model_path: &Path) -> Result<()> {
    let runtime = Runtime::load(runtime_dir)?;
    let mut session = runtime.session(model_path, Device::Cpu { threads: 1 })?;
    let inbox = commands();
    let mut input = vec![0f32; 3 * SIDE * SIDE];
    let mut camera: Option<GazeCamera> = None;
    let mut last_eval = Instant::now() - SAMPLE_INTERVAL;
    emit(json!({ "type": "ready" }));

    loop {
        let cmd = match camera {
            Some(_) => inbox.try_recv(),
            None => inbox.recv().map_err(|_| TryRecvError::Disconnected),
        };
        match cmd {
            Err(TryRecvError::Disconnected) => return Ok(()),
            Ok(value) => match value["cmd"].as_str() {
                Some("camera") => {
                    drop(camera.take());
                    let wanted = value["id"].as_str().unwrap_or_default().to_owned();
                    camera = Some(GazeCamera::open(wanted));
                    last_eval = Instant::now() - SAMPLE_INTERVAL;
                }
                Some("stop") => {
                    drop(camera.take());
                }
                other => eprintln!("[gaze] unknown command {other:?}"),
            },
            Err(TryRecvError::Empty) => {}
        }

        let Some(active) = camera.as_ref() else { continue };
        let wait = SAMPLE_INTERVAL.saturating_sub(last_eval.elapsed());
        if !wait.is_zero() {
            std::thread::sleep(wait.min(Duration::from_millis(25)));
            continue;
        }
        let frame = match active.take_latest(LISTEN_WAIT) {
            Ok(Some(frame)) => frame,
            Ok(None) => continue,
            Err((code, error)) => {
                drop(camera.take());
                emit_error(code, &error);
                return Ok(());
            }
        };
        last_eval = Instant::now();
        match detect_primary_face(&mut session, &frame, &mut input) {
            Ok(Some(face)) => emit(compute_gaze(&frame, &face)),
            Ok(None) => emit(json!({ "type": "gaze", "face": false })),
            Err(error) => {
                emit_error("VISION_FAILED", &error);
                return Ok(());
            }
        }
    }
}
