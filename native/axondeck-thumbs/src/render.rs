//! 自己畫的縮圖：文字檔畫成「內容頁」，其餘（沒封面的音樂、解不開的檔案）畫成類型卡。
use crate::bitmap::{self, wide, Thumb};
use crate::formats::Group;
use std::io::Read;
use std::path::Path;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, RECT};
use windows::Win32::Globalization::{MultiByteToWideChar, CP_ACP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::Shell::WTSAT_RGB;

const READ_LIMIT: u64 = 32 * 1024;

fn rgb(hex: u32) -> COLORREF { COLORREF(((hex & 0xff) << 16) | (hex & 0xff00) | (hex >> 16)) }

/// 依類別給一個顏色，讓同類檔案一眼認得出來
fn accent(group: Group, kind: &str) -> u32 {
    match (group, kind) {
        (Group::Image, _) => 0x2a9d8f,
        (Group::Video, _) => 0xd1495b,
        (Group::Audio, _) => 0xe07a1f,
        (_, "markdown") => 0x3b82f6,
        (_, "json") => 0xc8941a,
        (_, "config") => 0x6b7280,
        (_, "code") => 0x8b5cf6,
        (_, "web") => 0xe34c26,
        (_, "table") => 0x1d9a5b,
        (_, "playlist") => 0x16a34a,
        _ => 0x475569,
    }
}

struct Canvas { dc: HDC, old: HGDIOBJ, bitmap: HBITMAP, pixels: &'static mut [u8], width: i32, height: i32 }

impl Canvas {
    fn new(width: u32, height: u32) -> Option<Self> {
        let (bitmap, pixels) = bitmap::dib(width, height)?;
        let dc = unsafe { CreateCompatibleDC(None) };
        if dc.is_invalid() {
            unsafe { let _ = DeleteObject(bitmap.into()); }
            return None;
        }
        let old = unsafe { SelectObject(dc, bitmap.into()) };
        unsafe { SetBkMode(dc, TRANSPARENT); }
        Some(Canvas { dc, old, bitmap, pixels, width: width as i32, height: height as i32 })
    }
    fn fill(&self, area: RECT, color: u32) {
        unsafe {
            let brush = CreateSolidBrush(rgb(color));
            FillRect(self.dc, &area, brush);
            let _ = DeleteObject(brush.into());
        }
    }
    /// 置左（或置中）畫一行字，超出 `area` 的裁掉
    fn text(&self, area: RECT, text: &str, font: &Font, color: u32, centered: bool) {
        let line: Vec<u16> = text.encode_utf16().collect();
        // 空字串的切片指標是懸空的，DrawTextW 長度 0 照樣會去讀它（實測直接 AccessViolation）
        if line.is_empty() { return; }
        unsafe {
            let previous = SelectObject(self.dc, font.0.into());
            SetTextColor(self.dc, rgb(color));
            let mut area = area;
            let format = DT_SINGLELINE | DT_NOPREFIX | DT_VCENTER | DT_END_ELLIPSIS | if centered { DT_CENTER } else { DT_LEFT };
            let mut line = line;
            DrawTextW(self.dc, &mut line, &mut area, format);
            SelectObject(self.dc, previous);
        }
    }
    /// GDI 畫字會把 alpha 寫成 0；交出去前全部補成不透明
    fn finish(self) -> Thumb {
        unsafe {
            SelectObject(self.dc, self.old);
            let _ = DeleteDC(self.dc);
        }
        for px in self.pixels.chunks_exact_mut(4) { px[3] = 255; }
        (self.bitmap, WTSAT_RGB)
    }
}

struct Font(HFONT);
impl Font {
    fn new(face: &str, px: i32, weight: i32) -> Self {
        let face = wide(face);
        let font = unsafe {
            CreateFontW(-px.max(1), 0, 0, 0, weight, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                ANTIALIASED_QUALITY, (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32, PCWSTR(face.as_ptr()))
        };
        Font(font)
    }
}
impl Drop for Font {
    fn drop(&mut self) { unsafe { let _ = DeleteObject(self.0.into()); } }
}

fn area(left: i32, top: i32, right: i32, bottom: i32) -> RECT { RECT { left, top, right, bottom } }

/// 底下那條類別色帶，寫副檔名
fn badge(canvas: &Canvas, ext: &str, color: u32) {
    let height = (canvas.height / 6).max(6);
    let band = area(0, canvas.height - height, canvas.width, canvas.height);
    canvas.fill(band, color);
    if height >= 10 {
        let font = Font::new("Segoe UI Semibold", height * 3 / 5, FW_SEMIBOLD.0 as i32);
        canvas.text(band, &ext.to_uppercase(), &font, 0xffffff, true);
    }
}

fn decode(bytes: &[u8]) -> Option<String> {
    if bytes.iter().take(4096).filter(|&&b| b == 0).count() > 8 && !bytes.starts_with(&[0xff, 0xfe]) && !bytes.starts_with(&[0xfe, 0xff]) {
        return None; // 看起來是二進位
    }
    if let Some(rest) = bytes.strip_prefix(&[0xff, 0xfe]) {
        return Some(String::from_utf16_lossy(&rest.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<_>>()));
    }
    if let Some(rest) = bytes.strip_prefix(&[0xfe, 0xff]) {
        return Some(String::from_utf16_lossy(&rest.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect::<Vec<_>>()));
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    match std::str::from_utf8(bytes) {
        Ok(text) => Some(text.to_owned()),
        // 只是最後一個字被 32KB 切斷
        Err(error) if error.error_len().is_none() => Some(String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned()),
        Err(_) => ansi(bytes),
    }
}

/// 不是 UTF-8 就照系統語系（Big5 等）解
fn ansi(bytes: &[u8]) -> Option<String> {
    let flags = MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0);
    let len = unsafe { MultiByteToWideChar(CP_ACP, flags, bytes, None) };
    if len <= 0 { return None; }
    let mut buffer = vec![0u16; len as usize];
    unsafe { MultiByteToWideChar(CP_ACP, flags, bytes, Some(&mut buffer)) };
    Some(String::from_utf16_lossy(&buffer))
}

fn read_head(file: &Path) -> Option<String> {
    let mut bytes = Vec::new();
    std::fs::File::open(file).ok()?.take(READ_LIMIT).read_to_end(&mut bytes).ok()?;
    decode(&bytes)
}

fn clean(line: &str) -> String {
    line.replace('\t', "    ").chars().filter(|c| !c.is_control()).take(160).collect()
}

/// 文字檔：一張直式白紙，印出開頭幾行
pub fn text_page(file: &Path, ext: &str, group: Group, kind: &str, size: u32) -> Option<Thumb> {
    let text = read_head(file)?;
    let canvas = Canvas::new((size * 3 / 4).max(12), size)?;
    let (width, height) = (canvas.width, canvas.height);
    canvas.fill(area(0, 0, width, height), 0xd4d4d8);
    canvas.fill(area(1, 1, width - 1, height - 1), 0xffffff);
    let color = accent(group, kind);
    if size >= 48 {
        let px = (size as i32 / 20).max(5);
        let (line_height, margin) = (px * 5 / 4 + 1, (size as i32 / 14).max(3));
        let (latin, cjk) = (Font::new("Consolas", px, FW_NORMAL.0 as i32), Font::new("Microsoft JhengHei UI", px, FW_NORMAL.0 as i32));
        let bottom = height - height / 6 - margin / 2;
        let mut top = margin;
        for line in text.lines() {
            if top + line_height > bottom { break; }
            let line = clean(line);
            // Consolas 沒有中日韓字形，GDI 也不會自己換字型：有非 ASCII 字就整行改用正黑體
            let font = if line.is_ascii() { &latin } else { &cjk };
            canvas.text(area(margin, top, width - margin, top + line_height), &line, font, 0x27272a, false);
            top += line_height;
        }
    }
    badge(&canvas, ext, color);
    Some(canvas.finish())
}

/// 沒有內容可畫：類別色方塊＋大字副檔名
pub fn card(ext: &str, group: Group, kind: &str, size: u32) -> Option<Thumb> {
    let canvas = Canvas::new(size, size)?;
    let side = canvas.width;
    canvas.fill(area(0, 0, side, side), accent(group, kind));
    let symbol = match group { Group::Audio => "♪", Group::Video => "▶", Group::Image => "▣", Group::Text => "" };
    if size >= 32 && !symbol.is_empty() {
        let font = Font::new("Segoe UI Symbol", side * 2 / 5, FW_NORMAL.0 as i32);
        canvas.text(area(0, side / 10, side, side * 3 / 5), symbol, &font, 0xffffff, true);
    }
    let label = ext.to_uppercase();
    let px = (side * 2 / 9).min(side * 9 / 5 / (label.chars().count() as i32).max(1));
    let font = Font::new("Segoe UI Semibold", px.max(6), FW_SEMIBOLD.0 as i32);
    let top = if symbol.is_empty() || size < 32 { 0 } else { side * 3 / 5 };
    let bottom = if top == 0 { side } else { side * 9 / 10 };
    canvas.text(area(0, top, side, bottom), &label, &font, 0xffffff, true);
    Some(canvas.finish())
}
