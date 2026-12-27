//! 喚醒詞收音（Windows）：WASAPI 16 kHz 單聲道，事件驅動。

use std::ptr;

use anyhow::{Context, Result, bail};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::Multimedia::WAVE_FORMAT_IEEE_FLOAT;
use windows::Win32::System::Com::CLSCTX_ALL;
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

use super::SAMPLE_RATE;
use crate::mic::devices;
pub use crate::mic::stream::Com;

const BUFFER_100NS: i64 = 400_000;
const WAIT_MS: u32 = 250;
/// 連續這麼多次沒聲音＝麥克風被拔掉或裝置重建了（事件不會再來），要重開；單位是 WAIT_MS
const MAX_SILENT_WAITS: u32 = 12;

struct WinEvent(HANDLE);
impl Drop for WinEvent {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

pub struct Mic {
    pub name: String,
    client: IAudioClient,
    reader: IAudioCaptureClient,
    event: WinEvent,
    buf: Vec<f32>,
    silent_waits: u32,
}

/// 拔掉的麥克風 Windows 照樣開得出來，要看狀態才知道還在不在
fn is_active(device: &IMMDevice) -> bool {
    unsafe { device.GetState() }.is_ok_and(|state| state == DEVICE_STATE_ACTIVE)
}

impl Mic {
    /// 若使用者指定 `--device <id>` 就開指定麥克風（含 AxonDeck 降噪麥克風），拔除時自動退回實體麥克風；未指定則略過虛擬裝置開實體麥克風
    pub fn open(wanted_id: &str) -> Result<Self> {
        let (device, name) = if let Some(dev) = (!wanted_id.is_empty()).then(|| devices::open(wanted_id).ok()).flatten().filter(is_active) {
            let ep = devices::describe(&dev).unwrap_or(devices::Endpoint { id: wanted_id.to_owned(), name: wanted_id.to_owned() });
            (dev, ep.name)
        } else {
            let ep = devices::pick_input("").context("pick physical microphone")?;
            let dev = devices::open(&ep.id).context("open physical microphone")?;
            (dev, ep.name)
        };
        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16,
            nChannels: 1,
            nSamplesPerSec: SAMPLE_RATE,
            nAvgBytesPerSec: SAMPLE_RATE * 4,
            nBlockAlign: 4,
            wBitsPerSample: 32,
            cbSize: 0,
        };
        unsafe {
            let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
            let flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
            client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, BUFFER_100NS, 0, &format, None).context("IAudioClient::Initialize")?;
            let event = WinEvent(CreateEventW(None, false, false, None)?);
            client.SetEventHandle(event.0)?;
            let reader: IAudioCaptureClient = client.GetService()?;
            client.Start()?;
            Ok(Self { name, client, reader, event, buf: Vec::with_capacity(3200), silent_waits: 0 })
        }
    }

    /// 等一小段聲音，一包一包交出去；時間到還沒有就回 false
    pub fn read(&mut self, packet: &mut dyn FnMut(&mut [f32])) -> Result<bool> {
        if unsafe { WaitForSingleObject(self.event.0, WAIT_MS) } != WAIT_OBJECT_0 {
            self.silent_waits += 1;
            if self.silent_waits >= MAX_SILENT_WAITS {
                bail!("microphone stopped delivering audio");
            }
            return Ok(false);
        }
        self.silent_waits = 0;
        unsafe {
            while self.reader.GetNextPacketSize()? > 0 {
                let (mut data, mut frames, mut flags) = (ptr::null_mut(), 0, 0);
                self.reader.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                self.buf.clear();
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                    self.buf.resize(frames as usize, 0.0);
                } else {
                    self.buf.extend_from_slice(std::slice::from_raw_parts(data.cast::<f32>(), frames as usize));
                }
                self.reader.ReleaseBuffer(frames)?;
                packet(&mut self.buf);
            }
        }
        Ok(true)
    }
}

impl Drop for Mic {
    fn drop(&mut self) {
        unsafe {
            let _ = self.client.Stop();
        }
    }
}
