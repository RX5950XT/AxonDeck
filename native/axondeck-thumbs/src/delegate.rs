//! 掛在 AxonDeck 的 ProgID 上會蓋過 Windows 原本的縮圖器（jpg、mp4、mp3 封面…），
//! 所以先照 Windows 自己的順序找原本那一個交給它做：`.ext` → `SystemFileAssociations\.ext` →
//! `SystemFileAssociations\<PerceivedType>`（2026-12 對過 76 種格式，跟 AssocQueryString 一致）。
use crate::bitmap::{wide, Thumb};
use windows::core::{Interface, GUID, PCWSTR};
use windows::Win32::Graphics::Gdi::HBITMAP;
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER, STGM_READ, STGM_SHARE_DENY_NONE};
use windows::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CLASSES_ROOT, RRF_RT_REG_SZ};
use windows::Win32::UI::Shell::PropertiesSystem::{IInitializeWithFile, IInitializeWithStream};
use windows::Win32::UI::Shell::*;

const THUMBNAIL_HANDLER: &str = "{e357fccd-a995-4576-b01f-234630154e96}";

pub fn read_string(root: HKEY, key: &str, name: Option<&str>) -> Option<String> {
    let key = wide(key);
    let name = name.map(wide);
    let name_ptr = name.as_ref().map_or(PCWSTR::null(), |name| PCWSTR(name.as_ptr()));
    let mut buffer = [0u16; 1024];
    let mut bytes = size_of_val(&buffer) as u32;
    let result = unsafe {
        RegGetValueW(root, PCWSTR(key.as_ptr()), name_ptr, RRF_RT_REG_SZ, None, Some(buffer.as_mut_ptr().cast()), Some(&mut bytes))
    };
    if result.is_err() { return None; }
    let text = String::from_utf16_lossy(&buffer[..buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len())]);
    (!text.is_empty()).then_some(text)
}

fn system_clsid(ext: &str, own: &GUID) -> Option<GUID> {
    let dotted = format!(".{ext}");
    let mut places = vec![dotted.clone(), format!("SystemFileAssociations\\{dotted}")];
    if let Some(perceived) = read_string(HKEY_CLASSES_ROOT, &dotted, Some("PerceivedType")) {
        places.push(format!("SystemFileAssociations\\{perceived}"));
    }
    let value = places.iter().find_map(|place| read_string(HKEY_CLASSES_ROOT, &format!("{place}\\ShellEx\\{THUMBNAIL_HANDLER}"), None))?;
    let clsid = GUID::try_from(value.trim().trim_start_matches('{').trim_end_matches('}')).ok()?;
    (clsid != *own).then_some(clsid)
}

/// 照對方支援的方式初始化：項目 → 路徑 → 資料流
fn initialize(provider: &IThumbnailProvider, path: &str) -> Option<()> {
    let name = wide(path);
    unsafe {
        if let Ok(init) = provider.cast::<IInitializeWithItem>() {
            let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(name.as_ptr()), None).ok()?;
            return init.Initialize(&item, STGM_READ.0).ok();
        }
        if let Ok(init) = provider.cast::<IInitializeWithFile>() {
            return init.Initialize(PCWSTR(name.as_ptr()), STGM_READ.0).ok();
        }
        let init = provider.cast::<IInitializeWithStream>().ok()?;
        let stream = SHCreateStreamOnFileEx(PCWSTR(name.as_ptr()), (STGM_READ | STGM_SHARE_DENY_NONE).0, 0, false, None).ok()?;
        init.Initialize(&stream, STGM_READ.0).ok()
    }
}

pub fn system_thumb(path: &str, ext: &str, size: u32, own: &GUID) -> Option<Thumb> {
    let clsid = system_clsid(ext, own)?;
    unsafe {
        let provider: IThumbnailProvider = CoCreateInstance(&clsid, None, CLSCTX_INPROC_SERVER).ok()?;
        initialize(&provider, path)?;
        let mut bitmap = HBITMAP::default();
        let mut alpha = WTSAT_UNKNOWN;
        provider.GetThumbnail(size, &mut bitmap, &mut alpha).ok()?;
        (!bitmap.is_invalid()).then_some((bitmap, alpha))
    }
}
