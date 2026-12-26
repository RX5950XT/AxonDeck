//! 三處共用同一顆實體鏡頭（虛擬鏡頭 `camera`、手勢滑鼠 `hands`、扭頭跟隨 `gaze`）：
//! 依實體鏡頭 canonical id 建立同帳號的共享記憶體與互斥鎖（作業系統的部分在 `share`；macOS 不需要，見 hub_darwin.rs）。
//! 第一個開鏡頭的進程自動成為 Producer（獨佔開啟鏡頭並寫入每張最新畫面）；
//! 其餘同時開啟同一顆鏡頭的進程自動成為 Subscriber（直接從共享記憶體無鎖讀取，絕不撞 CAMERA_BUSY）。
//! Producer 結束或當掉時，等待中的 Subscriber 會立刻接棒成為新 Producer；所有進程都關閉後實體鏡頭立刻熄燈。

#[cfg_attr(windows, path = "hub_share_windows.rs")]
#[cfg_attr(target_os = "linux", path = "hub_share_linux.rs")]
mod share;

use std::sync::atomic::{AtomicI32, AtomicU32, AtomicU64, Ordering, fence};
use std::time::{Duration, Instant};

use anyhow::{Error, Result, anyhow};

use super::image::Image;
use super::exposure::Exposure;
use super::source::{Camera, resolve_id};
use super::Use;
use share::{Memory, OwnerLock, now_ms};

const MAGIC: u32 = u32::from_le_bytes(*b"AXch");
/// 標頭格式改了就加一：名稱裡也有它，新舊版同時開著才不會看錯欄位
const VERSION: u32 = 2;
const MAX_WIDTH: usize = 1920;
const MAX_HEIGHT: usize = 1080;
const HEADER_BYTES: usize = 128;
const DATA_CAPACITY: usize = MAX_WIDTH * MAX_HEIGHT * 4;
const MAPPING_BYTES: usize = HEADER_BYTES + DATA_CAPACITY;
const STALE_MS: u64 = 1500;
const POLL_STEP: Duration = Duration::from_millis(4);
/// 供應的那支還活著只是在忙（虛擬鏡頭換模型要先編譯），多等一下
const FRAME_WAIT: Duration = Duration::from_secs(7);
/// 上一支剛關掉時，驅動要一小段時間才真的放開鏡頭
const OPEN_WAIT: Duration = Duration::from_secs(3);
const OPEN_RETRY: Duration = Duration::from_millis(200);
/// 登記要什麼的那支超過這麼久沒來拿畫面，就當它不在了（當掉的程式不會自己取消登記）
const WISH_MS: u64 = 10_000;
const BASE_SHARED_WIDTH: u32 = 1280;

/// FNV-1a 64-bit：把裝置代號轉成能當名稱的尾碼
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
    /// sequence lock：奇數＝寫入中，偶數＝可安全讀取
    seq: AtomicU64,
    width: AtomicU32,
    height: AtomicU32,
    producer_tick: AtomicU64,
    /// 以下三個是「最近一次說要」的時間，0＝沒有人要：1080p、虛擬鏡頭在用、固定拍得快
    wide_tick: AtomicU64,
    vcam_tick: AtomicU64,
    steady_tick: AtomicU64,
    /// 要拍亮（正）或拍暗（負）幾格，供應的那支拿走就歸零
    nudge: AtomicI32,
}

const _: () = assert!(size_of::<HubHeader>() <= HEADER_BYTES);

struct Mapping(Memory);

impl Mapping {
    fn open(tag: &str) -> Result<Self> {
        let mapping = Self(Memory::open(tag, MAPPING_BYTES)?);
        let header = mapping.header();
        if header.magic.load(Ordering::Acquire) != MAGIC || header.version.load(Ordering::Relaxed) != VERSION {
            header.seq.store(0, Ordering::Relaxed);
            header.width.store(0, Ordering::Relaxed);
            header.height.store(0, Ordering::Relaxed);
            for tick in [&header.producer_tick, &header.wide_tick, &header.vcam_tick, &header.steady_tick] {
                tick.store(0, Ordering::Relaxed);
            }
            header.nudge.store(0, Ordering::Relaxed);
            header.version.store(VERSION, Ordering::Relaxed);
            header.magic.store(MAGIC, Ordering::Release);
        }
        Ok(mapping)
    }

    fn header(&self) -> &HubHeader {
        unsafe { &*self.0.ptr().cast::<HubHeader>() }
    }

