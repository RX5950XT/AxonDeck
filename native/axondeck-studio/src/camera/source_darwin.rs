//! 用 AVFoundation 讀實體鏡頭。權限由主程序先問好（`askForMediaAccess`），這裡只看結果。

use std::ptr::NonNull;
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{Context, Error, Result, anyhow, bail, ensure};
use dispatch2::{DispatchQueue, DispatchRetained};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_av_foundation::{
    AVAuthorizationStatus, AVCaptureConnection, AVCaptureDevice, AVCaptureDeviceInput, AVCaptureOutput, AVCaptureSession, AVCaptureSessionPreset1280x720,
    AVCaptureVideoDataOutput, AVCaptureVideoDataOutputSampleBufferDelegate, AVMediaTypeVideo,
};
use objc2_core_media::CMSampleBuffer;
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow, CVPixelBufferGetHeight, CVPixelBufferGetWidth, CVPixelBufferLockBaseAddress,
    CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress, kCVPixelBufferPixelFormatTypeKey, kCVPixelFormatType_32BGRA,
};
use objc2_foundation::{NSDictionary, NSNumber, NSString};

use super::image::Image;
use super::pick::{self, Device};

const FRAME_WAIT: Duration = Duration::from_secs(5);

/// Windows 才有的準備工作，這裡什麼都不用做
pub struct MfRuntime;

impl MfRuntime {
    pub fn start() -> Result<Self> {
        Ok(Self)
    }
}

struct Found {
    device: Device,
    handle: Retained<AVCaptureDevice>,
}

impl AsRef<Device> for Found {
    fn as_ref(&self) -> &Device {
        &self.device
    }
}

/// 系統預設的那顆排第一
fn found() -> Result<Vec<Found>> {
    let video = unsafe { AVMediaTypeVideo }.context("AVFoundation has no video")?;
    let usual = unsafe { AVCaptureDevice::defaultDeviceWithMediaType(video) }.map(|device| unsafe { device.uniqueID() }.to_string());
    #[allow(deprecated)] // 新的那支要先說出每一種鏡頭類型，外接鏡頭的類型名稱又隨系統版本不同
    let all = unsafe { AVCaptureDevice::devicesWithMediaType(video) };
    let mut list: Vec<Found> = all
        .iter()
        .map(|handle| Found { device: Device { id: unsafe { handle.uniqueID() }.to_string(), name: unsafe { handle.localizedName() }.to_string() }, handle })
        .filter(|found| pick::is_real(&found.device.name))
        .collect();
    list.sort_by_key(|found| usual.as_ref() != Some(&found.device.id));
    Ok(list)
}

pub fn list() -> Result<Vec<Device>> {
    Ok(found()?.into_iter().map(|found| found.device).collect())
}

fn denied() -> bool {
    let status = unsafe { AVMediaTypeVideo }.map(|video| unsafe { AVCaptureDevice::authorizationStatusForMediaType(video) });
    matches!(status, Some(AVAuthorizationStatus::Denied | AVAuthorizationStatus::Restricted))
}

/// 鏡頭開不起來的原因；主程序照代碼顯示說明
pub fn reason(_error: &Error) -> &'static str {
    if denied() {
        "CAMERA_DENIED"
    } else if list().is_ok_and(|devices| devices.is_empty()) {
        "CAMERA_NONE"
    } else {
        "CAMERA_BUSY"
    }
}

/// 永遠只留最新的一張
#[derive(Default)]
struct Latest {
    image: Mutex<Option<Image>>,
    arrived: Condvar,
}

define_class!(
    // SAFETY: NSObject 沒有繼承上的特別要求，這個類別也沒有自己的 Drop
    #[unsafe(super(NSObject))]
    #[name = "AxonDeckCameraFrames"]
    #[ivars = Arc<Latest>]
    struct Frames;

    unsafe impl NSObjectProtocol for Frames {}

    unsafe impl AVCaptureVideoDataOutputSampleBufferDelegate for Frames {
        #[unsafe(method(captureOutput:didOutputSampleBuffer:fromConnection:))]
        fn arrived(&self, _output: &AVCaptureOutput, sample: &CMSampleBuffer, _connection: &AVCaptureConnection) {
            let Some(image) = (unsafe { sample.image_buffer() }).and_then(|buffer| copy(&buffer)) else { return };
            let latest = self.ivars();
            *latest.image.lock().unwrap_or_else(PoisonError::into_inner) = Some(image);
            latest.arrived.notify_one();
        }
    }
);

impl Frames {
    fn new(latest: Arc<Latest>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(latest);
        unsafe { msg_send![super(this), init] }
    }
}

