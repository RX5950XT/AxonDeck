#![cfg(windows)]

use std::os::windows::fs::MetadataExt;

use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::{DeleteObject, HBITMAP, HGDIOBJ};
use windows::Win32::System::Registry::{
    HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, KEY_READ, RRF_RT_REG_SZ, RegCloseKey,
    RegGetValueW, RegOpenKeyExW, RegQueryInfoKeyW,
};
use windows::Win32::UI::Shell::{
    ASSOCF, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCF_NOTRUNCATE, ASSOCSTR_APPID, ASSOCSTR_COMMAND,
    ASSOCSTR_DELEGATEEXECUTE, AssocQueryStringW, IShellItemImageFactory,
    SHCreateItemFromParsingName, SIIGBF, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
    SIIGBF_INCACHEONLY, SIIGBF_RESIZETOFIT, SIIGBF_THUMBNAILONLY,
};
use windows::core::{HSTRING, PCWSTR, PWSTR};

use crate::pixels::{self, Bgra};

pub const DEFAULT_SIZE: i32 = 96;
pub const MIN_SIZE: i32 = 16;
pub const MAX_SIZE: i32 = 512;

const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

pub fn clamp_size(size: i32) -> i32 {
    if size < MIN_SIZE {
        DEFAULT_SIZE
    } else if size > MAX_SIZE {
        MAX_SIZE
    } else {
        size
    }
}

fn take(hbmp: HBITMAP, pending: bool) -> Option<Bgra> {
    if hbmp.0.is_null() {
        return None;
    }
    let mut img = pixels::from_bitmap(hbmp);
    unsafe {
        let _ = DeleteObject(HGDIOBJ(hbmp.0));
    }
    if let Some(ref mut b) = img {
        b.pending = pending;
    }
    img
}

fn ask(factory: &IShellItemImageFactory, sz: SIZE, flags: SIIGBF) -> Option<HBITMAP> {
    match unsafe { factory.GetImage(sz, flags) } {
        Ok(hbmp) if !hbmp.0.is_null() => Some(hbmp),
        Ok(_) | Err(_) => None,
    }
}

pub fn of(path: &str, size: i32, icon_only: bool) -> Option<Bgra> {
    if path.is_empty() {
        return None;
    }
    let edge = clamp_size(size);
    let wide = HSTRING::from(path);
    let factory: IShellItemImageFactory =
        unsafe { SHCreateItemFromParsingName(&wide, None).ok()? };
    let sz = SIZE { cx: edge, cy: edge };
    if icon_only {
        return ask(&factory, sz, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK)
            .and_then(|h| take(h, false));
    }
    let probe = SIIGBF_RESIZETOFIT | SIIGBF_BIGGERSIZEOK | SIIGBF_THUMBNAILONLY | SIIGBF_INCACHEONLY;
    if let Some(real) = ask(&factory, sz, probe) {
        return take(real, false);
    }
    let shown = match ask(&factory, sz, SIIGBF_RESIZETOFIT | SIIGBF_BIGGERSIZEOK) {
        Some(h) => h,
        None => {
            let icon = ask(&factory, sz, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK)?;
            return take(icon, true);
        }
    };
    if let Some(real) = ask(&factory, sz, probe) {
        unsafe {
            let _ = DeleteObject(HGDIOBJ(shown.0));
        }
        return take(real, false);
    }
    take(shown, true)
}

pub fn association_of(ext: &str) -> &'static str {
    if ext.is_empty() || !ext.starts_with('.') {
        return "none";
    }
    if has_command(ext) {
        return "default";
    }
    let file_exts = format!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{ext}");
    let own_prog = reg_default_string(HKEY_CLASSES_ROOT, ext);
    let choice_prog = reg_string(HKEY_CURRENT_USER, &format!(r"{file_exts}\UserChoice"), "ProgId");
    if own_prog.as_deref().is_some_and(is_handled_class)
        || choice_prog.as_deref().is_some_and(is_handled_class)
    {
        return "default";
    }
    let listed = reg_value_count(HKEY_CLASSES_ROOT, &format!(r"{ext}\OpenWithProgids"));
    let mine = reg_value_count(HKEY_CURRENT_USER, &format!(r"{file_exts}\OpenWithProgids"));
    if listed + mine > 0 { "choices" } else { "none" }
}