    fn data(&self) -> *mut u8 {
        unsafe { self.0.ptr().add(HEADER_BYTES) }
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

/// 最近還有人說要
fn wished(tick: &AtomicU64) -> bool {
    let at = tick.load(Ordering::Relaxed);
    at != 0 && now_ms().saturating_sub(at) < WISH_MS
}

/// 支援三處共享的實體鏡頭。
pub struct SharedCamera {
    device_id: String,
    wide: bool,
    purpose: Use,
    mapping: Mapping,
    lock: OwnerLock,
    producer: Option<Camera>,
    /// 外層＝試過了沒：不給調的鏡頭只問一次
    exposure: Option<Option<Exposure>>,
    /// 上次開鏡頭時想要的寬度；開不到也記著，才不會每張都重開
    asked_width: u32,
    last_seq: u64,
}

impl SharedCamera {
    pub fn open(wanted: &str, wanted_width: u32, purpose: Use) -> Result<Self> {
        let device_id = resolve_id(wanted)?;
        let tag = format!("{VERSION}_{:016x}", hash_id(&device_id));
        let mut shared = Self {
            wide: wanted_width > BASE_SHARED_WIDTH,
            purpose,
            mapping: Mapping::open(&tag)?,
            lock: OwnerLock::open(&tag)?,
            producer: None,
            exposure: None,
            asked_width: 0,
            last_seq: 0,
            device_id,
        };
        shared.wish(now_ms());
        if shared.lock.try_acquire() {
            shared.open_camera()?;
        }
        Ok(shared)
    }

    /// 告訴供應的那支我要什麼；0＝不要了
    fn wish(&self, at: u64) {
        let header = self.mapping.header();
        if self.wide {
            header.wide_tick.store(at, Ordering::Relaxed);
        }
        match self.purpose {
            Use::Vcam => header.vcam_tick.store(at, Ordering::Relaxed),
            Use::Steady => header.steady_tick.store(at, Ordering::Relaxed),
            Use::Plain => {}
        }
    }

    fn desired_width(&self) -> u32 {
        if wished(&self.mapping.header().wide_tick) { MAX_WIDTH as u32 } else { BASE_SHARED_WIDTH }
    }

    /// 高解析度開不起來就退回平常的，別讓其他人跟著沒畫面
    fn open_camera(&mut self) -> Result<()> {
        self.asked_width = self.desired_width();
        let camera = Camera::open(&self.device_id, self.asked_width).or_else(|error| match self.asked_width {
            BASE_SHARED_WIDTH => Err(error),
            _ => Camera::open(&self.device_id, BASE_SHARED_WIDTH),
        })?;
        self.producer = Some(camera);
        Ok(())
    }

    fn close_camera(&mut self) {
        // 曝光要在鏡頭還開著時還原
        self.exposure = None;
        self.producer = None;
    }

    /// 要拍亮（1）或拍暗（-1）一格；真的去調的是供應畫面的那支
    pub fn nudge(&self, by: i32) {
        self.mapping.header().nudge.fetch_add(by, Ordering::Relaxed);
    }

    /// 有人要拍得快才調曝光；虛擬鏡頭也在用時還原，視訊畫面不能被壓暗
    fn tune(&mut self) {
        let header = self.mapping.header();
        let by = header.nudge.swap(0, Ordering::Relaxed);
        if wished(&header.vcam_tick) || !wished(&header.steady_tick) {
            self.exposure = None;
            return;
        }
        let Some(camera) = &self.producer else { return };
        let exposure = self.exposure.get_or_insert_with(|| Exposure::open(camera));
        if let Some(exposure) = exposure.as_mut().filter(|_| by != 0) {
            exposure.step(by.signum());
        }
    }

    /// 自己是供應者就拍一張並分享出去；不是就讀分享的，原本供應的那支不在了就接手。
    pub fn read(&mut self, frame: &mut Image) -> Result<()> {
        let started = Instant::now();
        self.wish(now_ms());
        let mut refused: Option<Error> = None;
        loop {
            if self.producer.is_some() && self.desired_width() > self.asked_width {
                self.close_camera();
            } else if let Some(camera) = self.producer.as_mut() {
                camera.read(frame)?;
                self.mapping.write_frame(frame);
                self.tune();
                return Ok(());
            }
            if let Some(seq) = self.mapping.try_read_newer(self.last_seq, frame) {
                self.last_seq = seq;
                return Ok(());
            }
            if self.lock.try_acquire() {
                match self.open_camera() {
                    Ok(()) => continue,
                    Err(error) => refused = Some(error),
                }
            }
            let (patience, pause) = if refused.is_some() { (OPEN_WAIT, OPEN_RETRY) } else { (FRAME_WAIT, POLL_STEP) };
            if started.elapsed() >= patience {
                return Err(refused.unwrap_or_else(|| anyhow!("shared camera frame timed out")));
            }
            std::thread::sleep(pause);
        }
    }
}

impl Drop for SharedCamera {
    fn drop(&mut self) {
        self.wish(0);
        // 先關實體鏡頭再放鎖，接手的那支拿到鎖時鏡頭已經放開
        self.close_camera();
        self.lock.release();
    }
}