fn copy(buffer: &CVPixelBuffer) -> Option<Image> {
    if unsafe { CVPixelBufferLockBaseAddress(buffer, CVPixelBufferLockFlags::ReadOnly) } != 0 {
        return None;
    }
    let (width, height, row) = (CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer), CVPixelBufferGetBytesPerRow(buffer));
    let image = NonNull::new(CVPixelBufferGetBaseAddress(buffer).cast::<u8>()).filter(|_| width > 1 && height > 1 && row >= width * 4).map(|start| {
        let mut image = Image::new(width, height);
        for (y, line) in image.data.chunks_exact_mut(width).enumerate() {
            // SAFETY: 每列至少 width * 4 個位元組，鎖住期間系統不會動它
            unsafe { std::ptr::copy_nonoverlapping(start.as_ptr().add(y * row), line.as_mut_ptr().cast(), width * 4) };
        }
        image
    });
    unsafe { CVPixelBufferUnlockBaseAddress(buffer, CVPixelBufferLockFlags::ReadOnly) };
    image
}

pub struct Camera {
    session: Retained<AVCaptureSession>,
    output: Retained<AVCaptureVideoDataOutput>,
    device: Retained<AVCaptureDevice>,
    latest: Arc<Latest>,
    // 系統不會幫忙留著收畫面的物件
    _frames: Retained<Frames>,
    _queue: DispatchRetained<DispatchQueue>,
}

impl Camera {
    pub fn open(wanted: &str, _wanted_width: u32) -> Result<Self> {
        ensure!(!denied(), "camera access denied");
        let Found { handle: device, .. } = pick::choose(found()?, wanted)?;
        let input = unsafe { AVCaptureDeviceInput::deviceInputWithDevice_error(&device) }.map_err(|error| anyhow!("opening camera: {}", error.localizedDescription()))?;
        let session = unsafe { AVCaptureSession::new() };
        let output = unsafe { AVCaptureVideoDataOutput::new() };
        let latest = Arc::<Latest>::default();
        let frames = Frames::new(latest.clone());
        let queue = DispatchQueue::new("com.axondeck.camera", None);
        unsafe {
            // 不收 BGRA 的話每家鏡頭給的格式都不一樣
            let format = NSNumber::new_u32(kCVPixelFormatType_32BGRA);
            // CFString 跟 NSString 在系統裡是同一種東西
            let key = &*std::ptr::from_ref(kCVPixelBufferPixelFormatTypeKey).cast::<NSString>();
            let settings = NSDictionary::<NSString, AnyObject>::from_slices(&[key], &[format.as_ref()]);
            output.setVideoSettings(Some(&settings));
            output.setAlwaysDiscardsLateVideoFrames(true);
            output.setSampleBufferDelegate_queue(Some(ProtocolObject::from_ref(&*frames)), Some(&queue));
            session.beginConfiguration();
            let ready = session.canAddInput(&input) && session.canAddOutput(&output);
            if ready {
                session.addInput(&input);
                session.addOutput(&output);
                if session.canSetSessionPreset(AVCaptureSessionPreset1280x720) {
                    session.setSessionPreset(AVCaptureSessionPreset1280x720);
                }
            }
            session.commitConfiguration();
            ensure!(ready, "camera cannot be used");
            session.startRunning();
            ensure!(session.isRunning(), "camera did not start");
        }
        Ok(Self { session, output, device, latest, _frames: frames, _queue: queue })
    }

    /// macOS 不讓程式改內建鏡頭的曝光
    pub fn shutter(&self) -> Option<Shutter> {
        None
    }

    /// 等到下一張為止。
    pub fn read(&mut self, frame: &mut Image) -> Result<()> {
        let image = self.latest.image.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut image, _) = self.latest.arrived.wait_timeout_while(image, FRAME_WAIT, |image| image.is_none()).unwrap_or_else(PoisonError::into_inner);
        let Some(newest) = image.take() else {
            bail!("camera stopped streaming (connected: {})", unsafe { self.device.isConnected() });
        };
        *frame = newest;
        Ok(())
    }
}

impl Drop for Camera {
    fn drop(&mut self) {
        unsafe {
            self.output.setSampleBufferDelegate_queue(None, None);
            self.session.stopRunning();
        }
    }
}

/// 沒有這種鏡頭，只是讓 light.rs 三個平台寫法一樣
pub enum Shutter {}

impl Shutter {
    pub fn range(&self) -> (i32, i32) {
        match *self {}
    }

    pub fn fix(&self, _value: i32) -> Result<()> {
        match *self {}
    }

    pub fn auto(&self, _near: i32) -> Result<()> {
        match *self {}
    }

    pub fn restore(&self) {
        match *self {}
    }
}
