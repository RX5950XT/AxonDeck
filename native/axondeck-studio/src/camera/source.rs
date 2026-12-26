//! 用 Media Foundation 讀實體鏡頭。改自 CamLights（Apache-2.0）。

use anyhow::{Context, Error, Result, bail, ensure};
use windows::Win32::Media::DirectShow::{CameraControl_Exposure, CameraControl_Flags_Auto, CameraControl_Flags_Manual, IAMCameraControl};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize};
use windows::core::{GUID, HSTRING, Interface, PWSTR};

use super::image::Image;
use super::pick::{self, Device};

const STREAM: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;

/// 這個執行緒的 COM 與 Media Foundation，離開時收掉。
pub struct MediaRuntime(std::marker::PhantomData<*const ()>);

impl MediaRuntime {
    pub fn start() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok().context("CoInitializeEx")?;
            if let Err(error) = MFStartup(MF_VERSION, MFSTARTUP_FULL) {
                CoUninitialize();
                return Err(error).context("MFStartup");
            }
        }
        Ok(Self(std::marker::PhantomData))
    }
}

impl Drop for MediaRuntime {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            CoUninitialize();
        }
    }
}

fn attributes(count: u32) -> Result<IMFAttributes> {
    let mut attributes = None;
    unsafe { MFCreateAttributes(&mut attributes, count)? };
    attributes.context("MFCreateAttributes returned no object")
}

fn text(source: &IMFAttributes, key: &GUID) -> Result<String> {
    let (mut value, mut len) = (PWSTR::null(), 0);
    unsafe {
        source.GetAllocatedString(key, &mut value, &mut len)?;
        let text = value.to_string();
        CoTaskMemFree(Some(value.0 as *const _));
        Ok(text?)
    }
}

fn capture_attributes() -> Result<IMFAttributes> {
    let attributes = attributes(2)?;
    unsafe { attributes.SetGUID(&MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID)? };
    Ok(attributes)
}

/// 可以拿來當來源的真鏡頭。
pub fn list() -> Result<Vec<Device>> {
    Ok(all()?.into_iter().filter(|device| pick::is_real(&device.name) && !device.name.contains(axondeck_vcam_shared::FRIENDLY_NAME)).collect())
}

/// 把空白、裝置名稱或 symbolic link 統一解析成同一顆實體鏡頭的 canonical id。
pub fn resolve_id(wanted: &str) -> Result<String> {
    pick::choose(list()?, wanted).map(|device| device.id)
}

/// 鏡頭開不起來的原因；主程序照代碼顯示說明
pub fn reason(error: &Error) -> &'static str {
    const ACCESS_DENIED: i32 = 0x8007_0005_u32 as i32;
    if error.chain().filter_map(|e| e.downcast_ref::<windows::core::Error>()).any(|e| e.code().0 == ACCESS_DENIED) {
        "CAMERA_DENIED"
    } else if list().is_ok_and(|devices| devices.is_empty()) {
        "CAMERA_NONE"
    } else {
        "CAMERA_BUSY"
    }
}

/// 視訊軟體清單裡看到的全名（Windows 會自己在後面加註是虛擬鏡頭）。
pub fn listed_name(prefix: &str) -> Option<String> {
    all().ok()?.into_iter().map(|device| device.name).find(|name| name.starts_with(prefix))
}

fn all() -> Result<Vec<Device>> {
    let mut activates: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count = 0u32;
    unsafe { MFEnumDeviceSources(&capture_attributes()?, &mut activates, &mut count).context("MFEnumDeviceSources")? };
    if activates.is_null() {
        return Ok(Vec::new());
    }
    // 每個都 take 出來，先放掉 IMFActivate 再釋放陣列
    let entries = unsafe { std::slice::from_raw_parts_mut(activates, count as usize) };
    let devices = entries
        .iter_mut()
        .filter_map(Option::take)
        .filter_map(|activate| {
            Some(Device {
                name: text(&activate, &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME).ok()?,
                id: text(&activate, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK).ok()?,
            })
        })
        .collect();
    unsafe { CoTaskMemFree(Some(activates as *const _)) };
    Ok(devices)
}

fn split(value: u64) -> (u32, u32) {
    ((value >> 32) as u32, value as u32)
}

fn rank(media_type: &IMFMediaType, wanted_width: u32) -> Option<(bool, bool, i64, bool)> {
    unsafe {
        let (width, height) = split(media_type.GetUINT64(&MF_MT_FRAME_SIZE).ok()?);
        let (num, den) = split(media_type.GetUINT64(&MF_MT_FRAME_RATE).ok()?);
        let fps = num as f32 / den.max(1) as f32;
        let raw = media_type.GetGUID(&MF_MT_SUBTYPE).ok()? != MFVideoFormat_MJPG;
        Some(pick::grade((width, height), fps, raw, wanted_width))
    }
}

pub struct Camera {
    reader: IMFSourceReader,
    width: usize,
    height: usize,
    stride: i32,
    source: IMFMediaSource,
}

