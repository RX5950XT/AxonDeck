//! AxonDeck 的檔案總管縮圖產生器（IThumbnailProvider，DisableProcessIsolation＝直接載進 explorer.exe）。
//! 掛在 AxonDeck 接管的每個 ProgID 上（`registration.rs`），順序：
//! 1. Windows 原本就做得出縮圖的格式交還給原本那個（`delegate.rs`）
//! 2. 影音圖片用內建 mpv／magick（`media.rs`）
//! 3. 文字檔畫內容頁、其餘畫類型卡（`render.rs`）
//! 任何一步失敗都只回錯誤碼；panic 用 catch_unwind 接住，不能讓檔案總管跟著掛掉。
#![allow(non_snake_case)]

mod bitmap;
mod delegate;
mod formats;
mod media;
mod render;

use formats::Group;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Mutex;
use windows::core::{implement, IUnknown, Interface, Ref, Result, BOOL, GUID, HRESULT, PCWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::HBITMAP;
use windows::Win32::System::Com::{CoTaskMemFree, IClassFactory, IClassFactory_Impl};
use windows::Win32::System::Registry::HKEY_CLASSES_ROOT;
use windows::Win32::UI::Shell::PropertiesSystem::{IInitializeWithFile, IInitializeWithFile_Impl};
use windows::Win32::UI::Shell::*;

/// 跟 registration.rs 的 THUMBS_CLSID 同一個
pub const CLSID_AXONDECK_THUMBS: GUID = GUID::from_u128(0x06B85D99_1D9F_435F_9753_C144247BCFD4);
const LARGEST: u32 = 1024;

static OBJECTS: AtomicI32 = AtomicI32::new(0);
static LOCKS: AtomicI32 = AtomicI32::new(0);

#[implement(IThumbnailProvider, IInitializeWithItem, IInitializeWithFile)]
struct Provider { path: Mutex<Option<String>> }

impl Provider {
    fn new() -> Self {
        OBJECTS.fetch_add(1, Ordering::SeqCst);
        Provider { path: Mutex::new(None) }
    }
    fn set_path(&self, path: String) -> Result<()> {
        let mut slot = self.path.lock().map_err(|_| windows::core::Error::from(E_UNEXPECTED))?;
        if slot.is_some() { return Err(HRESULT::from_win32(ERROR_ALREADY_INITIALIZED.0).into()); }
        *slot = Some(path);
        Ok(())
    }
}
impl Drop for Provider {
    fn drop(&mut self) { OBJECTS.fetch_sub(1, Ordering::SeqCst); }
}

impl IInitializeWithItem_Impl for Provider_Impl {
    fn Initialize(&self, item: Ref<IShellItem>, _mode: u32) -> Result<()> {
        let item = item.ok()?;
        let path = unsafe {
            let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
            let text = name.to_string();
            CoTaskMemFree(Some(name.0 as *const c_void));
            text.map_err(|_| windows::core::Error::from(E_INVALIDARG))?
        };
        self.set_path(path)
    }
}

impl IInitializeWithFile_Impl for Provider_Impl {
    fn Initialize(&self, path: &PCWSTR, _mode: u32) -> Result<()> {
        let path = unsafe { path.to_string() }.map_err(|_| windows::core::Error::from(E_INVALIDARG))?;
        self.set_path(path)
    }
}

impl IThumbnailProvider_Impl for Provider_Impl {
    fn GetThumbnail(&self, size: u32, bitmap: *mut HBITMAP, alpha: *mut WTS_ALPHATYPE) -> Result<()> {
        if bitmap.is_null() || alpha.is_null() { return Err(E_POINTER.into()); }
        let path = self.path.lock().ok().and_then(|slot| slot.clone()).ok_or(windows::core::Error::from(E_UNEXPECTED))?;
        let size = size.clamp(16, LARGEST);
        let thumb = std::panic::catch_unwind(|| make(&path, size)).ok().flatten().ok_or(windows::core::Error::from(E_FAIL))?;
        unsafe {
            *bitmap = thumb.0;
            *alpha = thumb.1;
        }
        Ok(())
    }
}

fn tools_dir() -> Option<PathBuf> {
    let key = format!("CLSID\\{{{CLSID_AXONDECK_THUMBS:?}}}");
    delegate::read_string(HKEY_CLASSES_ROOT, &key, Some("MediaDir")).map(PathBuf::from)
}

fn make(path: &str, size: u32) -> Option<bitmap::Thumb> {
    let file = Path::new(path);
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    let kind = formats::kind(&ext)?;
    if let Some(thumb) = delegate::system_thumb(path, &ext, size, &CLSID_AXONDECK_THUMBS) { return Some(thumb); }
    let drawn = match kind.group {
        Group::Text => render::text_page(file, &ext, kind.group, kind.name, size),
        group => tools_dir().and_then(|tools| media::thumb(&tools, group, &ext, file, size)),
    };
    drawn.or_else(|| render::card(&ext, kind.group, kind.name, size))
}

#[implement(IClassFactory)]
struct Factory;

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(&self, outer: Ref<IUnknown>, iid: *const GUID, object: *mut *mut c_void) -> Result<()> {
        if object.is_null() { return Err(E_POINTER.into()); }
        unsafe { *object = std::ptr::null_mut(); }
        if !outer.is_null() { return Err(CLASS_E_NOAGGREGATION.into()); }
        let provider: IUnknown = Provider::new().into();
        unsafe { provider.query(iid, object).ok() }
    }
    fn LockServer(&self, lock: BOOL) -> Result<()> {
        LOCKS.fetch_add(if lock.as_bool() { 1 } else { -1 }, Ordering::SeqCst);
        Ok(())
    }
}

#[no_mangle]
extern "system" fn DllGetClassObject(clsid: *const GUID, iid: *const GUID, object: *mut *mut c_void) -> HRESULT {
    if object.is_null() || clsid.is_null() || iid.is_null() { return E_POINTER; }
    unsafe { *object = std::ptr::null_mut(); }
    if unsafe { *clsid } != CLSID_AXONDECK_THUMBS { return CLASS_E_CLASSNOTAVAILABLE; }
    let factory: IClassFactory = Factory.into();
    unsafe { factory.query(iid, object) }
}

#[no_mangle]
extern "system" fn DllCanUnloadNow() -> HRESULT {
    if OBJECTS.load(Ordering::SeqCst) == 0 && LOCKS.load(Ordering::SeqCst) <= 0 { S_OK } else { S_FALSE }
}
