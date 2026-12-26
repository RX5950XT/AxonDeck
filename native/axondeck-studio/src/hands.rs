//! 手勢滑鼠的眼睛：鏡頭（`camera::lens`、`camera::light`）→ 每隻手 21 個關節（`eyes`），一張一行送給主程序。
//! 座標已左右鏡射（手往右，數字變大），單位是畫面高。畫面不外流；不存檔，頁面開著才送小張預覽。

mod eyes;
mod pose;

use std::fmt::Write as _;
use std::path::Path;
use std::sync::mpsc::TryRecvError;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use base64::Engine as _;
use serde_json::{Value, json};

use crate::camera::image::{Crop, Image};
use crate::camera::Use;
use crate::camera::lens::Lens;
use crate::camera::light::{self, Meter};
use crate::engine_io::{commands, emit, emit_error};
use crate::runtime::Runtime;
use eyes::Eyes;
use pose::Joints;

const CAPTURE_WIDTH: u32 = 1280;
const PREVIEW_WIDTH: usize = 480;
const PREVIEW_MEAN: f32 = 105.0;
/// 跟上一張差這麼多＝真的在動，不是雜點
const MOVING: u8 = 10;
/// 鏡頭最快 30 張，等於每張都給：預覽跳著畫，看起來就像手勢在頓
const PREVIEW_EVERY: Duration = Duration::from_millis(30);
/// 等鏡頭時隔這麼久看一次有沒有新指令
const LISTEN_EVERY: Duration = Duration::from_millis(100);

/// 座標鏡射、換成畫面高的倍數；每隻手 63 個數
fn flat(hands: &[Joints], frame: &Image) -> Value {
    let (width, height) = (frame.width as f32, frame.height as f32);
    let mut text = String::with_capacity(1024);
    for (i, hand) in hands.iter().enumerate() {
        text.push_str(if i > 0 { ",[" } else { "[" });
        for (j, [x, y, score]) in hand.iter().enumerate() {
            let comma = if j > 0 { "," } else { "" };
            let _ = write!(text, "{comma}{:.4},{:.4},{score:.2}", (width - x) / height, y / height);
        }
        text.push(']');
    }
    serde_json::from_str(&format!("[{text}]")).unwrap_or_default()
}

/// 鏡頭固定拍得快，房間暗時畫面就暗：給人看的這張補亮（辨識用原圖，補亮反而不準）。
fn brighten(image: &mut Image) {
    let boost = (PREVIEW_MEAN / light::measure(image).0.max(1.0)).clamp(1.0, 3.0);
    let table: [u8; 256] = std::array::from_fn(|v| (v as f32 * boost) as u8);
    for pixel in &mut image.data {
        *pixel = pixel.map(|v| table[v as usize]);
    }
}

/// 暗的畫面補亮後雜點很明顯：沒在動的地方跟前幾張平均，在動的地方照原樣，才不會有殘影。
fn calm(image: &mut Image, before: &Image) {
    for (now, old) in image.data.iter_mut().zip(&before.data) {
        let change = now.iter().zip(old).map(|(a, b)| a.abs_diff(*b)).max().unwrap_or(0);
        if change < MOVING {
            *now = std::array::from_fn(|c| ((u16::from(now[c]) + 3 * u16::from(old[c]) + 2) / 4) as u8);
        }
    }
}

/// `before`＝上一張給人看的（還沒補亮）
fn preview(frame: &Image, before: &mut Option<Image>) -> Result<()> {
    let mut small = Image::new(PREVIEW_WIDTH, PREVIEW_WIDTH * frame.height / frame.width);
    // 先整數倍平均再縮，雜點少一半
    let halved = &frame.shrink((frame.width / PREVIEW_WIDTH).max(1));
    let whole = Crop { x: 0.0, y: 0.0, width: halved.width as f32, height: halved.height as f32 };
    halved.crop_into(whole, true, &mut small);
    if let Some(before) = before.as_ref().filter(|b| b.data.len() == small.data.len()) {
        calm(&mut small, before);
    }
    *before = Some(small.clone());
    brighten(&mut small);
    let mut jpeg = Vec::with_capacity(32 * 1024);
    jpeg_encoder::Encoder::new(&mut jpeg, 70)
        .encode(small.data.as_flattened(), small.width as u16, small.height as u16, jpeg_encoder::ColorType::Bgra)
        .context("encoding preview")?;
    emit(json!({
        "type": "preview",
        "jpeg": base64::engine::general_purpose::STANDARD.encode(&jpeg),
        "width": small.width,
        "height": small.height,
    }));
    Ok(())
}

/// 鏡頭或辨識壞掉就送出原因、整支結束，由主程序決定要不要再開。
pub fn run(runtime_dir: &Path, models: &Path) -> Result<()> {
    let mut eyes = Eyes::load(&Runtime::load(runtime_dir)?, models)?;
    let inbox = commands();
    emit(json!({ "type": "ready" }));
    let mut lens: Option<Lens> = None;
    let mut meter = Meter::new();
    let (mut watching, mut previewed_at) = (false, Instant::now());
    let mut previewed = None;
    let began = Instant::now();
    loop {
        let command = match lens {
            Some(_) => inbox.try_recv(),
            None => inbox.recv().map_err(|_| TryRecvError::Disconnected),
        };
        match command {
            Err(TryRecvError::Disconnected) => return Ok(()),
            Ok(command) => {
                match command["cmd"].as_str() {
                    Some("camera") => {
                        // 先放掉舊的：同一顆重開時才不會說被佔用
                        drop(lens.take());
                        meter = Meter::new();
                        lens = Some(Lens::open(command["label"].as_str().unwrap_or_default().to_owned(), CAPTURE_WIDTH, Use::Steady));
                    }
                    Some("watch") => watching = command["on"] == true,
                    other => eprintln!("unknown command {other:?}"),
                }
                continue;
            }
            Err(TryRecvError::Empty) => {}
        }
        let Some(source) = &lens else { continue };
        let shot = match source.next(LISTEN_EVERY) {
            Ok(Some(shot)) => shot,
            Ok(None) => continue,
            Err((code, error)) => return Ok(emit_error(code, &error)),
        };
        let frame = &shot.image;
        let hands = flat(&eyes.look(&shot)?, frame);
        // 從鏡頭交出這張到算完
        let cost = shot.at.elapsed().as_secs_f32() * 1000.0;
        // 這張是什麼時候拍的：算快慢要用它，不能用送到的時間（每張算多久不一樣）
        let at = (shot.at - began).as_secs_f64() * 1000.0;
        emit(json!({ "type": "hands", "hands": hands, "aspect": frame.width as f32 / frame.height as f32, "at": at, "cost": cost }));
        match meter.check(frame) {
            0 => {}
            step => source.light(step),
        }
        if watching && previewed_at.elapsed() >= PREVIEW_EVERY {
            previewed_at = Instant::now();
            preview(frame, &mut previewed)?;
        }
    }
}
