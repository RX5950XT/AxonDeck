//! 喚醒詞收音（macOS）：AudioQueue 直接給 16 kHz 單聲道，重新取樣由系統做。
//!
//! 麥克風權限算在 AxonDeck.app 頭上（macOS 把子程序的要求歸給開它的 App），由主程序先問過才開這支；
//! 沒有權限時 AudioQueue 不會報錯，只會收到一片安靜。

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use objc2_audio_toolbox::{
    AudioQueueAllocateBuffer, AudioQueueBufferRef, AudioQueueDispose, AudioQueueEnqueueBuffer, AudioQueueNewInput, AudioQueueRef,
    AudioQueueSetProperty, AudioQueueStart, AudioQueueStop, kAudioQueueProperty_CurrentDevice,
};
use objc2_core_audio_types::{
    AudioStreamBasicDescription, AudioStreamPacketDescription, AudioTimeStamp, kAudioFormatFlagIsFloat, kAudioFormatFlagIsPacked,
    kAudioFormatLinearPCM,
};
use objc2_core_foundation::{CFRetained, CFString};

use super::{PACKET, SAMPLE_RATE};
use crate::devices;

const WAIT: Duration = Duration::from_millis(250);
/// 連續這麼多次（約 3 秒）都沒聲音就當麥克風不見了，重新開
const MAX_SILENT_WAITS: u32 = 12;
/// 三塊輪流裝，一塊 40 毫秒
const BUFFERS: usize = 3;
const BUFFER_BYTES: u32 = (PACKET * 4 * 4) as u32;

/// Windows 要初始化 COM，macOS 沒有這回事
pub struct Com;

impl Com {
    pub fn start() -> Result<Self> {
        Ok(Self)
    }
}

pub struct Mic {
    pub name: String,
    queue: AudioQueueRef,
    samples: Receiver<Vec<f32>>,
    pending: Vec<f32>,
    silent_waits: u32,
    /// 系統的收音執行緒拿著它的位址，收音停掉之後才能放掉
    _sender: Box<Sender<Vec<f32>>>,
}

unsafe extern "C-unwind" fn on_audio(
    user: *mut c_void,
    queue: AudioQueueRef,
    buffer: AudioQueueBufferRef,
    _start: NonNull<AudioTimeStamp>,
    _packets: u32,
    _descriptions: *const AudioStreamPacketDescription,
) {
    unsafe {
        let sender = &*user.cast::<Sender<Vec<f32>>>();
        let filled = &*buffer;
        let samples = std::slice::from_raw_parts(filled.mAudioData.as_ptr().cast::<f32>(), filled.mAudioDataByteSize as usize / 4);
        let _ = sender.send(samples.to_vec());
        // 停掉的時候會放不回去，不用管
        AudioQueueEnqueueBuffer(queue, buffer, 0, ptr::null());
    }
}

fn check(status: i32, what: &str) -> Result<()> {
    ensure!(status == 0, "{what} failed ({status})");
    Ok(())
}

impl Mic {
    /// 使用者挑的麥克風；沒挑、或挑的不在了，就用系統預設的
    pub fn open(wanted_id: &str) -> Result<Self> {
        let device = devices::pick_input(wanted_id)?;
        let format = AudioStreamBasicDescription {
            mSampleRate: f64::from(SAMPLE_RATE),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 4,
            mFramesPerPacket: 1,
            mBytesPerFrame: 4,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 32,
            mReserved: 0,
        };
        let (sender, samples) = channel();
        let sender = Box::new(sender);
        let user = ptr::from_ref::<Sender<Vec<f32>>>(&sender).cast_mut().cast::<c_void>();
        let mut queue: AudioQueueRef = ptr::null_mut();
        let made = unsafe { AudioQueueNewInput(NonNull::from(&format), Some(on_audio), user, None, None, 0, NonNull::from(&mut queue)) };
        check(made, "AudioQueueNewInput")?;
        // 從這裡開始失敗也會走 Drop 收掉 queue
        let mic = Self { name: device.name, queue, samples, pending: Vec::new(), silent_waits: 0, _sender: sender };
        let uid: CFRetained<CFString> = CFString::from_str(&device.id);
        let uid_ref: *const CFString = &*uid;
        unsafe {
            let chosen = AudioQueueSetProperty(
                queue,
                kAudioQueueProperty_CurrentDevice,
                NonNull::from(&uid_ref).cast(),
                size_of::<*const CFString>() as u32,
            );
            check(chosen, "choosing the microphone")?;
            for _ in 0..BUFFERS {
                let mut buffer: AudioQueueBufferRef = ptr::null_mut();
                check(AudioQueueAllocateBuffer(queue, BUFFER_BYTES, NonNull::from(&mut buffer)), "AudioQueueAllocateBuffer")?;
                check(AudioQueueEnqueueBuffer(queue, buffer, 0, ptr::null()), "AudioQueueEnqueueBuffer")?;
            }
            check(AudioQueueStart(queue, ptr::null()), "AudioQueueStart")?;
        }
        Ok(mic)
    }

    /// 等一小段聲音，一包一包交出去；時間到還沒有就回 false
    pub fn read(&mut self, packet: &mut dyn FnMut(&mut [f32])) -> Result<bool> {
        match self.samples.recv_timeout(WAIT) {
            Ok(samples) => self.pending.extend(samples),
            Err(RecvTimeoutError::Timeout) => {
                self.silent_waits += 1;
                if self.silent_waits >= MAX_SILENT_WAITS {
                    bail!("microphone stopped delivering audio");
                }
                return Ok(false);
            }
            Err(error) => return Err(error).context("audio queue closed"),
        }
        self.silent_waits = 0;
        let whole = self.pending.len() / PACKET * PACKET;
        for chunk in self.pending[..whole].chunks_exact_mut(PACKET) {
            packet(chunk);
        }
        self.pending.drain(..whole);
        Ok(true)
    }
}

impl Drop for Mic {
    fn drop(&mut self) {
        // 立刻停：回來之後系統保證不再呼叫 on_audio
        unsafe {
            AudioQueueStop(self.queue, true);
            AudioQueueDispose(self.queue, true);
        }
    }
}
