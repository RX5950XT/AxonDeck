//! 檔案總管縮圖（native/axondeck-thumbs）的登記：掛在每個 AxonDeck ProgID 的 ShellEx 上，
//! 不然關聯過來的格式在檔案總管只會顯示 App logo。
//!
//! 檔案總管載入 DLL 後會一直鎖著（DisableProcessIsolation＝直接載進 explorer.exe），放在安裝目錄
//! 更新就覆蓋不了。所以登記的是複製到資料夾、檔名帶內容雜湊的那一份；舊版本的拷貝等沒人鎖時再刪。
use crate::{engine, migration, registration::put};
use std::path::{Path, PathBuf};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};
use windows::Win32::System::Registry::*;
use crate::ui::wide;

/// 跟 native/axondeck-thumbs/src/lib.rs 的 CLSID_AXONDECK_THUMBS 同一個
pub const CLSID: &str = "{06B85D99-1D9F-435F-9753-C144247BCFD4}";
const THUMBNAIL_HANDLER: &str = "{e357fccd-a995-4576-b01f-234630154e96}";
const DLL: &str = "axondeck-thumbs.dll";
const PREFIX: &str = "axondeck-thumbs-";

fn clsid_key() -> String { format!("Software\\Classes\\CLSID\\{CLSID}") }

fn folder(machine: bool) -> Option<PathBuf> {
    let base = if machine { PathBuf::from(std::env::var_os("ProgramData")?).join(migration::DATA_DIR) } else { migration::data_dir()? };
    Some(base.join("thumbs"))
}

fn fnv64(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |hash, byte| (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3))
}

/// 刪掉 `keep` 以外的舊拷貝；被檔案總管鎖著的刪不掉就留到下次
fn sweep(dir: &Path, keep: Option<&Path>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for path in entries.flatten().map(|entry| entry.path()) {
        let ours = path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with(PREFIX));
        if ours && Some(path.as_path()) != keep { let _ = std::fs::remove_file(&path); }
    }
}

/// 回傳要登記的 DLL 路徑；安裝目錄沒有 DLL（沒跑 build:media）就不登記縮圖
fn install(machine: bool) -> Option<PathBuf> {
    let bytes = std::fs::read(engine::runtime().join(DLL)).ok()?;
    let dir = folder(machine)?;
    std::fs::create_dir_all(&dir).ok()?;
    let name = format!("{PREFIX}{:016x}", fnv64(&bytes));
    let target = dir.join(format!("{name}.dll"));
    if std::fs::metadata(&target).map(|meta| meta.len()).ok() != Some(bytes.len() as u64) {
        let partial = dir.join(format!("{name}.tmp"));
        std::fs::write(&partial, &bytes).ok()?;
        let _ = std::fs::remove_file(&target);
        std::fs::rename(&partial, &target).ok()?;
    }
    sweep(&dir, Some(&target));
    Some(target)
}

fn put_dword(root: HKEY, path: &str, name: &str, value: u32) -> windows::core::Result<()> {
    unsafe {
        let mut key = HKEY::default();
        RegCreateKeyExW(root, PCWSTR(wide(path).as_ptr()), None, None, REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut key, None).ok()?;
        let result = RegSetValueExW(key, PCWSTR(wide(name).as_ptr()), None, REG_DWORD, Some(&value.to_le_bytes())).ok();
        let _ = RegCloseKey(key);
        result
    }
}

/// 登記 COM 類別；回傳 false＝這次沒有縮圖 DLL，ProgID 就不要掛 ShellEx
pub fn register(root: HKEY, machine: bool) -> windows::core::Result<bool> {
    let Some(dll) = install(machine) else { return Ok(false) };
    let key = clsid_key();
    put(root, &key, "", "AxonDeck Thumbnail Provider")?;
    // DLL 被複製出去了，mpv／magick 在哪要另外告訴它
    put(root, &key, "MediaDir", &engine::runtime().display().to_string())?;
    put_dword(root, &key, "DisableProcessIsolation", 1)?;
    put(root, &format!("{key}\\InprocServer32"), "", &dll.display().to_string())?;
    put(root, &format!("{key}\\InprocServer32"), "ThreadingModel", "Apartment")?;
    Ok(true)
}

pub fn attach(root: HKEY, prog: &str) -> windows::core::Result<()> {
    put(root, &format!("Software\\Classes\\{prog}\\ShellEx\\{THUMBNAIL_HANDLER}"), "", CLSID)
}

/// 兩組關聯（媒體、編輯器）共用一個類別：最後一組解除登記時才拆
pub fn unregister(root: HKEY, machine: bool) -> windows::core::Result<()> {
    let result = unsafe { RegDeleteTreeW(root, PCWSTR(wide(&clsid_key()).as_ptr())) };
    if let Some(dir) = folder(machine) { sweep(&dir, None); }
    if result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND { return Ok(()); }
    result.ok()
}
