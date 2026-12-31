//! 列出一個資料夾的直接子項（名稱、大小、是不是資料夾）。`disktree.rs` 整碟掃描用。
//!
//! Windows 不走 `read_dir`：每層都給完整路徑，系統就得從磁碟根一段一段重找。這裡用
//! 「相對於上層 handle」開子資料夾，再一次拿 64KB 的項目。其他平台用標準函式庫。
//! symlink／junction 一律跳過；OneDrive 這類不改道的 reparse point 照算。
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::Arc;

pub struct Entry {
    pub name: OsString,
    pub dir: bool,
    pub len: u64,
}
pub enum Place {
    Root(PathBuf),
    Child(Arc<Handle>, OsString),
}
pub struct Listed {
    pub handle: Handle,
    pub items: Vec<Entry>,
    /// 有項目讀不到（其餘照給）
    pub failed: bool,
}
pub use os::{Handle, list};

#[cfg(windows)]
mod os {
    use super::{Entry, Listed, Place};
    use std::cell::RefCell;
    use std::ffi::{OsStr, OsString, c_void};
    use std::fs::{File, OpenOptions};
    use std::io::{Error, Result};
    use std::mem::offset_of;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows::Win32::Foundation::{ERROR_NO_MORE_FILES, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FULL_DIR_INFO,
        FileFullDirectoryInfo, GetFileInformationByHandleEx,
    };

    pub type Handle = File;
    const LIST_AND_SYNC: u32 = 0x0001 | 0x0010_0000;
    const SHARE_ALL: u32 = 7;
    const OBJ_CASE_INSENSITIVE: u32 = 0x40;
    const FILE_OPEN: u32 = 1;
    /// DIRECTORY_FILE | SYNCHRONOUS_IO_NONALERT | OPEN_FOR_BACKUP_INTENT
    const OPEN_DIR: u32 = 0x1 | 0x20 | 0x4000;
    /// symlink、junction 這類「其實是別的地方」的標記
    const NAME_SURROGATE: u32 = 0x2000_0000;
    const BUFFER_WORDS: usize = 64 * 1024 / 8;

