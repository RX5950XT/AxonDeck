//! YuNet 找臉（MIT，230 KB）。自己一個執行緒，每秒幾次就夠，不佔出圖的時間。

use std::path::Path;
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, channel, sync_channel};

use anyhow::Result;
use ort::session::Session;
use ort::value::TensorRef;

use super::frame_follow::Face;
use super::image::{Crop, Image};
use crate::runtime::{Device, Runtime};

const SIDE: usize = 640;
const MIN_SCORE: f32 = 0.7;
const OVERLAP: f32 = 0.3;

pub struct FaceFinder {
    frames: SyncSender<Image>,
    results: Receiver<Vec<Face>>,
}

impl FaceFinder {
    pub fn start(runtime: &Runtime, model: &Path) -> Result<Self> {
        let mut session = runtime.session(model, Device::Cpu { threads: 1 })?;
        let (frames, inbox) = sync_channel::<Image>(1);
        let (outbox, results) = channel();
        std::thread::spawn(move || {
            while let Ok(frame) = inbox.recv() {
                let faces = detect(&mut session, &frame).unwrap_or_else(|error| {
                    eprintln!("[face] {error:#}");
                    Vec::new()
                });
                if outbox.send(faces).is_err() {
                    break;
                }
            }
        });
        Ok(Self { frames, results })
    }

    /// 上一張還沒算完就跳過。回傳有沒有收下。
    pub fn submit(&self, source: &Image) -> bool {
        let scale = SIDE as f32 / source.width.max(source.height) as f32;
        let mut small = Image::new((source.width as f32 * scale) as usize, (source.height as f32 * scale) as usize);
        let whole = Crop { x: 0.0, y: 0.0, width: source.width as f32, height: source.height as f32 };
        source.crop_into(whole, false, &mut small);
        !matches!(self.frames.try_send(small), Err(TrySendError::Full(_) | TrySendError::Disconnected(_)))
    }

    /// 最新一次的結果，座標已換回來源像素。
    pub fn poll(&self, source: &Image) -> Option<Vec<Face>> {
        let scale = source.width.max(source.height) as f32 / SIDE as f32;
        self.results.try_iter().last().map(|faces| {
            faces
                .into_iter()
                .map(|f| Face { x: f.x * scale, y: f.y * scale, width: f.width * scale, height: f.height * scale, score: f.score })
                .collect()
        })
    }
}

fn detect(session: &mut Session, frame: &Image) -> Result<Vec<Face>> {
    // YuNet 吃 0–255 的 BGR，不足的地方補黑
    let mut input = vec![0f32; 3 * SIDE * SIDE];
    for (y, line) in frame.data.chunks_exact(frame.width).take(SIDE).enumerate() {
        for (x, p) in line.iter().enumerate() {
            for c in 0..3 {
                input[(c * SIDE + y) * SIDE + x] = p[c] as f32;
            }
        }
    }
    let outputs = session.run(ort::inputs!["input" => TensorRef::from_array_view(([1usize, 3, SIDE, SIDE], input.as_slice()))?])?;
    let mut faces = Vec::new();
    for stride in [8usize, 16, 32] {
        let read = |name: &str| outputs[format!("{name}_{stride}").as_str()].try_extract_tensor::<f32>().map(|(_, data)| data);
        let (class, object, boxes) = (read("cls")?, read("obj")?, read("bbox")?);
        let columns = SIDE / stride;
        for (i, b) in boxes.chunks_exact(4).enumerate() {
            let score = (class[i].clamp(0.0, 1.0) * object[i].clamp(0.0, 1.0)).sqrt();
            if score < MIN_SCORE {
                continue;
            }
            let s = stride as f32;
            let (cx, cy) = (((i % columns) as f32 + b[0]) * s, ((i / columns) as f32 + b[1]) * s);
            let (width, height) = (b[2].exp() * s, b[3].exp() * s);
            faces.push(Face { x: cx - width / 2.0, y: cy - height / 2.0, width, height, score });
        }
    }
    Ok(suppress(faces))
}

/// 同一張臉會有好幾個框，只留分數最高的。
fn suppress(mut faces: Vec<Face>) -> Vec<Face> {
    faces.sort_by(|a, b| b.score.total_cmp(&a.score));
    faces.into_iter().fold(Vec::new(), |mut kept, face| {
        if kept.iter().all(|k| overlap(k, &face) < OVERLAP) {
            kept.push(face);
        }
        kept
    })
}

fn overlap(a: &Face, b: &Face) -> f32 {
    let width = ((a.x + a.width).min(b.x + b.width) - a.x.max(b.x)).max(0.0);
    let height = ((a.y + a.height).min(b.y + b.height) - a.y.max(b.y)).max(0.0);
    let shared = width * height;
    shared / (a.width * a.height + b.width * b.height - shared).max(1.0)
}
