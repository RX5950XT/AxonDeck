#![cfg(windows)]

use std::cell::RefCell;
use std::path::Path;

use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CLSIDFromString, CoCreateInstance};
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ, RegCloseKey, RegEnumKeyExW, RegGetValueW,
    RegOpenKeyExW,
};
use windows::Win32::UI::Shell::{
    IShellIconOverlayIdentifier, SHDefExtractIconW, SHFILEINFOW, SHGFI_ADDOVERLAYS,
    SHGFI_ICON, SHGFI_LARGEICON, SHGFI_OVERLAYINDEX, SHGFI_SMALLICON, SHGFI_USEFILEATTRIBUTES,
    SHGetFileInfoW,
};
use windows::Win32::System::SystemServices::SFGAO_FOLDER;
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, HICON};
use windows::core::{HSTRING, PCWSTR};

use crate::pixels::{self, Bgra};

const ISIOI_ICONINDEX: u32 = 0x2;
const MAX_HANDLERS: usize = 15;
const OVERLAY_KEY: &str =
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers";

// 每條 STA 執行緒各自持有 COM 物件清單，不跨 STA 共享。
thread_local! {
    static HANDLERS: RefCell<Option<Vec<IShellIconOverlayIdentifier>>> = const { RefCell::new(None) };
}

fn with_handlers<R>(f: impl FnOnce(&[IShellIconOverlayIdentifier]) -> R) -> R {
    HANDLERS.with(|cell| {
        let mut slot = cell.borrow_mut();
        let list = slot.get_or_insert_with(load_handlers);
        f(list)
    })
}

fn load_handlers() -> Vec<IShellIconOverlayIdentifier> {
    let mut out = Vec::new();
    let subkey = HSTRING::from(OVERLAY_KEY);
    let mut root = HKEY::default();
    if unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, PCWSTR(subkey.as_ptr()), Some(0), KEY_READ, &mut root) }.is_err() {
        return out;
    }
    let mut names = Vec::new();
    let mut idx = 0u32;
    let mut buf = [0u16; 260];
    loop {
        let mut len = buf.len() as u32;
        let st = unsafe {
            RegEnumKeyExW(root, idx, Some(windows::core::PWSTR(buf.as_mut_ptr())), &mut len, None, None, None, None)
        };
        if st.is_err() {
            break;
        }
        names.push(String::from_utf16_lossy(&buf[..len as usize]));
        idx += 1;
    }
    names.sort_by_key(|a| a.to_lowercase());
    for name in names.into_iter().take(MAX_HANDLERS) {
        if let Some(handler) = create_handler(root, &name) {
            out.push(handler);
        }
    }
    unsafe {
        let _ = RegCloseKey(root);
    }
    out
}

fn create_handler(root: HKEY, name: &str) -> Option<IShellIconOverlayIdentifier> {
    let sub = HSTRING::from(name);
    let mut buf = [0u16; 128];
    let mut cb = (buf.len() * 2) as u32;
    let st = unsafe {
        RegGetValueW(
            root,
            PCWSTR(sub.as_ptr()),
            PCWSTR::null(),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut cb),
        )
    };
    if st.is_err() {
        return None;
    }
    let n = ((cb as usize) / 2).saturating_sub(1);
    let clsid_str = HSTRING::from(String::from_utf16_lossy(&buf[..n]).trim());
    let clsid = unsafe { CLSIDFromString(PCWSTR(clsid_str.as_ptr())).ok()? };
    unsafe { CoCreateInstance(&clsid, None, CLSCTX_INPROC_SERVER).ok() }
}

