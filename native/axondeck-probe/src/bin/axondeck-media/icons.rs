//! 各類型自己的檔案圖示（`--make-icons=<資料夾>`，build:media 產生到 resources/media/icons）。
//! 登記關聯時每個 ProgID 的 DefaultIcon 指向這裡（`registration.rs` 的 `kind_icon`），
//! 清單／詳細資料檢視才不會整排都是 App logo。
//!
//! 形狀自己用超取樣點陣化（不靠 GDI 的鋸齒線條），字用 GDI 畫成灰階遮罩再上色。
use crate::ui::{rgb, wide};
use std::path::Path;
use windows::core::PCWSTR;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Gdi::*;

const SIZES: [usize; 6] = [16, 24, 32, 48, 64, 256];
const SUPERSAMPLE: usize = 4;
const PAGE: (f32, f32, f32, f32) = (0.17, 0.06, 0.83, 0.94);
const FOLD: f32 = 0.2;

/// 跟 native/axondeck-thumbs/src/render.rs 的 accent 同一組顏色（縮圖與圖示一眼對得上）
const KINDS: [(&str, u32, Glyph); 11] = [
    ("image", 0x2a9d8f, Glyph::Image), ("video", 0xd1495b, Glyph::Video), ("audio", 0xe07a1f, Glyph::Audio),
    ("playlist", 0x16a34a, Glyph::Playlist), ("markdown", 0x3b82f6, Glyph::Label("MD")), ("json", 0xc8941a, Glyph::Label("{ }")),
    ("config", 0x6b7280, Glyph::Label("CFG")), ("code", 0x8b5cf6, Glyph::Label("</>")), ("text", 0x475569, Glyph::Label("TXT")),
    ("web", 0xe34c26, Glyph::Label("HTML")), ("table", 0x1d9a5b, Glyph::Label("CSV")),
];

