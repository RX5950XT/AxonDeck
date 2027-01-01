//! 改名只搬使用者狀態，不修改 Windows 的預設選擇。
use std::path::{Path, PathBuf};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_NO_MORE_ITEMS, WIN32_ERROR};
use windows::Win32::System::Registry::*;
use crate::ui::wide;

pub const DATA_KEY: &str = "Software\\AxonDeck\\Media";
pub const DATA_DIR: &str = "AxonDeck Media";
// 舊播放器的狀態及關聯備份必須搬過來；新值已存在時保留新值。
const LEGACY_DATA_KEY: &str = "Software\\VoiceInk\\Media";
// 舊資料夾包含原關聯備份與播放進度；改名失敗時繼續用它。
const LEGACY_DATA_DIR: &str = "VoiceInk Media";
// 舊開啟方式項目要清掉，避免顯示失效的 exe。
const LEGACY_APPLICATION: &str = "Software\\Classes\\Applications\\voiceink-media.exe";
// 舊 RegisteredApplications 值名要清掉，顯示名稱改用新名。
const LEGACY_REGISTERED_NAME: &str = "VoiceInk Media";
// 主 App 仍使用舊 userData，播放器從同一份設定讀取主題。
pub const LEGACY_APP_DIR: &str = "voiceink";

pub fn data_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|base| select_dir(Path::new(&base), |from, to| std::fs::rename(from, to)))
}

fn select_dir(base: &Path, rename: impl FnOnce(&Path, &Path) -> std::io::Result<()>) -> PathBuf {
    let current = base.join(DATA_DIR);
    let old = base.join(LEGACY_DATA_DIR);
    if !current.exists() && old.exists() && rename(&old, &current).is_err() { old } else { current }
}

// 登錄檔保留原值；資料夾搬過後，讀取時把備份檔路徑轉到新位置。
pub fn backup_file(file: &Path) -> PathBuf {
    if file.exists() { return file.to_owned(); }
    let Some(base) = std::env::var_os("LOCALAPPDATA") else { return file.to_owned() };
    relocated_backup(file, Path::new(&base))
}

fn relocated_backup(file: &Path, base: &Path) -> PathBuf {
    file.strip_prefix(base.join(LEGACY_DATA_DIR)).ok()
        .map(|rel| base.join(DATA_DIR).join(rel)).filter(|new| new.is_file()).unwrap_or_else(|| file.to_owned())
}

struct Key(HKEY);
impl Drop for Key { fn drop(&mut self) { unsafe { let _ = RegCloseKey(self.0); } } }

fn missing_ok(result: WIN32_ERROR) -> windows::core::Result<()> {
    if result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND { Ok(()) } else { result.ok() }
}

/// 保留所有值的型別（含 DWORD），只補缺少的值；全部寫成功才刪舊 key。
pub fn state(root: HKEY) -> windows::core::Result<()> {
    unsafe {
        let mut old = HKEY::default();
        let opened = RegOpenKeyExW(root, PCWSTR(wide(LEGACY_DATA_KEY).as_ptr()), None, KEY_READ, &mut old);
        if opened == ERROR_FILE_NOT_FOUND || opened == ERROR_PATH_NOT_FOUND { return Ok(()); }
        opened.ok()?;
        let old = Key(old);
        let mut new = HKEY::default();
        RegCreateKeyExW(root, PCWSTR(wide(DATA_KEY).as_ptr()), None, None, REG_OPTION_NON_VOLATILE,
            KEY_QUERY_VALUE | KEY_SET_VALUE, None, &mut new, None).ok()?;
        let new = Key(new);
        copy_values(old.0, new.0)?;
        drop(old);
        missing_ok(RegDeleteTreeW(root, PCWSTR(wide(LEGACY_DATA_KEY).as_ptr())))
    }
}

fn copy_values(old: HKEY, new: HKEY) -> windows::core::Result<()> {
    unsafe {
        let (mut max_name, mut max_data) = (0, 0);
        RegQueryInfoKeyW(old, None, None, None, None, None, None, None,
            Some(&mut max_name), Some(&mut max_data), None, None).ok()?;
        let mut name = vec![0u16; max_name as usize + 1];
        let mut data = vec![0u8; max_data as usize];
        for index in 0.. {
            let (mut chars, mut bytes, mut kind) = (name.len() as u32, data.len() as u32, 0);
            let result = RegEnumValueW(old, index, Some(PWSTR(name.as_mut_ptr())), &mut chars, None,
                Some(&mut kind), Some(data.as_mut_ptr()), Some(&mut bytes));
            if result == ERROR_NO_MORE_ITEMS { return Ok(()); }
            result.ok()?;
            name[chars as usize] = 0;
            let exists = RegQueryValueExW(new, PCWSTR(name.as_ptr()), None, None, None, None);
            if exists == ERROR_FILE_NOT_FOUND {
                RegSetValueExW(new, PCWSTR(name.as_ptr()), None, REG_VALUE_TYPE(kind), Some(&data[..bytes as usize])).ok()?;
            } else { exists.ok()?; }
        }
        unreachable!()
    }
}

