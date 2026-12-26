//! 喚醒詞收音（Linux）：`parec` 收 16 kHz 單聲道，PulseAudio 與 PipeWire 都吃這套；重新取樣交給伺服器。

use std::io::Read;
use std::os::fd::AsRawFd;
use std::process::ChildStdout;

use anyhow::{Context, Result, bail};

use super::{PACKET, SAMPLE_RATE};
use crate::mic::backend::{POLLIN, Reap, ready, tool};
use crate::mic::devices;
pub use crate::mic::stream::Com;

/// `ready` 每次最多等 1 秒；連續這麼多次都沒聲音就當麥克風不見了，重新開
const MAX_SILENT_WAITS: u32 = 3;

pub struct Mic {
    pub name: String,
    out: ChildStdout,
    pending: Vec<u8>,
    silent_waits: u32,
    /// 放最後才收掉：先關讀的那一端
    _child: Reap,
}

/// 使用者挑的麥克風（含 AxonDeck 降噪麥克風）；沒挑、或挑的不在了，就用實體麥克風
fn pick(wanted_id: &str) -> Result<devices::Endpoint> {
    match devices::find_cable()? {
        Some(cable) if cable.capture.id == wanted_id => Ok(cable.capture),
        _ => devices::pick_input(wanted_id),
    }
}

impl Mic {
    pub fn open(wanted_id: &str) -> Result<Self> {
        let device = pick(wanted_id)?;
        let mut child = tool("parec", SAMPLE_RATE, &[format!("--device={}", device.id), "--latency-msec=20".into()])?;
        let out = child.0.stdout.take().context("parec stdout")?;
        Ok(Self { name: device.name, out, pending: Vec::new(), silent_waits: 0, _child: child })
    }

    /// 等一小段聲音，一包一包交出去；時間到還沒有就回 false
    pub fn read(&mut self, packet: &mut dyn FnMut(&mut [f32])) -> Result<bool> {
        if !ready(self.out.as_raw_fd(), POLLIN)? {
            self.silent_waits += 1;
            if self.silent_waits >= MAX_SILENT_WAITS {
                bail!("microphone stopped delivering audio");
            }
            return Ok(false);
        }
        self.silent_waits = 0;
        let mut bytes = [0u8; PACKET * 4 * 4];
        let read = self.out.read(&mut bytes)?;
        if read == 0 {
            bail!("parec exited");
        }
        self.pending.extend_from_slice(&bytes[..read]);
        let whole = self.pending.len() / (PACKET * 4) * (PACKET * 4);
        for chunk in self.pending[..whole].chunks_exact(PACKET * 4) {
            let mut samples: Vec<f32> = chunk.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
            packet(&mut samples);
        }
        self.pending.drain(..whole);
        Ok(true)
    }
}
