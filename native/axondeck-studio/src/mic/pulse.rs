//! Linux 收音與送音：`parec` 收真麥克風、`pacat` 送進虛擬麥克風的 null sink。
//!
//! 兩支都是 pulseaudio-utils 的工具，PulseAudio 與 PipeWire（pipewire-pulse）都能用，
//! 引擎不必連結任何音訊函式庫。格式固定單聲道 float，重新取樣交給伺服器。

use std::io::{Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::process::{Child, Command, Stdio};

use anyhow::{Context, Result, bail};

use super::denoise::{HOP, SAMPLE_RATE};
use super::stream::{Drift, Processor, Queue, Shared};

const WAIT_MS: i32 = 1000;
/// 送音管線只留 4 KB（約 21 ms）：預設 64 KB 會多出三分之一秒延遲
const PIPE_BYTES: i32 = 4096;
const FORMAT: [&str; 3] = ["--format=float32le", "--channels=1", "--raw"];

// poll／fcntl 直接宣告，不為了兩個函式多一個依賴（std 本來就連結 libc）
#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}
pub const POLLIN: i16 = 0x1;
const POLLOUT: i16 = 0x4;
const F_SETPIPE_SZ: i32 = 1031;
unsafe extern "C" {
    fn poll(fds: *mut PollFd, count: std::ffi::c_ulong, timeout: i32) -> i32;
    fn fcntl(fd: i32, command: i32, ...) -> i32;
}

/// 等 fd 可讀／可寫；逾時回 false
pub fn ready(fd: RawFd, events: i16) -> Result<bool> {
    let mut entry = PollFd { fd, events, revents: 0 };
    match unsafe { poll(&mut entry, 1, WAIT_MS) } {
        n if n < 0 => {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted { Ok(false) } else { Err(error).context("poll") }
        }
        n => Ok(n > 0),
    }
}

/// Windows 要初始化 COM，Linux 沒有這回事
pub struct Com;

impl Com {
    pub fn start() -> Result<Self> {
        Ok(Self)
    }
}

pub fn realtime<T>(body: impl FnOnce() -> T) -> T {
    body()
}

/// 子程序跟著執行緒走：不論怎麼離開都收掉
pub struct Reap(pub Child);

impl Drop for Reap {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn tool(name: &str, rate: u32, args: &[String]) -> Result<Reap> {
    let mut command = Command::new(name);
    command.env("LC_ALL", "C").args(args).arg(format!("--rate={rate}")).args(FORMAT).stderr(Stdio::null());
    if name == "parec" {
        command.stdin(Stdio::null()).stdout(Stdio::piped());
    } else {
        command.stdin(Stdio::piped()).stdout(Stdio::null());
    }
    Ok(Reap(command.spawn().with_context(|| format!("starting {name} (is pulseaudio-utils installed?)"))?))
}

pub fn capture(id: &str, processor: &mut Processor, shared: &Shared) -> Result<()> {
    let mut child = tool("parec", SAMPLE_RATE, &[format!("--device={id}"), "--latency-msec=10".into()])?;
    let mut out = child.0.stdout.take().context("parec stdout")?;
    let (mut bytes, mut carry) = (vec![0u8; HOP * 4], Vec::<u8>::with_capacity(HOP * 8));
    let mut silent_waits = 0;
    while !shared.stopping() {
        if !ready(out.as_raw_fd(), POLLIN)? {
            silent_waits += 1;
            if silent_waits >= 3 {
                bail!("microphone stopped delivering audio");
            }
            continue;
        }
        silent_waits = 0;
        let read = out.read(&mut bytes)?;
        if read == 0 {
            bail!("parec exited");
        }
        carry.extend_from_slice(&bytes[..read]);
        let whole = carry.len() / 4 * 4;
        processor.push(carry[..whole].chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])), shared)?;
        carry.drain(..whole);
    }
    Ok(())
}

pub fn render(id: &str, queue: &Queue, shared: &Shared) -> Result<()> {
    let mut child = tool("pacat", SAMPLE_RATE, &["--playback".into(), format!("--device={id}"), "--latency-msec=20".into()])?;
    let mut input = child.0.stdin.take().context("pacat stdin")?;
    unsafe { fcntl(input.as_raw_fd(), F_SETPIPE_SZ, PIPE_BYTES) };
    let mut drift = Drift::default();
    let mut bytes = Vec::with_capacity(HOP * 4);
    while !shared.stopping() {
        // pacat 只在伺服器要資料時才讀，管線滿了就等：播放速度由虛擬麥克風那端決定
        if !ready(input.as_raw_fd(), POLLOUT)? {
            continue;
        }
        bytes.clear();
        let mut queue = queue.lock().unwrap_or_else(|e| e.into_inner());
        for _ in 0..HOP {
            bytes.extend(drift.next(&mut queue).to_le_bytes());
        }
        drop(queue);
        input.write_all(&bytes).context("pacat stopped taking audio")?;
    }
    Ok(())
}
