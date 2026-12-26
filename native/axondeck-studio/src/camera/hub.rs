//! 三處共用同一顆實體鏡頭（虛擬鏡頭 `camera`、手勢滑鼠 `hands`、扭頭跟隨 `gaze`）：
//! 依實體鏡頭 canonical id 建立同帳號的 `Local\` 共享記憶體與互斥鎖。
//! 第一個開鏡頭的進程自動成為 Producer（獨佔開啟 MediaFoundation 並寫入每張最新畫面）；
//! 其餘同時開啟同一顆鏡頭的進程自動成為 Subscriber（直接從共享記憶體無鎖讀取，絕不撞 CAMERA_BUSY）。
//! Producer 結束或當掉時，等待中的 Subscriber 會立刻接棒成為新 Producer；所有進程都關閉後實體鏡頭立刻熄燈。

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering, fence};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_ABANDONED, WAIT_OBJECT_0};
use windows::Win32::System::Memory::{
    CreateFileMappingW, FILE_MAP_READ, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile, PAGE_READWRITE, UnmapViewOfFile,
};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};
use windows::core::{HSTRING, Interface};

use super::image::Image;
use super::source::{Camera, resolve_id};

const MAGIC: u32 = u32::from_le_bytes(*b"AXch");
const VERSION: u32 = 1;
const MAX_WIDTH: usize = 1920;
const MAX_HEIGHT: usize = 1080;
const HEADER_BYTES: usize = 64;
const DATA_CAPACITY: usize = MAX_WIDTH * MAX_HEIGHT * 4;
const MAPPING_BYTES: usize = HEADER_BYTES + DATA_CAPACITY;
const STALE_MS: u64 = 1500;
const POLL_STEP: Duration = Duration::from_millis(4);
const READ_WAIT: Duration = Duration::from_millis(3000);
const BASE_SHARED_WIDTH: u32 = 1280;

fn now_ms() -> u64 {
    unsafe { GetTickCount64() }
}

