//! 鏡頭自己一條執行緒，永遠只留最新一張：辨識慢了就跳過舊的，不會越排越多、游標越跟越慢。

use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::Error;

use super::light::Exposure;
use crate::camera::hub::SharedCamera;
use crate::camera::image::Image;
use crate::camera::source::{MfRuntime, id_of, list};

const WIDTH: u32 = 1280;

pub struct Shot {
    pub image: Image,
    pub at: Instant,
}

/// 開不起來或斷線的原因；主程序照代碼顯示說明
pub type Problem = (&'static str, Error);

#[derive(Default)]
struct Shared {
    latest: Mutex<Option<Result<Arc<Shot>, Problem>>>,
    arrived: Condvar,
    /// 要鏡頭拍亮（正）或拍暗（負）一格
    light: AtomicI32,
    stop: AtomicBool,
}

pub struct Lens {
    shared: Arc<Shared>,
    reader: Option<JoinHandle<()>>,
}

impl Lens {
    pub fn open(label: String) -> Self {
        let shared = Arc::<Shared>::default();
        let theirs = shared.clone();
        let reader = std::thread::spawn(move || {
            if let Err(problem) = read(&label, &theirs) {
                theirs.put(Err(problem));
            }
        });
        Self { shared, reader: Some(reader) }
    }

    /// 最新的一張；`wait` 內沒有新的就回 None。
    pub fn next(&self, wait: Duration) -> Result<Option<Arc<Shot>>, Problem> {
        let latest = self.shared.latest.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut latest, _) = self.shared.arrived.wait_timeout_while(latest, wait, |l| l.is_none()).unwrap_or_else(PoisonError::into_inner);
        latest.take().transpose()
    }

    pub fn light(&self, step: i32) {
        self.shared.light.store(step, Ordering::Relaxed);
    }
}

impl Drop for Lens {
    /// 等它把鏡頭放掉，同一顆馬上重開時才不會說被佔用
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

impl Shared {
    fn put(&self, shot: Result<Arc<Shot>, Problem>) {
        *self.latest.lock().unwrap_or_else(PoisonError::into_inner) = Some(shot);
        self.arrived.notify_one();
    }
}

fn read(label: &str, shared: &Shared) -> Result<(), Problem> {
    let refused = |error: Error| (reason(&error), error);
    let _media = MfRuntime::start().map_err(refused)?;
    let wanted = if label.is_empty() { None } else { id_of(label) }.unwrap_or_default();
    let mut camera = SharedCamera::open(&wanted, WIDTH, false).map_err(refused)?;
    let mut exposure = Exposure::open(&camera);
    let mut started = false;
    while !shared.stop.load(Ordering::Relaxed) {
        let mut image = Image::default();
        camera.read(&mut image).map_err(|error| if started { ("CAMERA_LOST", error) } else { refused(error) })?;
        started = true;
        shared.put(Ok(Arc::new(Shot { image, at: Instant::now() })));
        if camera.vcam_active() {
            // 虛擬鏡頭正在使用同一顆鏡頭時還原手動曝光，避免視訊畫面被壓暗
            drop(exposure.take());
            continue;
        }
        if exposure.is_none() && camera.is_producer() {
            exposure = Exposure::open(&camera);
        }
        let step = shared.light.swap(0, Ordering::Relaxed);
        if let Some(exposure) = exposure.as_mut().filter(|_| step != 0) {
            exposure.step(step);
        }
    }
    Ok(())
}

fn reason(error: &Error) -> &'static str {
    const ACCESS_DENIED: i32 = 0x8007_0005_u32 as i32;
    if error.chain().filter_map(|e| e.downcast_ref::<windows::core::Error>()).any(|e| e.code().0 == ACCESS_DENIED) {
        "CAMERA_DENIED"
    } else if list().is_ok_and(|devices| devices.is_empty()) {
        "CAMERA_NONE"
    } else {
        "CAMERA_BUSY"
    }
}
