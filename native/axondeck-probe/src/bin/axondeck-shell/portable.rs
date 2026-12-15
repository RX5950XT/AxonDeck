#![cfg(windows)]

use windows::Win32::Foundation::{HWND, PROPERTYKEY};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, CoTaskMemFree};
use windows::Win32::System::SystemServices::{
    SFGAO_FILESYSTEM, SFGAO_FLAGS, SFGAO_FOLDER, SFGAO_STREAM,
};
use windows::Win32::UI::Shell::{
    BHID_EnumItems, FILEOPERATION_FLAGS, FOF_NOCONFIRMATION, FOF_NOCONFIRMMKDIR, FOF_NOERRORUI,
    FOF_SILENT, FileOperation, IEnumShellItems, IFileOperation, IShellItem, IShellItem2,
    SHCreateItemFromParsingName, SIGDN, SIGDN_DESKTOPABSOLUTEPARSING, SIGDN_NORMALDISPLAY,
};
use windows::core::{GUID, HSTRING, Interface, PCWSTR};

const MAX_ITEMS: usize = 50_000;
const ERROR_CANCELLED_HR: i32 = 0x800704C7u32 as i32;

const PKEY_FILENAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x41CF5AE0_F75A_4806_BD87_59C7D9248EB9),
    pid: 100,
};
const PKEY_SIZE: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xB725F130_47EF_101A_A5F1_02608C9EEBAC),
    pid: 12,
};
const PKEY_DATE_MODIFIED: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xB725F130_47EF_101A_A5F1_02608C9EEBAC),
    pid: 14,
};
const PKEY_ITEM_TYPE_TEXT: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xB725F130_47EF_101A_A5F1_02608C9EEBAC),
    pid: 4,
};

pub fn devices() -> Result<serde_json::Value, &'static str> {
    let computer = from_parsing("::{20D04FE0-3AEA-1069-A2D8-08002B30309D}")?;
    let mut items = Vec::new();
    for child in children(&computer)? {
        let attrs = unsafe { child.GetAttributes(SFGAO_FILESYSTEM).unwrap_or(SFGAO_FLAGS(0)) };
        let name = display(&child, SIGDN_NORMALDISPLAY).unwrap_or_default();
        let path = display(&child, SIGDN_DESKTOPABSOLUTEPARSING).unwrap_or_default();
        let kind = get_string_prop(&child, &PKEY_ITEM_TYPE_TEXT).unwrap_or_default();
        items.push(serde_json::json!({
            "name": name,
            "path": path,
            "type": kind,
            "fs": (attrs & SFGAO_FILESYSTEM).0 != 0,
        }));
    }
    Ok(serde_json::json!({ "items": items }))
}

pub fn list(root: &serde_json::Value) -> Result<serde_json::Value, &'static str> {
    let at = root.get("at").ok_or("BAD_ARGS")?;
    let folder = resolve(at)?;
    let mut items = Vec::new();
    for child in children(&folder)?.into_iter().take(MAX_ITEMS) {
        let attrs = unsafe {
            child
                .GetAttributes(SFGAO_FOLDER | SFGAO_STREAM)
                .unwrap_or(SFGAO_FLAGS(0))
        };
        let dir = (attrs & SFGAO_FOLDER).0 != 0 && (attrs & SFGAO_STREAM).0 == 0;
        let mut obj = serde_json::Map::new();
        obj.insert("name".into(), serde_json::json!(name_of(&child)));
        obj.insert(
            "parse".into(),
            serde_json::json!(display(&child, SIGDN_DESKTOPABSOLUTEPARSING).unwrap_or_default()),
        );
        obj.insert("dir".into(), serde_json::json!(dir));
        if !dir {
            if let Ok(size) = unsafe { child.GetUInt64(&PKEY_SIZE) } {
                obj.insert("size".into(), serde_json::json!(size));
            }
        }
        if let Ok(ft) = unsafe { child.GetFileTime(&PKEY_DATE_MODIFIED) } {
            let raw = ((ft.dwHighDateTime as i64) << 32) | (ft.dwLowDateTime as u32 as i64);
            if raw > 0 {
                obj.insert("mtimeMs".into(), serde_json::json!((raw - 116_444_736_000_000_000i64) / 10_000));
            }
        }
        items.push(serde_json::Value::Object(obj));
    }
    Ok(serde_json::json!({ "items": items }))
}

pub fn copy(root: &serde_json::Value) -> Result<serde_json::Value, &'static str> {
    let dest = resolve(root.get("to").ok_or("BAD_ARGS")?)?;
    let dest_base: IShellItem = dest.cast().map_err(|_| "SHELL_FAILED")?;
    let silent = root.get("silent").and_then(|v| v.as_bool()).unwrap_or(false);
    let flags = if silent {
        FOF_SILENT | FOF_NOCONFIRMATION | FOF_NOCONFIRMMKDIR | FOF_NOERRORUI
    } else {
        FOF_NOCONFIRMMKDIR
    };
    run_file_op(root, "from", flags, |op, item| unsafe {
        op.CopyItem(item, &dest_base, PCWSTR::null(), None)
    })
}

