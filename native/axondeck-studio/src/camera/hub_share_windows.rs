//! hub.rs 在 Windows 的共享記憶體與鎖：同一個登入階段的 `Local\` 核心物件，最後一個關掉就消失。

use anyhow::{Context, Result};
use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_ABANDONED, WAIT_OBJECT_0};
use windows::Win32::System::Memory::{
    CreateFileMappingW, FILE_MAP_READ, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile, PAGE_READWRITE, UnmapViewOfFile,
};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};
use windows::core::HSTRING;

pub fn now_ms() -> u64 {
    unsafe { GetTickCount64() }
}

pub struct Memory {
    handle: HANDLE,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
}

impl Memory {
    pub fn open(tag: &str, bytes: usize) -> Result<Self> {
        let name = HSTRING::from(format!(r"Local\AxonDeckCamHub_{tag}"));
        unsafe {
            let handle = CreateFileMappingW(INVALID_HANDLE_VALUE, None, PAGE_READWRITE, 0, bytes as u32, &name).context("CreateFileMappingW for camera hub")?;
            let view = MapViewOfFile(handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, bytes);
            if view.Value.is_null() {
                let err = windows::core::Error::from_thread();
                let _ = CloseHandle(handle);
                return Err(err).context("MapViewOfFile for camera hub");
            }
            Ok(Self { handle, view })
        }
    }

    pub fn ptr(&self) -> *mut u8 {
        self.view.Value.cast()
    }
}

impl Drop for Memory {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(self.view);
            let _ = CloseHandle(self.handle);
        }
    }
}

pub struct OwnerLock {
    handle: HANDLE,
    owned: bool,
}

impl OwnerLock {
    pub fn open(tag: &str) -> Result<Self> {
        let name = HSTRING::from(format!(r"Local\AxonDeckCamOwner_{tag}"));
        let handle = unsafe { CreateMutexW(None, false, &name) }.context("CreateMutexW for camera hub")?;
        Ok(Self { handle, owned: false })
    }

    pub fn try_acquire(&mut self) -> bool {
        if !self.owned {
            let wait = unsafe { WaitForSingleObject(self.handle, 0) };
            self.owned = wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED;
        }
        self.owned
    }

    pub fn release(&mut self) {
        if std::mem::take(&mut self.owned) {
            unsafe {
                let _ = ReleaseMutex(self.handle);
            }
        }
    }
}

impl Drop for OwnerLock {
    fn drop(&mut self) {
        self.release();
        unsafe {
            let _ = CloseHandle(self.handle);
        }
    }
}