/// FNV-1a 64-bit：把裝置路徑轉成合法的 Windows kernel object 名稱尾碼
fn hash_id(text: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in text.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[repr(C)]
struct HubHeader {
    magic: AtomicU32,
    version: AtomicU32,
    /// 任一消費者（例如 1080p 虛擬鏡頭）要求更高的寬度時寫入此欄
    requested_width: AtomicU32,
    /// 目前有多少個虛擬鏡頭消費者在用此鏡頭（> 0 時手勢滑鼠不強行調暗手動曝光）
    vcam_holders: AtomicU32,
    /// sequence lock：奇數＝寫入中，偶數＝可安全讀取
    seq: AtomicU64,
    width: AtomicU32,
    height: AtomicU32,
    producer_tick: AtomicU64,
}

const _: () = assert!(size_of::<HubHeader>() <= HEADER_BYTES);

struct Mapping {
    handle: HANDLE,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
}

impl Mapping {
    fn open(name: &str) -> Result<Self> {
        unsafe {
            let handle = CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                None,
                PAGE_READWRITE,
                0,
                MAPPING_BYTES as u32,
                &HSTRING::from(name),
            )
            .context("CreateFileMappingW for camera hub")?;
            let view = MapViewOfFile(handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, MAPPING_BYTES);
            if view.Value.is_null() {
                let err = windows::core::Error::from_thread();
                let _ = CloseHandle(handle);
                return Err(err).context("MapViewOfFile for camera hub");
            }
            let mapping = Self { handle, view };
            let header = mapping.header();
            if header.magic.load(Ordering::Acquire) != MAGIC || header.version.load(Ordering::Relaxed) != VERSION {
                header.requested_width.store(BASE_SHARED_WIDTH, Ordering::Relaxed);
                header.vcam_holders.store(0, Ordering::Relaxed);
                header.seq.store(0, Ordering::Relaxed);
                header.width.store(0, Ordering::Relaxed);
                header.height.store(0, Ordering::Relaxed);
                header.producer_tick.store(0, Ordering::Relaxed);
                header.version.store(VERSION, Ordering::Relaxed);
                header.magic.store(MAGIC, Ordering::Release);
            }
            Ok(mapping)
        }
    }

    fn header(&self) -> &HubHeader {
        unsafe { &*(self.view.Value as *const HubHeader) }
    }

    fn data(&self) -> *mut u8 {
        unsafe { (self.view.Value as *mut u8).add(HEADER_BYTES) }
    }

    fn write_frame(&self, frame: &Image) {
        let bytes = frame.width * frame.height * 4;
        if bytes == 0 || bytes > DATA_CAPACITY {
            return;
        }
        let header = self.header();
        let next = header.seq.load(Ordering::Relaxed).wrapping_add(1) | 1;
        header.seq.store(next, Ordering::Relaxed);
        fence(Ordering::Release);
        header.width.store(frame.width as u32, Ordering::Relaxed);
        header.height.store(frame.height as u32, Ordering::Relaxed);
        unsafe {
            std::ptr::copy_nonoverlapping(frame.data.as_ptr().cast::<u8>(), self.data(), bytes);
        }
        header.producer_tick.store(now_ms(), Ordering::Release);
        header.seq.store(next.wrapping_add(1), Ordering::Release);
    }

    /// 讀最新一張比 `last_seq` 新的畫面；沒新畫面回 Ok(None)，Producer 逾時回 Ok(None) 交給外層檢查交棒
    fn try_read_newer(&self, last_seq: u64, out: &mut Image) -> Option<u64> {
        let header = self.header();
        if now_ms().saturating_sub(header.producer_tick.load(Ordering::Acquire)) > STALE_MS {
            return None;
        }
        let before = header.seq.load(Ordering::Acquire);
        if before == 0 || before == last_seq || before % 2 == 1 {
            return None;
        }
        let w = header.width.load(Ordering::Relaxed) as usize;
        let h = header.height.load(Ordering::Relaxed) as usize;
        let bytes = w.saturating_mul(h).saturating_mul(4);
        if w == 0 || h == 0 || bytes > DATA_CAPACITY {
            return None;
        }
        out.resize(w, h);
        unsafe {
            std::ptr::copy_nonoverlapping(self.data(), out.data.as_mut_ptr().cast::<u8>(), bytes);
        }
        fence(Ordering::Acquire);
        (header.seq.load(Ordering::Relaxed) == before).then_some(before)
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(self.view);
            let _ = CloseHandle(self.handle);
        }
    }
}

struct OwnerLock {
    handle: HANDLE,
    owned: bool,
}

impl OwnerLock {
    fn open(name: &str) -> Result<Self> {
        let handle = unsafe { CreateMutexW(None, false, &HSTRING::from(name)) }.context("CreateMutexW for camera hub")?;
        Ok(Self { handle, owned: false })
    }

    fn try_acquire(&mut self) -> bool {
        if self.owned {
            return true;
        }
        let wait = unsafe { WaitForSingleObject(self.handle, 0) };
        if wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED {
            self.owned = true;
            true
        } else {
            false
        }
    }