impl Camera {
    pub fn open(wanted: &str, wanted_width: u32) -> Result<Self> {
        let device = pick::choose(list()?, wanted)?;
        let attributes_in = capture_attributes()?;
        unsafe {
            attributes_in.SetString(&MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK, &HSTRING::from(&device.id))?;
            let source = MFCreateDeviceSource(&attributes_in).with_context(|| format!("opening {}", device.name))?;
            let options = attributes(1)?;
            options.SetUINT32(&MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1)?;
            let reader = MFCreateSourceReaderFromMediaSource(&source, &options)?;
            let native = (0..).map_while(|i| reader.GetNativeMediaType(STREAM, i).ok());
            let best = native.filter_map(|t| Some((rank(&t, wanted_width)?, t))).max_by_key(|(r, _)| *r).context("camera has no video formats")?;
            reader.SetCurrentMediaType(STREAM, None, &best.1)?;
            let output = MFCreateMediaType()?;
            output.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            output.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)?;
            reader.SetCurrentMediaType(STREAM, None, &output).context("requesting RGB32 output")?;
            let mut camera = Self { reader, width: 0, height: 0, stride: 0, source };
            camera.refresh()?;
            Ok(camera)
        }
    }

    fn refresh(&mut self) -> Result<()> {
        unsafe {
            let current = self.reader.GetCurrentMediaType(STREAM)?;
            let (width, height) = split(current.GetUINT64(&MF_MT_FRAME_SIZE)?);
            ensure!(width > 1 && height > 1, "camera reported an empty frame size");
            self.stride = current.GetUINT32(&MF_MT_DEFAULT_STRIDE).map(|s| s as i32).unwrap_or(width as i32 * 4);
            (self.width, self.height) = (width as usize, height as usize);
        }
        Ok(())
    }

    /// 調曝光的旋鈕，不支援就沒有。
    pub fn shutter(&self) -> Option<Shutter> {
        Shutter::open(self.source.cast().ok()?)
    }

    /// 等到下一張為止。
    pub fn read(&mut self, frame: &mut Image) -> Result<()> {
        loop {
            let (mut flags, mut sample) = (0u32, None);
            unsafe { self.reader.ReadSample(STREAM, 0, None, Some(&mut flags), None, Some(&mut sample))? };
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                bail!("camera stopped streaming");
            }
            if flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
                self.refresh()?;
            }
            if let Some(sample) = sample {
                return self.copy(&sample, frame);
            }
        }
    }

    fn copy(&self, sample: &IMFSample, frame: &mut Image) -> Result<()> {
        frame.resize(self.width, self.height);
        let row_bytes = self.width * 4;
        unsafe {
            let buffer = sample.ConvertToContiguousBuffer()?;
            if let Ok(plane) = buffer.cast::<IMF2DBuffer>() {
                let (mut first, mut pitch) = (std::ptr::null_mut(), 0i32);
                plane.Lock2D(&mut first, &mut pitch)?;
                copy_rows(first, pitch as isize, frame);
                plane.Unlock2D()?;
                return Ok(());
            }
            let (mut data, mut len) = (std::ptr::null_mut(), 0u32);
            buffer.Lock(&mut data, None, Some(&mut len))?;
            let pitch = self.stride.unsigned_abs() as usize;
            let fits = pitch >= row_bytes && len as usize >= pitch * (self.height - 1) + row_bytes;
            if fits {
                // 負的 stride＝由下往上存，畫面第一列在記憶體最後
                let first = if self.stride < 0 { data.add(pitch * (self.height - 1)) } else { data };
                copy_rows(first, self.stride as isize, frame);
            }
            buffer.Unlock()?;
            ensure!(fits, "camera sample is too short");
        }
        Ok(())
    }
}

unsafe fn copy_rows(first: *const u8, pitch: isize, frame: &mut Image) {
    let width = frame.width;
    for (y, row) in frame.data.chunks_exact_mut(width).enumerate() {
        unsafe { std::ptr::copy_nonoverlapping(first.offset(y as isize * pitch), row.as_mut_ptr().cast::<u8>(), width * 4) };
    }
}

impl Drop for Camera {
    fn drop(&mut self) {
        // 不 Shutdown 的話鏡頭燈會一直亮著
        unsafe {
            let _ = self.source.Shutdown();
        }
    }
}

const EXPOSURE: i32 = CameraControl_Exposure.0;
const AUTO: i32 = CameraControl_Flags_Auto.0;
const MANUAL: i32 = CameraControl_Flags_Manual.0;

/// 鏡頭一張拍多久。單位是 2 的次方秒：-6＝1/64 秒。
pub struct Shutter {
    control: IAMCameraControl,
    /// 原本的設定：數值、自動或手動
    before: (i32, i32),
    range: (i32, i32),
}

impl Shutter {
    fn open(control: IAMCameraControl) -> Option<Self> {
        let (mut value, mut mode) = (0, 0);
        let (mut shortest, mut longest, mut step, mut usual, mut modes) = (0, 0, 0, 0, 0);
        unsafe {
            control.Get(EXPOSURE, &mut value, &mut mode).ok()?;
            control.GetRange(EXPOSURE, &mut shortest, &mut longest, &mut step, &mut usual, &mut modes).ok()?;
        }
        eprintln!("[camera] exposure {shortest}..{longest} modes {modes}, was {value} mode {mode}");
        (modes & MANUAL != 0).then_some(Self { control, before: (value, mode), range: (shortest, longest) })
    }

    /// 最短、最長
    pub fn range(&self) -> (i32, i32) {
        self.range
    }

    pub fn fix(&self, value: i32) -> Result<()> {
        Ok(unsafe { self.control.Set(EXPOSURE, value, MANUAL) }?)
    }

    /// 交給鏡頭自己決定；`near`＝從哪裡開始
    pub fn auto(&self, near: i32) -> Result<()> {
        Ok(unsafe { self.control.Set(EXPOSURE, near, AUTO) }?)
    }

    pub fn restore(&self) {
        let _ = unsafe { self.control.Set(EXPOSURE, self.before.0, self.before.1) };
    }
}