pub fn cleanup(root: HKEY) -> windows::core::Result<()> {
    unsafe {
        missing_ok(RegDeleteTreeW(root, PCWSTR(wide(LEGACY_APPLICATION).as_ptr())))?;
        let mut key = HKEY::default();
        let result = RegOpenKeyExW(root, PCWSTR(wide("Software\\RegisteredApplications").as_ptr()), None, KEY_SET_VALUE, &mut key);
        if result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND { return Ok(()); }
        result.ok()?;
        let key = Key(key);
        missing_ok(RegDeleteValueW(key.0, PCWSTR(wide(LEGACY_REGISTERED_NAME).as_ptr())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::{collections::BTreeMap, fs};

    fn write(dir: &Path, files: &BTreeMap<String, String>) {
        for (name, text) in files {
            fs::create_dir_all(dir.join(name).parent().unwrap()).unwrap();
            fs::write(dir.join(name), text).unwrap();
        }
    }
    fn files() -> impl Strategy<Value = BTreeMap<String, String>> {
        prop::collection::btree_map("(backups/[a-c]/)?[a-d]\\.json", "[a-z中]{0,10}", 1..5)
    }
    fn text(root: HKEY, key: &str, name: &str) -> Option<String> {
        let mut text = [0u16; 64];
        let mut bytes = size_of_val(&text) as u32;
        unsafe {
            RegGetValueW(root, PCWSTR(wide(key).as_ptr()), PCWSTR(wide(name).as_ptr()), RRF_RT_REG_SZ, None, Some(text.as_mut_ptr().cast()), Some(&mut bytes))
        }.ok().ok()?;
        Some(String::from_utf16_lossy(&text[..text.iter().position(|&c| c == 0).unwrap()]))
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(16))]
        /// 改名搬家：搬得動就整包過去，搬不動就繼續用舊的，新的已經有了就兩邊都不碰
        #[test]
        fn moving_the_folder_loses_nothing(old in files(), new in prop::option::of(files()), locked: bool) {
            let base = std::env::temp_dir().join(format!("axondeck-media-move-{}", std::process::id()));
            write(&base.join(LEGACY_DATA_DIR), &old);
            if let Some(new) = &new { write(&base.join(DATA_DIR), new); }
            let used = select_dir(&base, |from, to| if locked { Err(std::io::ErrorKind::PermissionDenied.into()) } else { fs::rename(from, to) });
            let read = |dir: &Path, files: &BTreeMap<String, String>| files.iter().all(|(name, text)| fs::read_to_string(dir.join(name)).is_ok_and(|now| now == *text));
            let mine = read(&used, new.as_ref().unwrap_or(&old));
            let untouched = new.is_none() || read(&base.join(LEGACY_DATA_DIR), &old);
            // 舊紀錄寫著舊路徑：搬過之後還找得到那份備份
            let found = new.is_some() || old.iter().all(|(name, text)| fs::read_to_string(relocated_backup(&base.join(LEGACY_DATA_DIR).join(name), &base)).is_ok_and(|now| now == *text));
            fs::remove_dir_all(&base).unwrap();
            prop_assert!(mine && untouched && found);
            prop_assert_eq!(used, base.join(if new.is_none() && locked { LEGACY_DATA_DIR } else { DATA_DIR }));
        }

        /// 登錄檔搬家：新的有就留新的，沒有才補舊的；做幾次結果都一樣，別人的登記不動
        #[test]
        fn registry_values_move_without_overwriting(old in prop::collection::btree_map("[a-d]", "[a-z中]{1,10}", 1..4), new in prop::collection::btree_map("[a-d]", "[a-z中]{1,10}", 0..4)) {
            // 所有路徑都在這個測試自己的 key 底下，不碰真正的檔案關聯
            let test_path = wide(&format!("Software\\AxonDeckMediaMigrationTest-{}", std::process::id()));
            let mut root = HKEY::default();
            unsafe { RegCreateKeyExW(HKEY_CURRENT_USER, PCWSTR(test_path.as_ptr()), None, None, REG_OPTION_NON_VOLATILE, KEY_ALL_ACCESS, None, &mut root, None) }.ok().unwrap();
            let root = Key(root);
            const APPS: &str = "Software\\RegisteredApplications";
            for (name, value) in &old { crate::registration::put(root.0, LEGACY_DATA_KEY, name, value).unwrap(); }
            for (name, value) in &new { crate::registration::put(root.0, DATA_KEY, name, value).unwrap(); }
            for (key, name) in [(LEGACY_APPLICATION, "FriendlyAppName"), (APPS, LEGACY_REGISTERED_NAME), (APPS, DATA_DIR)] { crate::registration::put(root.0, key, name, "x").unwrap(); }
            for _ in 0..2 {
                state(root.0).unwrap();
                cleanup(root.0).unwrap();
            }
            let merged: BTreeMap<_, _> = old.iter().chain(&new).map(|(k, v)| (k.clone(), v.clone())).collect();
            let now: BTreeMap<_, _> = merged.keys().filter_map(|name| Some((name.clone(), text(root.0, DATA_KEY, name)?))).collect();
            let gone = old.keys().all(|name| text(root.0, LEGACY_DATA_KEY, name).is_none())
                && text(root.0, LEGACY_APPLICATION, "FriendlyAppName").is_none() && text(root.0, APPS, LEGACY_REGISTERED_NAME).is_none();
            let others = text(root.0, APPS, DATA_DIR);
            drop(root);
            unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(test_path.as_ptr())) }.ok().unwrap();
            prop_assert_eq!(now, merged);
            prop_assert!(gone);
            prop_assert_eq!(others.as_deref(), Some("x"));
        }
    }
}