fn has_command(ext: &str) -> bool {
    let wide = HSTRING::from(ext);
    let flags = ASSOCF(ASSOCF_NOTRUNCATE.0 | ASSOCF_INIT_IGNOREUNKNOWN.0);
    for kind in [ASSOCSTR_COMMAND, ASSOCSTR_DELEGATEEXECUTE, ASSOCSTR_APPID] {
        let mut buf = [0u16; 2048];
        let mut len = buf.len() as u32;
        let hr = unsafe {
            AssocQueryStringW(
                flags,
                kind,
                PCWSTR(wide.as_ptr()),
                PCWSTR::null(),
                Some(PWSTR(buf.as_mut_ptr())),
                &mut len,
            )
        };
        if hr.is_ok() && len > 1 {
            let n = (len as usize).saturating_sub(1).min(buf.len());
            let s = String::from_utf16_lossy(&buf[..n]);
            if !s.is_empty() && !s.to_ascii_lowercase().contains("openwith.exe") {
                return true;
            }
        }
    }
    false
}

fn is_handled_class(prog_id: &str) -> bool {
    if prog_id.is_empty() {
        return false;
    }
    if reg_value_exists(HKEY_CLASSES_ROOT, prog_id, "IsShortcut") {
        return true;
    }
    reg_subkey_count(HKEY_CLASSES_ROOT, &format!(r"{prog_id}\shell")) > 0
        || reg_subkey_count(HKEY_CLASSES_ROOT, &format!(r"{prog_id}\ShellEx\ContextMenuHandlers")) > 0
}

fn reg_default_string(root: HKEY, subkey: &str) -> Option<String> {
    reg_string(root, subkey, "")
}

fn reg_string(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
    let sub = HSTRING::from(subkey);
    let val = if value_name.is_empty() { None } else { Some(HSTRING::from(value_name)) };
    let val_ptr = val.as_ref().map_or(PCWSTR::null(), |s| PCWSTR(s.as_ptr()));
    let mut buf = [0u16; 512];
    let mut cb = (buf.len() * 2) as u32;
    let st = unsafe {
        RegGetValueW(
            root,
            PCWSTR(sub.as_ptr()),
            val_ptr,
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut cb),
        )
    };
    if st.is_err() || cb < 2 {
        return None;
    }
    let n = ((cb as usize) / 2).saturating_sub(1);
    Some(String::from_utf16_lossy(&buf[..n]))
}

fn reg_value_exists(root: HKEY, subkey: &str, value_name: &str) -> bool {
    let sub = HSTRING::from(subkey);
    let val = HSTRING::from(value_name);
    let mut cb = 0u32;
    unsafe {
        RegGetValueW(
            root,
            PCWSTR(sub.as_ptr()),
            PCWSTR(val.as_ptr()),
            windows::Win32::System::Registry::RRF_RT_ANY,
            None,
            None,
            Some(&mut cb),
        )
        .is_ok()
    }
}

fn reg_counts(root: HKEY, subkey: &str) -> (u32, u32) {
    let sub = HSTRING::from(subkey);
    let mut hkey = HKEY::default();
    if unsafe { RegOpenKeyExW(root, PCWSTR(sub.as_ptr()), Some(0), KEY_READ, &mut hkey) }.is_err() {
        return (0, 0);
    }
    let mut subkeys = 0u32;
    let mut values = 0u32;
    let _ = unsafe {
        RegQueryInfoKeyW(
            hkey,
            None,
            None,
            None,
            Some(&mut subkeys),
            None,
            None,
            Some(&mut values),
            None,
            None,
            None,
            None,
        )
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    (subkeys, values)
}

fn reg_subkey_count(root: HKEY, subkey: &str) -> u32 {
    reg_counts(root, subkey).0
}

fn reg_value_count(root: HKEY, subkey: &str) -> u32 {
    reg_counts(root, subkey).1
}

/// 資料夾預覽內容（最多掃 64 項、回 2 個可見子項）。
pub fn folder_entries(path: &str) -> (Vec<serde_json::Value>, bool) {
    let mut out = Vec::new();
    let Ok(read) = std::fs::read_dir(path) else {
        return (out, true);
    };
    let mut scanned = 0usize;
    for entry in read.flatten() {
        if scanned >= 64 || out.len() >= 2 {
            break;
        }
        scanned += 1;
        let Ok(meta) = entry.metadata() else { continue };
        let attrs = meta.file_attributes();
        if (attrs & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 {
            continue;
        }
        out.push(serde_json::json!({
            "name": entry.file_name().to_string_lossy(),
            "dir": (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0,
        }));
    }
    (out, false)
}
