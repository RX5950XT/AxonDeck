//! 用 Media Foundation 讀實體鏡頭。改自 CamLights（Apache-2.0）。

use anyhow::{Context, Result, bail, ensure};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize};
use windows::core::{GUID, HSTRING, Interface, PWSTR};

use super::image::Image;

/// 別家的虛擬鏡頭（含自己這支）：拿來當來源會變成鏡頭照鏡頭
const VIRTUAL: [&str; 5] = [axondeck_vcam_shared::FRIENDLY_NAME, "NVIDIA Broadcast", "OBS Virtual", "Unity Video", "Virtual Camera"];
const STREAM: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;

/// 這個執行緒的 COM 與 Media Foundation，離開時收掉。
pub struct MfRuntime(std::marker::PhantomData<*const ()>);

impl MfRuntime {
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

impl Drop for MfRuntime {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            CoUninitialize();
        }
    }
}

pub struct Device {
    pub id: String,
    pub name: String,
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
    Ok(all()?.into_iter().filter(|device| !VIRTUAL.iter().any(|v| device.name.contains(v))).collect())
}

/// 網頁看到的名稱（後面多了廠商代號）→ 這裡的鏡頭代號。
pub fn id_of(label: &str) -> Option<String> {
    list().ok()?.into_iter().find(|device| label == device.id || label == device.name || label.starts_with(&device.name)).map(|device| device.id)
}

/// 把空白、裝置名稱或 symbolic link 統一解析成同一顆實體鏡頭的 canonical id。
pub fn resolve_id(wanted: &str) -> Result<String> {
    let devices = list()?;
    if !wanted.is_empty()
        && let Some(found) = devices.iter().find(|d| d.id == wanted || d.name == wanted || wanted.starts_with(&d.name))
    {
        return Ok(found.id.clone());
    }
    devices.into_iter().next().map(|d| d.id).context("no camera")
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

/// 挑格式：先要 30 fps 以上、寬度到得了 `wanted_width`，再挑最接近的大小，最後偏好沒壓縮的。
fn rank(media_type: &IMFMediaType, wanted_width: u32) -> Option<(bool, bool, i64, bool)> {
    unsafe {
        let (width, height) = split(media_type.GetUINT64(&MF_MT_FRAME_SIZE).ok()?);
        let (num, den) = split(media_type.GetUINT64(&MF_MT_FRAME_RATE).ok()?);
        let fps = num as f32 / den.max(1) as f32;
        let raw = media_type.GetGUID(&MF_MT_SUBTYPE).ok()? != MFVideoFormat_MJPG;
        let distance = (width as i64 - wanted_width as i64).abs() + (height as i64 - wanted_width as i64 * 9 / 16).abs();
        Some((fps >= 24.0, width >= wanted_width, -distance - if fps > 31.0 { 1 } else { 0 }, raw))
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
        let devices = list()?;
        let device = devices.iter().find(|d| d.id == wanted).or(devices.first()).context("no camera")?;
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

    /// 鏡頭本身的調整介面（曝光之類），不支援就沒有。
    pub fn control<T: Interface>(&self) -> Option<T> {
        self.source.cast().ok()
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