#[derive(Clone, Copy)]
enum Glyph { Image, Video, Audio, Playlist, Label(&'static str) }

/// 直通 alpha 的 RGBA（0..1），由上而下
struct Canvas { size: usize, px: Vec<[f32; 4]> }

fn channels(color: u32) -> [f32; 3] {
    [((color >> 16) & 255) as f32 / 255.0, ((color >> 8) & 255) as f32 / 255.0, (color & 255) as f32 / 255.0]
}

impl Canvas {
    fn new(size: usize) -> Self { Canvas { size, px: vec![[0.0; 4]; size * size] } }
    fn blend(&mut self, index: usize, color: [f32; 3], alpha: f32) {
        let dst = self.px[index];
        let out = alpha + dst[3] * (1.0 - alpha);
        if out <= 0.0 { return; }
        let mix = |c: usize| (color[c] * alpha + dst[c] * dst[3] * (1.0 - alpha)) / out;
        self.px[index] = [mix(0), mix(1), mix(2), out];
    }
    /// `inside` 吃 0..1 的座標
    fn shape(&mut self, color: u32, inside: impl Fn(f32, f32) -> bool) {
        let (rgb, size, n) = (channels(color), self.size as f32, SUPERSAMPLE);
        for y in 0..self.size {
            for x in 0..self.size {
                let mut hit = 0;
                for j in 0..n {
                    for i in 0..n {
                        let (u, v) = ((x as f32 + (i as f32 + 0.5) / n as f32) / size, (y as f32 + (j as f32 + 0.5) / n as f32) / size);
                        if inside(u, v) { hit += 1; }
                    }
                }
                if hit > 0 { self.blend(y * self.size + x, rgb, hit as f32 / (n * n) as f32); }
            }
        }
    }
    fn mask(&mut self, color: u32, coverage: &[f32]) {
        let rgb = channels(color);
        for (index, &alpha) in coverage.iter().enumerate() {
            if alpha > 0.0 { self.blend(index, rgb, alpha); }
        }
    }
}

fn rounded(l: f32, t: f32, r: f32, b: f32, radius: f32) -> impl Fn(f32, f32) -> bool {
    move |u, v| {
        if u < l || u > r || v < t || v > b { return false; }
        // 圓角等於半高時浮點誤差會讓上下限交叉，clamp 會 panic
        let (cx, cy) = (u.clamp(l + radius, (r - radius).max(l + radius)), v.clamp(t + radius, (b - radius).max(t + radius)));
        (u - cx).powi(2) + (v - cy).powi(2) <= radius * radius
    }
}

/// 凸多邊形（順時針或逆時針皆可）
fn polygon(points: &'static [(f32, f32)]) -> impl Fn(f32, f32) -> bool {
    move |u, v| {
        let mut sign = 0.0f32;
        for (index, &(x1, y1)) in points.iter().enumerate() {
            let (x2, y2) = points[(index + 1) % points.len()];
            let cross = (x2 - x1) * (v - y1) - (y2 - y1) * (u - x1);
            if cross != 0.0 {
                if sign != 0.0 && cross.signum() != sign { return false; }
                sign = cross.signum();
            }
        }
        true
    }
}

fn circle(cx: f32, cy: f32, radius: f32) -> impl Fn(f32, f32) -> bool {
    move |u, v| (u - cx).powi(2) + (v - cy).powi(2) <= radius * radius
}

/// 右上角折起來的白紙；`inset` 往內縮（用來疊出外框）
fn page(inset: f32) -> impl Fn(f32, f32) -> bool {
    let (l, t, r, b) = (PAGE.0 + inset, PAGE.1 + inset, PAGE.2 - inset, PAGE.3 - inset);
    move |u, v| u >= l && u <= r && v >= t && v <= b && (u - (r - FOLD)) <= (v - t)
}

fn draw_page(canvas: &mut Canvas) {
    let stroke = 1.0 / canvas.size as f32;
    canvas.shape(0x8b929b, page(0.0));
    canvas.shape(0xffffff, page(stroke));
    let (r, t) = (PAGE.2, PAGE.1);
    // 折角：對角線下方那個三角形
    canvas.shape(0x8b929b, move |u, v| u >= r - FOLD && v <= t + FOLD && (u - (r - FOLD)) <= (v - t));
    canvas.shape(0xdfe3e8, move |u, v| u >= r - FOLD + stroke && v <= t + FOLD - stroke && (u - (r - FOLD)) <= (v - t) - stroke * 1.5);
}

/// 用 GDI 把字畫成灰階遮罩（白字黑底取紅色通道當覆蓋率）
fn text_mask(size: usize, text: &str, area: RECT) -> Vec<f32> {
    let mut coverage = vec![0.0; size * size];
    unsafe {
        let info = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: size as i32,
            biHeight: -(size as i32), biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() }, ..Default::default() };
        let mut bits = std::ptr::null_mut();
        let Ok(bitmap) = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) else { return coverage };
        let dc = CreateCompatibleDC(None);
        let old = SelectObject(dc, bitmap.into());
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, rgb(0xffffff));
        let (width, height) = (area.right - area.left, area.bottom - area.top);
        let mut px = (height * 7 / 10).max(4);
        let face = wide("Segoe UI");
        let line: Vec<u16> = text.encode_utf16().collect();
        loop {
            let font = CreateFontW(-px, 0, 0, 0, FW_BOLD.0 as i32, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                ANTIALIASED_QUALITY, (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32, PCWSTR(face.as_ptr()));
            let previous = SelectObject(dc, font.into());
            let mut extent = Default::default();
            let _ = GetTextExtentPoint32W(dc, &line, &mut extent);
            if extent.cx <= width * 9 / 10 || px <= 4 {
                let (mut area, mut line) = (area, line.clone());
                DrawTextW(dc, &mut line, &mut area, DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
                SelectObject(dc, previous);
                let _ = DeleteObject(font.into());
                break;
            }
            SelectObject(dc, previous);
            let _ = DeleteObject(font.into());
            px -= 1;
        }
        let pixels = std::slice::from_raw_parts(bits.cast::<u8>(), size * size * 4);
        for (index, value) in coverage.iter_mut().enumerate() { *value = pixels[index * 4 + 2] as f32 / 255.0; }
        SelectObject(dc, old);
        let _ = DeleteDC(dc);
        let _ = DeleteObject(bitmap.into());
    }
    coverage
}