    fn release(&mut self) {
        if self.owned {
            unsafe {
                let _ = ReleaseMutex(self.handle);
            }
            self.owned = false;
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

/// 支援三處共享的實體鏡頭。API 與 `source::Camera` 幾乎一致，透明取代即可共用。
pub struct SharedCamera {
    device_id: String,
    wanted_width: u32,
    is_vcam: bool,
    mapping: Mapping,
    lock: OwnerLock,
    producer: Option<Camera>,
    open_width: u32,
    last_seq: u64,
}

impl SharedCamera {
    /// `is_vcam`：虛擬鏡頭開啟時設 true，避免手勢滑鼠同時把視訊通話的畫面曝光調暗
    pub fn open(wanted: &str, wanted_width: u32, is_vcam: bool) -> Result<Self> {
        let device_id = resolve_id(wanted)?;
        let tag = format!("{:016x}", hash_id(&device_id));
        let mapping = Mapping::open(&format!(r"Local\AxonDeckCamHub_{tag}"))?;
        let mut lock = OwnerLock::open(&format!(r"Local\AxonDeckCamOwner_{tag}"))?;
        let target_w = wanted_width.clamp(640, MAX_WIDTH as u32);
        let header = mapping.header();
        header.requested_width.fetch_max(target_w.max(BASE_SHARED_WIDTH), Ordering::Relaxed);
        if is_vcam {
            header.vcam_holders.fetch_add(1, Ordering::Relaxed);
        }

        let mut producer = None;
        let mut open_width = 0;
        if lock.try_acquire() {
            let open_w = header.requested_width.load(Ordering::Relaxed).clamp(BASE_SHARED_WIDTH, MAX_WIDTH as u32);
            match Camera::open(&device_id, open_w) {
                Ok(cam) => {
                    producer = Some(cam);
                    open_width = open_w;
                }
                Err(error) => {
                    lock.release();
                    if is_vcam {
                        header.vcam_holders.fetch_sub(1, Ordering::Relaxed);
                    }
                    return Err(error);
                }
            }
        }

        Ok(Self { device_id, wanted_width: target_w, is_vcam, mapping, lock, producer, open_width, last_seq: 0 })
    }

    pub fn vcam_active(&self) -> bool {
        self.mapping.header().vcam_holders.load(Ordering::Relaxed) > 0
    }

    /// 只有身為 Producer 且目前沒有虛擬鏡頭在用時才提供曝光控制（保護視訊畫面不被調暗）
    pub fn control<T: Interface>(&self) -> Option<T> {
        if self.vcam_active() {
            return None;
        }
        self.producer.as_ref()?.control()
    }

    pub fn is_producer(&self) -> bool {
        self.producer.is_some()
    }

    /// 讀取最新一張畫面；若自己是 Producer 就拍一張並廣播到共享記憶體，若是 Subscriber 就讀共享記憶體並於原 Producer 離開時無縫接棒
    pub fn read(&mut self, frame: &mut Image) -> Result<()> {
        let deadline = Instant::now() + READ_WAIT;
        loop {
            if let Some(cam) = self.producer.as_mut() {
                let desired = self.mapping.header().requested_width.load(Ordering::Relaxed).clamp(BASE_SHARED_WIDTH, MAX_WIDTH as u32);
                if desired > self.open_width {
                    // 後進來的消費者（例如 1080p 虛擬鏡頭）需要更高解析度，平滑重開一次
                    drop(self.producer.take());
                    let upgraded = Camera::open(&self.device_id, desired)?;
                    self.open_width = desired;
                    self.producer = Some(upgraded);
                    continue;
                }
                cam.read(frame)?;
                self.mapping.write_frame(frame);
                return Ok(());
            }

            if let Some(seq) = self.mapping.try_read_newer(self.last_seq, frame) {
                self.last_seq = seq;
                return Ok(());
            }

            // 原 Producer 已關閉或崩潰 → 嘗試接棒成新 Producer
            if self.lock.try_acquire() {
                let open_w = self
                    .mapping
                    .header()
                    .requested_width
                    .load(Ordering::Relaxed)
                    .max(self.wanted_width)
                    .clamp(BASE_SHARED_WIDTH, MAX_WIDTH as u32);
                match Camera::open(&self.device_id, open_w) {
                    Ok(cam) => {
                        self.open_width = open_w;
                        self.producer = Some(cam);
                        continue;
                    }
                    Err(error) => {
                        self.lock.release();
                        return Err(error);
                    }
                }
            }

            if Instant::now() >= deadline {
                bail!("shared camera frame timed out");
            }
            std::thread::sleep(POLL_STEP);
        }
    }
}

impl Drop for SharedCamera {
    fn drop(&mut self) {
        // 先關實體鏡頭、再放 Mutex，確保下一位接棒者拿到鎖時實體鏡頭已經完全釋放
        drop(self.producer.take());
        if self.is_vcam {
            let prev = self.mapping.header().vcam_holders.fetch_sub(1, Ordering::Relaxed);
            if prev == 0 {
                self.mapping.header().vcam_holders.store(0, Ordering::Relaxed);
            }
        }
        self.lock.release();
    }
}
