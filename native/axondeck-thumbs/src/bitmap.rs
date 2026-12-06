//! 32 位元 DIB 與 WIC 讀檔：縮圖最後一律交出 HBITMAP。
use std::path::Path;
use windows::core::PCWSTR;
use windows::Win32::Foundation::GENERIC_READ;
use windows::Win32::Graphics::Gdi::{CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP};
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Shell::{WTSAT_ARGB, WTSAT_RGB, WTS_ALPHATYPE};

pub type Thumb = (HBITMAP, WTS_ALPHATYPE);

pub fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

/// 由上而下排列的 BGRA；回傳的切片在 HBITMAP 刪掉前都有效
pub fn dib(width: u32, height: u32) -> Option<(HBITMAP, &'static mut [u8])> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bitmap = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) }.ok()?;
    if bits.is_null() {
        unsafe { let _ = DeleteObject(bitmap.into()); }
        return None;
    }
    let len = width as usize * height as usize * 4;
    Some((bitmap, unsafe { std::slice::from_raw_parts_mut(bits.cast::<u8>(), len) }))
}

/// 用 WIC 讀 jpg／png（mpv、magick 的輸出），轉成 BGRA
pub fn load(file: &Path) -> Option<Thumb> {
    unsafe {
        let factory: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER).ok()?;
        let name = wide(&file.to_string_lossy());
        let decoder = factory.CreateDecoderFromFilename(PCWSTR(name.as_ptr()), None, GENERIC_READ, WICDecodeMetadataCacheOnDemand).ok()?;
        let frame = decoder.GetFrame(0).ok()?;
        let converter = factory.CreateFormatConverter().ok()?;
        converter.Initialize(&frame, &GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, None, 0.0, WICBitmapPaletteTypeCustom).ok()?;
        let (mut width, mut height) = (0, 0);
        converter.GetSize(&mut width, &mut height).ok()?;
        if width == 0 || height == 0 || width > 4096 || height > 4096 { return None; }
        let (bitmap, pixels) = dib(width, height)?;
        if converter.CopyPixels(std::ptr::null(), width * 4, pixels).is_err() {
            let _ = DeleteObject(bitmap.into());
            return None;
        }
        let alpha = if pixels.chunks_exact(4).any(|px| px[3] != 255) { WTSAT_ARGB } else { WTSAT_RGB };
        Some((bitmap, alpha))
    }
}
