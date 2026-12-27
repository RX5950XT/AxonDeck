//! 框的讀寫；跟 `src/main/remote/relay-wire.js`、手機的 `RelayWire.kt` 是同一份約定。

use std::{io, sync::Arc};

use tokio::io::{AsyncRead, AsyncReadExt};

/** 一則 Noise 訊息最多 65535，再加上種類與頻道編號 */
pub const MAX_FRAME: usize = 65535 + 16;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Kind {
    Hello = 1,
    Host = 2,
    Join = 3,
    Ready = 4,
    Linked = 5,
    Waiting = 6,
    Open = 7,
    Data = 8,
    Close = 9,
    Ping = 10,
    Pong = 11,
    Error = 15,
}

impl Kind {
    fn from(raw: u8) -> Option<Self> {
        Some(match raw {
            2 => Self::Host,
            3 => Self::Join,
            8 => Self::Data,
            9 => Self::Close,
            10 => Self::Ping,
            _ => return None,
        })
    }
}

pub fn frame(kind: Kind, parts: &[&[u8]]) -> Arc<[u8]> {
    let size = 1 + parts.iter().map(|part| part.len()).sum::<usize>();
    let mut out = Vec::with_capacity(4 + size);
    out.extend_from_slice(&(size as u32).to_be_bytes());
    out.push(kind as u8);
    for part in parts {
        out.extend_from_slice(part);
    }
    out.into()
}

pub async fn read_frame(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<(Kind, Vec<u8>)> {
    let size = reader.read_u32().await? as usize;
    if size == 0 || size > MAX_FRAME {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let kind = Kind::from(reader.read_u8().await?).ok_or(io::ErrorKind::InvalidData)?;
    let mut body = vec![0; size - 1];
    reader.read_exact(&mut body).await?;
    Ok((kind, body))
}