fn draw_label(canvas: &mut Canvas, color: u32, label: &str) {
    let size = canvas.size;
    if size >= 32 {
        // 幾行灰色「文字」讓它看起來像文件
        for (top, right) in [(0.24, 0.62), (0.33, 0.70), (0.42, 0.56)] {
            canvas.shape(0xc4c9cf, rounded(0.27, top, right, top + 0.035, 0.0175));
        }
    }
    let (top, bottom) = if size <= 24 { (0.50, 0.84) } else { (0.54, 0.84) };
    canvas.shape(color, rounded(0.06, top, 0.80, bottom, 0.06));
    if size >= 32 {
        let s = size as f32;
        let area = RECT { left: (0.06 * s) as i32, top: (top * s) as i32, right: (0.80 * s) as i32, bottom: (bottom * s) as i32 };
        let mask = text_mask(size, label, area);
        canvas.mask(0xffffff, &mask);
    }
}

fn draw_glyph(canvas: &mut Canvas, color: u32, glyph: Glyph) {
    match glyph {
        Glyph::Image => {
            canvas.shape(0xd8f0ec, rounded(0.25, 0.30, 0.75, 0.84, 0.03));
            canvas.shape(0xf4b400, circle(0.60, 0.42, 0.065));
            canvas.shape(color, polygon(&[(0.25, 0.84), (0.44, 0.52), (0.62, 0.84)]));
            canvas.shape(color, polygon(&[(0.50, 0.84), (0.63, 0.63), (0.75, 0.84)]));
        }
        Glyph::Video => {
            canvas.shape(color, rounded(0.23, 0.38, 0.77, 0.80, 0.06));
            canvas.shape(0xffffff, polygon(&[(0.43, 0.48), (0.62, 0.59), (0.43, 0.70)]));
        }
        Glyph::Audio => {
            canvas.shape(color, circle(0.41, 0.73, 0.095));
            canvas.shape(color, rounded(0.465, 0.32, 0.515, 0.74, 0.0));
            canvas.shape(color, polygon(&[(0.515, 0.32), (0.70, 0.40), (0.70, 0.50), (0.515, 0.42)]));
        }
        Glyph::Playlist => {
            for top in [0.36, 0.48, 0.60] { canvas.shape(color, rounded(0.26, top, 0.62, top + 0.06, 0.03)); }
            canvas.shape(color, polygon(&[(0.56, 0.70), (0.76, 0.79), (0.56, 0.88)]));
        }
        Glyph::Label(label) => draw_label(canvas, color, label),
    }
}

fn render(size: usize, color: u32, glyph: Glyph) -> Canvas {
    let mut canvas = Canvas::new(size);
    draw_page(&mut canvas);
    draw_glyph(&mut canvas, color, glyph);
    canvas
}

/// 一個尺寸的 ICO 圖片：BITMAPINFOHEADER（高度×2）＋由下而上的 BGRA＋全 0 的 AND 遮罩
fn ico_entry(canvas: &Canvas) -> Vec<u8> {
    let size = canvas.size;
    let mask_row = size.div_ceil(32) * 4;
    let mut out = Vec::with_capacity(40 + size * size * 4 + mask_row * size);
    for value in [40u32, size as u32, (size * 2) as u32] { out.extend_from_slice(&value.to_le_bytes()); }
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&32u16.to_le_bytes());
    out.extend_from_slice(&[0u8; 24]);
    for y in (0..size).rev() {
        for px in &canvas.px[y * size..(y + 1) * size] {
            let byte = |c: f32| (c.clamp(0.0, 1.0) * 255.0).round() as u8;
            out.extend_from_slice(&[byte(px[2]), byte(px[1]), byte(px[0]), byte(px[3])]);
        }
    }
    out.extend(std::iter::repeat_n(0u8, mask_row * size));
    out
}

fn ico(color: u32, glyph: Glyph) -> Vec<u8> {
    let entries: Vec<(usize, Vec<u8>)> = SIZES.iter().map(|&size| (size, ico_entry(&render(size, color, glyph)))).collect();
    let mut out = Vec::new();
    for value in [0u16, 1, entries.len() as u16] { out.extend_from_slice(&value.to_le_bytes()); }
    let mut offset = 6 + 16 * entries.len();
    for (size, data) in &entries {
        let edge = if *size >= 256 { 0 } else { *size as u8 };
        out.extend_from_slice(&[edge, edge, 0, 0]);
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&32u16.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(offset as u32).to_le_bytes());
        offset += data.len();
    }
    for (_, data) in entries { out.extend(data); }
    out
}

pub fn make(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    for (kind, color, glyph) in KINDS {
        std::fs::write(dir.join(format!("{kind}.ico")), ico(color, glyph))?;
    }
    Ok(())
}
