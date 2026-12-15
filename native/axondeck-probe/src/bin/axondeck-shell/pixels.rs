#![cfg(windows)]

use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, GetDIBits, GetObjectW, HBITMAP, HGDIOBJ,
};
use windows::Win32::UI::WindowsAndMessaging::{GetIconInfo, HICON, ICONINFO};

/// 一張 32bpp 的圖，位元組順序是 BGRA（跟 Windows DIB 一樣）。
pub struct Bgra {
    pub width: i32,
    pub height: i32,
    pub bytes: Vec<u8>,
    pub pending: bool,
}

impl Bgra {
    pub fn to_json(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        map.insert("w".into(), serde_json::json!(self.width));
        map.insert("h".into(), serde_json::json!(self.height));
        map.insert("bgra".into(), serde_json::json!(base64_encode(&self.bytes)));
        if self.pending {
            map.insert("pending".into(), serde_json::json!(true));
        }
        serde_json::Value::Object(map)
    }
}

/// 選單項目的 hbmpItem 可能不是點陣圖（HBMMENU_CALLBACK = -1，HBMMENU_* = 1..12）。
pub fn is_real_bitmap(hbmp: HBITMAP) -> bool {
    (hbmp.0 as isize) > 16
}

pub fn from_bitmap(hbmp: HBITMAP) -> Option<Bgra> {
    if hbmp.0.is_null() {
        return None;
    }
    let mut bm = BITMAP::default();
    let got = unsafe {
        GetObjectW(
            HGDIOBJ(hbmp.0),
            std::mem::size_of::<BITMAP>() as i32,
            Some((&mut bm as *mut BITMAP).cast()),
        )
    };
    if got == 0 {
        return None;
    }
    let w = bm.bmWidth;
    let h = bm.bmHeight.abs();
    if w <= 0 || h <= 0 || w > 512 || h > 512 {
        return None;
    }
    read_dib(hbmp, w, h)
}

pub fn from_icon(hicon: HICON) -> Option<Bgra> {
    if hicon.0.is_null() {
        return None;
    }
    let mut info = ICONINFO::default();
    unsafe { GetIconInfo(hicon, &mut info).ok()? };
    let result = (|| {
        let mut color = from_bitmap(info.hbmColor)?;
        if !has_alpha(&color.bytes) {
            apply_mask(&mut color, info.hbmMask);
        }
        Some(color)
    })();
    unsafe {
        if !info.hbmColor.0.is_null() {
            let _ = DeleteObject(HGDIOBJ(info.hbmColor.0));
        }
        if !info.hbmMask.0.is_null() {
            let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
        }
    }
    result
}

fn read_dib(hbmp: HBITMAP, width: i32, height: i32) -> Option<Bgra> {
    let mut bi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height, // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bytes = vec![0u8; (width as usize) * (height as usize) * 4];
    let dc = unsafe { CreateCompatibleDC(None) };
    if dc.0.is_null() {
        return None;
    }
    let lines = unsafe {
        GetDIBits(
            dc,
            hbmp,
            0,
            height as u32,
            Some(bytes.as_mut_ptr().cast()),
            &mut bi,
            DIB_RGB_COLORS,
        )
    };
    unsafe {
        let _ = DeleteDC(dc);
    }
    if lines == 0 {
        return None;
    }
    Some(Bgra { width, height, bytes, pending: false })
}

fn has_alpha(bytes: &[u8]) -> bool {
    bytes.chunks_exact(4).any(|px| px[3] != 0)
}

fn apply_mask(color: &mut Bgra, hbm_mask: HBITMAP) {
    let mask = if hbm_mask.0.is_null() { None } else { from_bitmap(hbm_mask) };
    for (i, px) in color.bytes.chunks_exact_mut(4).enumerate() {
        let off = i * 4;
        let clear = mask.as_ref().is_some_and(|m| off < m.bytes.len() && m.bytes[off] != 0);
        px[3] = if clear { 0 } else { 255 };
    }
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut chunks = input.chunks_exact(3);
    for c in chunks.by_ref() {
        let n = ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
    }
    let rem = chunks.remainder();
    if rem.len() == 1 {
        let n = (rem[0] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem.len() == 2 {
        let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}
