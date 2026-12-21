//! Windows 收音與送音：WASAPI 共享模式，事件驅動。

use anyhow::{Context, Result, bail};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::Multimedia::WAVE_FORMAT_IEEE_FLOAT;
use windows::Win32::System::Com::{CLSCTX_ALL, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Threading::{AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW, WaitForSingleObject};
use windows::core::w;

use super::denoise::SAMPLE_RATE;
use super::devices;
use super::stream::{Drift, Processor, Queue, Shared};

const BUFFER_100NS: i64 = 400_000;
const WAIT_MS: u32 = 1000;

pub struct Com;

impl Com {
    pub fn start() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok().context("CoInitializeEx")?;
        Ok(Self)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct Event(HANDLE);

impl Drop for Event {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn open_client(id: &str, channels: u16) -> Result<(IAudioClient, Event)> {
    let align = channels * 4;
    let format = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16,
        nChannels: channels,
        nSamplesPerSec: SAMPLE_RATE,
        nAvgBytesPerSec: SAMPLE_RATE * align as u32,
        nBlockAlign: align,
        wBitsPerSample: 32,
        cbSize: 0,
    };
    unsafe {
        let client: IAudioClient = devices::open(id)?.Activate(CLSCTX_ALL, None)?;
        let flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, BUFFER_100NS, 0, &format, None).context("IAudioClient::Initialize")?;
        let event = Event(CreateEventW(None, false, false, None)?);
        client.SetEventHandle(event.0)?;
        Ok((client, event))
    }
}

/// 音訊執行緒要高優先，不然整機忙的時候會斷音。
pub fn realtime<T>(body: impl FnOnce() -> T) -> T {
    let mut index = 0;
    let handle = unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut index) };
    let result = body();
    if let Ok(handle) = handle {
        unsafe {
            let _ = AvRevertMmThreadCharacteristics(handle);
        }
    }
    result
}

pub fn capture(id: &str, processor: &mut Processor, shared: &Shared) -> Result<()> {
    let (client, event) = open_client(id, 1)?;
    let reader: IAudioCaptureClient = unsafe { client.GetService()? };
    let mut silent_waits = 0;
    unsafe { client.Start()? };
    while !shared.stopping() {
        if unsafe { WaitForSingleObject(event.0, WAIT_MS) } != WAIT_OBJECT_0 {
            silent_waits += 1;
            if silent_waits >= 3 {
                bail!("microphone stopped delivering audio");
            }
            continue;
        }
        silent_waits = 0;
        read_packets(&reader, processor, shared)?;
    }
    unsafe { client.Stop()? };
    Ok(())
}

fn read_packets(reader: &IAudioCaptureClient, processor: &mut Processor, shared: &Shared) -> Result<()> {
    unsafe {
        while reader.GetNextPacketSize()? > 0 {
            let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0, 0);
            reader.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
            let pushed = if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                processor.push(std::iter::repeat_n(0.0, frames as usize), shared)
            } else {
                processor.push(std::slice::from_raw_parts(data.cast::<f32>(), frames as usize).iter().copied(), shared)
            };
            reader.ReleaseBuffer(frames)?;
            pushed?;
        }
    }
    Ok(())
}

pub fn render(id: &str, queue: &Queue, shared: &Shared) -> Result<()> {
    let (client, event) = open_client(id, 2)?;
    let writer: IAudioRenderClient = unsafe { client.GetService()? };
    let capacity = unsafe { client.GetBufferSize()? };
    let mut drift = Drift::default();
    unsafe { client.Start()? };
    while !shared.stopping() {
        if unsafe { WaitForSingleObject(event.0, WAIT_MS) } != WAIT_OBJECT_0 {
            continue;
        }
        unsafe {
            // 只補到 20 ms：整個緩衝填滿會白白多出延遲
            let wanted = capacity.min(960).saturating_sub(client.GetCurrentPadding()?);
            if wanted == 0 {
                continue;
            }
            let data = writer.GetBuffer(wanted)?;
            let frames = std::slice::from_raw_parts_mut(data.cast::<[f32; 2]>(), wanted as usize);
            let mut queue = queue.lock().unwrap_or_else(|e| e.into_inner());
            for frame in frames {
                *frame = [drift.next(&mut queue); 2];
            }
            drop(queue);
            writer.ReleaseBuffer(wanted, 0)?;
        }
    }
    unsafe { client.Stop()? };
    Ok(())
}
