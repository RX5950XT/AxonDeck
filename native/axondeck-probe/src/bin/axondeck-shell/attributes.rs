#![cfg(windows)]

use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::time::UNIX_EPOCH;

const MAX_ATTR_ENTRIES: usize = 2000;
const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;

/// 一層資料夾裡每個名字的 Hidden／System 旗標（對齊 Attributes.cs）。
pub fn attrs_of(dir: &str) -> serde_json::Value {
    let mut items = Vec::new();
    if !dir.is_empty() {
        if let Ok(read) = std::fs::read_dir(dir) {
            for entry in read.flatten().take(MAX_ATTR_ENTRIES) {
                let Ok(meta) = entry.metadata() else { continue };
                let attrs = meta.file_attributes();
                items.push(serde_json::json!({
                    "name": entry.file_name().to_string_lossy(),
                    "hidden": (attrs & FILE_ATTRIBUTE_HIDDEN) != 0,
                    "system": (attrs & FILE_ATTRIBUTE_SYSTEM) != 0,
                }));
            }
        }
    }
    serde_json::json!({ "items": items })
}

/// 常駐程序內直接列目錄（免每次 spawn axondeck-probe），格式與 `axondeck-probe list-dir` 完全一致。
pub fn list_dir(dir_str: &str) -> Result<serde_json::Value, &'static str> {
    let dir = Path::new(dir_str);
    let read = std::fs::read_dir(dir).map_err(|_| "READ_FAILED")?;
    let mut rows = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = entry.metadata().ok();
        let link = meta.as_ref().is_some_and(|m| m.file_type().is_symlink());
        let dir_flag = if link {
            std::fs::metadata(dir.join(&name)).is_ok_and(|m| m.is_dir())
        } else {
            meta.as_ref().is_some_and(|m| m.is_dir())
        };
        let size = if dir_flag { 0 } else { meta.as_ref().map_or(0, |m| m.len()) };
        let mtime_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0.0, |d| d.as_secs_f64() * 1000.0);
        let hidden = meta.as_ref().is_some_and(|m| (m.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0);
        rows.push(serde_json::json!({
            "name": name,
            "dir": dir_flag,
            "link": link,
            "size": size,
            "mtimeMs": mtime_ms,
            "hidden": hidden,
        }));
    }
    Ok(serde_json::json!({ "entries": rows }))
}