    #[repr(C)]
    struct UnicodeString {
        len: u16,
        max: u16,
        ptr: *const u16,
    }
    #[repr(C)]
    struct ObjectAttributes {
        len: u32,
        root: *mut c_void,
        name: *const UnicodeString,
        attributes: u32,
        security: *const c_void,
        quality: *const c_void,
    }
    #[repr(C)]
    struct IoStatus {
        status: isize,
        info: usize,
    }
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtCreateFile(
            handle: *mut *mut c_void, access: u32, object: *const ObjectAttributes, io: *mut IoStatus,
            allocation: *const i64, attributes: u32, share: u32, disposition: u32, options: u32,
            ea: *const c_void, ea_len: u32,
        ) -> i32;
        fn RtlNtStatusToDosError(status: i32) -> u32;
    }

    thread_local! {
        /// u64 是為了 8 bytes 對齊（`FILE_FULL_DIR_INFO` 的要求）
        static BUFFER: RefCell<Vec<u64>> = RefCell::new(vec![0; BUFFER_WORDS]);
    }

    fn open_child(parent: &File, name: &OsStr) -> Result<File> {
        let wide: Vec<u16> = name.encode_wide().collect();
        let bytes = u16::try_from(wide.len() * 2).map_err(Error::other)?;
        let text = UnicodeString { len: bytes, max: bytes, ptr: wide.as_ptr() };
        let object = ObjectAttributes {
            len: size_of::<ObjectAttributes>() as u32,
            root: parent.as_raw_handle(),
            name: &text,
            attributes: OBJ_CASE_INSENSITIVE,
            security: std::ptr::null(),
            quality: std::ptr::null(),
        };
        let mut io = IoStatus { status: 0, info: 0 };
        let mut handle = std::ptr::null_mut();
        // SAFETY: 所有指標都指向這個函式裡還活著的區域變數；成功時 handle 只交給 File 一份
        unsafe {
            let status = NtCreateFile(
                &mut handle, LIST_AND_SYNC, &object, &mut io, std::ptr::null(), 0, SHARE_ALL, FILE_OPEN, OPEN_DIR,
                std::ptr::null(), 0,
            );
            if status < 0 {
                return Err(Error::from_raw_os_error(RtlNtStatusToDosError(status) as i32));
            }
            Ok(File::from_raw_handle(handle))
        }
    }

    fn open(place: &Place) -> Result<File> {
        match place {
            Place::Root(path) => OpenOptions::new()
                .access_mode(LIST_AND_SYNC)
                .share_mode(SHARE_ALL)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
                .open(path),
            Place::Child(parent, name) => open_child(parent, name),
        }
    }

    /// 解開一批 `FILE_FULL_DIR_INFO`。每一步都檢查範圍，長度不合就停在那裡。
    fn parse(buffer: &[u64], items: &mut Vec<Entry>) {
        let total = size_of_val(buffer);
        let base = buffer.as_ptr().cast::<u8>();
        let name_at = offset_of!(FILE_FULL_DIR_INFO, FileName);
        let mut at = 0usize;
        while at + size_of::<FILE_FULL_DIR_INFO>() <= total {
            // SAFETY: 上面確認整個固定欄位都在緩衝區內；系統保證每筆 8 bytes 對齊
            let info = unsafe { std::ptr::read_unaligned(base.add(at).cast::<FILE_FULL_DIR_INFO>()) };
            let units = info.FileNameLength as usize / 2;
            if at + name_at + units * 2 > total { return; }
            // SAFETY: 名稱範圍剛檢查過；欄位位移是偶數，u16 對齊成立
            let wide = unsafe { std::slice::from_raw_parts(base.add(at + name_at).cast::<u16>(), units) };
            push(&info, wide, items);
            if info.NextEntryOffset == 0 { return; }
            at += info.NextEntryOffset as usize;
        }
    }

    fn push(info: &FILE_FULL_DIR_INFO, wide: &[u16], items: &mut Vec<Entry>) {
        const DOT: u16 = b'.' as u16;
        if matches!(wide, [DOT] | [DOT, DOT]) { return; }
        // 是 reparse point 時，EaSize 這一欄放的是它的標記
        if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 && info.EaSize & NAME_SURROGATE != 0 { return; }
        let dir = info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
        let len = if dir { 0 } else { u64::try_from(info.EndOfFile).unwrap_or(0) };
        items.push(Entry { name: OsString::from_wide(wide), dir, len });
    }

    /// `beat`：每拿到一批就叫一次，讓看門狗知道還在動。
    pub fn list(place: &Place, beat: impl Fn()) -> Result<Listed> {
        let handle = open(place)?;
        let mut items = Vec::new();
        let mut failed = false;
        BUFFER.with_borrow_mut(|buffer| {
            let mut first = true;
            loop {
                // SAFETY: 緩衝區與長度來自同一個 Vec
                let got = unsafe {
                    GetFileInformationByHandleEx(
                        HANDLE(handle.as_raw_handle()), FileFullDirectoryInfo,
                        buffer.as_mut_ptr().cast(), size_of_val(buffer.as_slice()) as u32,
                    )
                };
                if let Err(err) = got {
                    if err.code() == ERROR_NO_MORE_FILES.to_hresult() { return Ok(()); }
                    if first { return Err(Error::from(err)); }
                    failed = true;
                    return Ok(());
                }
                first = false;
                parse(buffer, &mut items);
                beat();
            }
        })?;
        Ok(Listed { handle, items, failed })
    }
}

#[cfg(not(windows))]
mod os {
    use super::{Entry, Listed, Place};
    use std::io::Result;
    use std::path::PathBuf;

    /// 這裡的 handle 只是路徑
    pub type Handle = PathBuf;

    pub fn list(place: &Place, beat: impl Fn()) -> Result<Listed> {
        let path = match place {
            Place::Root(path) => path.clone(),
            Place::Child(parent, name) => parent.join(name),
        };
        let mut items = Vec::new();
        let mut failed = false;
        for (i, entry) in std::fs::read_dir(&path)?.enumerate() {
            let Ok((entry, meta)) = entry.and_then(|entry| entry.metadata().map(|meta| (entry, meta))) else {
                failed = true;
                continue;
            };
            if i % 256 == 0 { beat(); }
            if meta.file_type().is_symlink() { continue; }
            let dir = meta.is_dir();
            items.push(Entry { name: entry.file_name(), dir, len: if dir { 0 } else { meta.len() } });
        }
        Ok(Listed { handle: path, items, failed })
    }
}