pub fn delete(root: &serde_json::Value) -> Result<serde_json::Value, &'static str> {
    let flags = FOF_SILENT | FOF_NOCONFIRMATION | FOF_NOERRORUI;
    run_file_op(root, "items", flags, |op, item| unsafe { op.DeleteItem(item, None) })
}

fn run_file_op(
    root: &serde_json::Value,
    list_name: &str,
    flags: FILEOPERATION_FLAGS,
    mut queue: impl FnMut(&IFileOperation, &IShellItem) -> windows::core::Result<()>,
) -> Result<serde_json::Value, &'static str> {
    let op: IFileOperation =
        unsafe { CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER).map_err(|_| "SHELL_FAILED")? };
    unsafe { op.SetOperationFlags(flags).map_err(|_| "SHELL_FAILED")? };
    if let Some(hwnd_val) = root.get("hwnd").and_then(|v| v.as_str()).and_then(|s| s.parse::<isize>().ok()) {
        if hwnd_val != 0 {
            let _ = unsafe { op.SetOwnerWindow(HWND(hwnd_val as *mut _)) };
        }
    }
    let arr = root.get(list_name).and_then(|v| v.as_array()).ok_or("BAD_ARGS")?;
    let mut queued = 0usize;
    for at in arr.iter().take(500) {
        let item2 = resolve(at)?;
        let item: IShellItem = item2.cast().map_err(|_| "SHELL_FAILED")?;
        queue(&op, &item).map_err(|_| "SHELL_FAILED")?;
        queued += 1;
    }
    if queued == 0 {
        return Err("SHELL_FAILED");
    }
    let res = unsafe { op.PerformOperations() };
    let aborted_flag = unsafe { op.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false) };
    match res {
        Ok(()) => Ok(serde_json::json!({ "aborted": aborted_flag })),
        Err(e) if e.code().0 == ERROR_CANCELLED_HR => Ok(serde_json::json!({ "aborted": true })),
        Err(_) => Err("SHELL_FAILED"),
    }
}

fn resolve(at: &serde_json::Value) -> Result<IShellItem2, &'static str> {
    if let Some(local) = at.get("path").and_then(|v| v.as_str()) {
        return from_parsing(local);
    }
    if let Some(parse) = at.get("parse").and_then(|v| v.as_str()) {
        if !parse.is_empty() {
            if let Ok(item) = from_parsing(parse) {
                return Ok(item);
            }
        }
    }
    let root_str = at.get("root").and_then(|v| v.as_str()).ok_or("BAD_ARGS")?;
    let mut item = from_parsing(root_str)?;
    if let Some(segs) = at.get("segs").and_then(|v| v.as_array()) {
        for seg in segs {
            let name = seg.as_str().unwrap_or("");
            item = find_child(&item, name)?;
        }
    }
    Ok(item)
}

fn find_child(parent: &IShellItem2, name: &str) -> Result<IShellItem2, &'static str> {
    let want = name.to_lowercase();
    for child in children(parent)? {
        if name_of(&child).to_lowercase() == want {
            return Ok(child);
        }
    }
    Err("NOT_FOUND")
}

fn children(folder: &IShellItem2) -> Result<Vec<IShellItem2>, &'static str> {
    let enumerator: IEnumShellItems =
        unsafe { folder.BindToHandler(None, &BHID_EnumItems).map_err(|_| "SHELL_FAILED")? };
    let mut out = Vec::new();
    loop {
        let mut slot = [None; 1];
        let mut fetched = 0u32;
        let hr = unsafe { enumerator.Next(&mut slot, Some(&mut fetched)) };
        if hr.is_err() || fetched == 0 {
            break;
        }
        if let Some(item) = slot[0].take() {
            if let Ok(item2) = item.cast::<IShellItem2>() {
                out.push(item2);
            }
        }
    }
    Ok(out)
}

fn from_parsing(name: &str) -> Result<IShellItem2, &'static str> {
    let wide = HSTRING::from(name);
    unsafe { SHCreateItemFromParsingName(&wide, None).map_err(|_| "SHELL_FAILED") }
}

fn name_of(item: &IShellItem2) -> String {
    if let Some(name) = get_string_prop(item, &PKEY_FILENAME) {
        if !name.is_empty() {
            return name;
        }
    }
    display(item, SIGDN_NORMALDISPLAY).unwrap_or_default()
}

fn get_string_prop(item: &IShellItem2, key: &PROPERTYKEY) -> Option<String> {
    let pwstr = unsafe { item.GetString(key).ok()? };
    if pwstr.is_null() {
        return None;
    }
    let val = unsafe { pwstr.to_string().ok() };
    unsafe { CoTaskMemFree(Some(pwstr.0.cast())) };
    val
}

fn display(item: &IShellItem2, kind: SIGDN) -> Option<String> {
    let pwstr = unsafe { item.GetDisplayName(kind).ok()? };
    if pwstr.is_null() {
        return None;
    }
    let val = unsafe { pwstr.to_string().ok() };
    unsafe { CoTaskMemFree(Some(pwstr.0.cast())) };
    val
}