/// 回傳這個路徑的重疊槽位（1..=15），沒有就回 0。
pub fn index_of(path: &str) -> i32 {
    if path.is_empty() {
        return 0;
    }
    let wide = HSTRING::from(path);
    let mut info = SHFILEINFOW::default();
    let flags = SHGFI_ICON | SHGFI_OVERLAYINDEX | SHGFI_SMALLICON;
    let res = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            FILE_FLAGS_AND_ATTRIBUTES(0),
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            flags,
        )
    };
    if res == 0 {
        return 0;
    }
    if !info.hIcon.0.is_null() {
        unsafe {
            let _ = DestroyIcon(info.hIcon);
        }
    }
    let slot = (info.iIcon >> 24) & 0xFF;
    if slot <= 15 { slot } else { 0 }
}

pub fn badge_of(path: &str, is_dir: bool, size: i32) -> Option<Bgra> {
    if index_of(path) == 0 {
        return None;
    }
    let wide = HSTRING::from(path);
    let attrib = if is_dir { SFGAO_FOLDER.0 } else { 0 };
    with_handlers(|handlers| {
        let mut best: Option<&IShellIconOverlayIdentifier> = None;
        let mut best_prio = i32::MAX;
        for h in handlers {
            let ok = unsafe { h.IsMemberOf(PCWSTR(wide.as_ptr()), attrib) };
            if ok.is_err() {
                continue;
            }
            let prio = unsafe { h.GetPriority().unwrap_or(100) };
            if prio < best_prio {
                best = Some(h);
                best_prio = prio;
            }
        }
        best.and_then(|h| extract_overlay(h, size))
    })
}

fn extract_overlay(handler: &IShellIconOverlayIdentifier, size: i32) -> Option<Bgra> {
    let mut buf = [0u16; 520];
    let mut index = 0i32;
    let mut flags = 0u32;
    unsafe { handler.GetOverlayInfo(&mut buf, &mut index, &mut flags).ok()? };
    let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let file = String::from_utf16_lossy(&buf[..nul]);
    if file.is_empty() {
        return None;
    }
    if (flags & ISIOI_ICONINDEX) == 0 {
        index = 0;
    }
    extract_icon_size(&file, index, size.clamp(16, 256) as u32)
}

pub fn extract_file(file: &str, index: i32) -> Option<Bgra> {
    if file.is_empty() || !Path::new(file).exists() {
        return None;
    }
    extract_icon_size(file, index, 48)
}

fn extract_icon_size(file: &str, index: i32, size: u32) -> Option<Bgra> {
    let wide = HSTRING::from(file);
    let mut large = HICON::default();
    let mut small = HICON::default();
    let hr = unsafe {
        SHDefExtractIconW(
            PCWSTR(wide.as_ptr()),
            index,
            0,
            Some(&mut large),
            Some(&mut small),
            size | (16u32 << 16),
        )
    };
    if !small.0.is_null() {
        unsafe {
            let _ = DestroyIcon(small);
        }
    }
    if hr.is_err() || large.0.is_null() {
        if !large.0.is_null() {
            unsafe {
                let _ = DestroyIcon(large);
            }
        }
        return None;
    }
    let img = pixels::from_icon(large);
    unsafe {
        let _ = DestroyIcon(large);
    }
    img
}

/// 這個路徑在檔案總管裡實際長的樣子（32x32，可選含疊上去的同步標記）。
pub fn icon_of(path: &str, generic: bool, overlays: bool) -> Option<Bgra> {
    if path.is_empty() {
        return None;
    }
    let wide = HSTRING::from(path);
    let mut info = SHFILEINFOW::default();
    let flags = if generic {
        SHGFI_ICON | SHGFI_LARGEICON | SHGFI_USEFILEATTRIBUTES
    } else if overlays {
        SHGFI_ICON | SHGFI_LARGEICON | SHGFI_ADDOVERLAYS
    } else {
        SHGFI_ICON | SHGFI_LARGEICON
    };
    let attr = FILE_FLAGS_AND_ATTRIBUTES(if generic { 0x80 } else { 0 });
    let res = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            attr,
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            flags,
        )
    };
    if res == 0 || info.hIcon.0.is_null() {
        return None;
    }
    let img = pixels::from_icon(info.hIcon);
    unsafe {
        let _ = DestroyIcon(info.hIcon);
    }
    img
}
