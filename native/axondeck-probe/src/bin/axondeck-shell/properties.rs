#![cfg(windows)]

use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::UI::Shell::PropertiesSystem::{
    GPS_BESTEFFORT, IPropertyStore, PDFF_DEFAULT, PSFormatForDisplayAlloc, PSGetPropertyKeyFromName,
    SHGetPropertyStoreFromParsingName,
};
use windows::Win32::Foundation::PROPERTYKEY;
use windows::core::{HSTRING, PCWSTR};

const MAX_NAMES: usize = 96;

/// 讀取 Windows 屬性系統指定屬性，以系統格式輸出（對齊 Properties.cs）。
pub fn props_of(path: &str, names: &[String]) -> serde_json::Value {
    let mut props = Vec::new();
    if path.is_empty() || names.is_empty() {
        return serde_json::json!({ "props": props });
    }
    let wide_path = HSTRING::from(path);
    let store: Option<IPropertyStore> = unsafe {
        SHGetPropertyStoreFromParsingName(&wide_path, None, GPS_BESTEFFORT).ok()
    };
    let Some(store) = store else {
        return serde_json::json!({ "props": props });
    };
    for name in names.iter().take(MAX_NAMES) {
        if name.is_empty() {
            continue;
        }
        let wide_name = HSTRING::from(name.as_str());
        let mut key = PROPERTYKEY::default();
        if unsafe { PSGetPropertyKeyFromName(PCWSTR(wide_name.as_ptr()), &mut key) }.is_err() {
            continue;
        }
        let Ok(val) = (unsafe { store.GetValue(&key) }) else {
            continue;
        };
        if val.is_empty() {
            continue;
        }
        let Ok(pwstr) = (unsafe { PSFormatForDisplayAlloc(&key, &val, PDFF_DEFAULT) }) else {
            continue;
        };
        if pwstr.is_null() {
            continue;
        }
        let shown = unsafe { pwstr.to_string().unwrap_or_default() };
        unsafe { CoTaskMemFree(Some(pwstr.0.cast())) };
        if !shown.trim().is_empty() {
            props.push(serde_json::json!({ "name": name, "value": shown }));
        }
    }
    serde_json::json!({ "props": props })
}
