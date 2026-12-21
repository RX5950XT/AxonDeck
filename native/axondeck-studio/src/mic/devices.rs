//! 音訊端點：列出麥克風、找虛擬音源線、看虛擬麥克風有沒有人在用。

use anyhow::{Context, Result};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, CoTaskMemFree, STGM_READ};
use windows::core::{HSTRING, Interface};

/// 虛擬音源線的播放端（我們寫進去）與錄音端（別的程式拿來當麥克風）名稱。
/// 播放端開頭與錄音端開頭一一對應。
const CABLES: [(&str, &str); 4] = [
    ("AxonDeck 內部線路 (VB-Audio Virtual Cable", "AxonDeck 麥克風 (VB-Audio Virtual Cable"),
    ("CABLE Input (VB-Audio Virtual Cable", "CABLE Output (VB-Audio Virtual Cable"),
    ("Line 1 (Virtual Audio Cable", "Line 1 (Virtual Audio Cable"),
    ("VoiceMeeter Input (VB-Audio", "VoiceMeeter Output (VB-Audio"),
];
/// 別家軟體生出來的麥克風：拿它當來源等於降噪兩次，或收到一片空白
const VIRTUAL: [&str; 7] = ["NVIDIA Broadcast", "VB-Audio", "Virtual Audio", "Oculus Virtual", "Steam Streaming", "Voicemod", "Krisp"];

pub struct Endpoint {
    pub id: String,
    pub name: String,
}

impl Endpoint {
    pub fn is_virtual(&self) -> bool {
        VIRTUAL.iter().any(|v| self.name.contains(v))
    }
}

pub struct Cable {
    pub render: Endpoint,
    pub capture: Endpoint,
}

pub fn enumerator() -> Result<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.context("MMDeviceEnumerator")
}

pub fn describe(device: &IMMDevice) -> Result<Endpoint> {
    unsafe {
        let raw = device.GetId()?;
        let id = raw.to_string();
        CoTaskMemFree(Some(raw.0.cast()));
        let name = device.OpenPropertyStore(STGM_READ)?.GetValue(&PKEY_Device_FriendlyName)?.to_string();
        Ok(Endpoint { id: id?, name })
    }
}

pub fn list(flow: EDataFlow) -> Result<Vec<Endpoint>> {
    unsafe {
        let devices = enumerator()?.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)?;
        Ok((0..devices.GetCount()?).filter_map(|i| devices.Item(i).ok().and_then(|d| describe(&d).ok())).collect())
    }
}

pub fn open(id: &str) -> Result<IMMDevice> {
    unsafe { enumerator()?.GetDevice(&HSTRING::from(id)) }.context("opening audio endpoint")
}

/// 使用者沒挑就用系統預設；預設是虛擬裝置（例如 NVIDIA Broadcast）時改挑第一支真的麥克風。
pub fn pick_input(wanted: &str) -> Result<Endpoint> {
    let inputs = list(eCapture)?;
    if let Some(found) = inputs.iter().position(|e| e.id == wanted) {
        return Ok(inputs.into_iter().nth(found).expect("index from position"));
    }
    let default = unsafe { enumerator()?.GetDefaultAudioEndpoint(eCapture, eCommunications) }.ok().and_then(|d| describe(&d).ok());
    if let Some(default) = default.filter(|d| !d.is_virtual()) {
        return Ok(default);
    }
    inputs.into_iter().find(|e| !e.is_virtual()).context("no physical microphone")
}

pub fn find_cable() -> Result<Option<Cable>> {
    let (renders, captures) = (list(eRender)?, list(eCapture)?);
    for (render_name, capture_name) in CABLES {
        let render = renders.iter().find(|e| e.name.starts_with(render_name));
        let capture = captures.iter().find(|e| e.name.starts_with(capture_name));
        if let (Some(r), Some(c)) = (render, capture) {
            return Ok(Some(Cable {
                render: Endpoint { id: r.id.clone(), name: r.name.clone() },
                capture: Endpoint { id: c.id.clone(), name: c.name.clone() },
            }));
        }
    }
    Ok(None)
}

/// 有沒有程式正在從這個端點錄音（自己不算）。
pub fn in_use(id: &str) -> Result<bool> {
    unsafe {
        let manager: IAudioSessionManager2 = open(id)?.Activate(CLSCTX_ALL, None)?;
        let sessions = manager.GetSessionEnumerator()?;
        let own = std::process::id();
        for index in 0..sessions.GetCount()? {
            let session = sessions.GetSession(index)?;
            let owner = session.cast::<IAudioSessionControl2>().and_then(|s| s.GetProcessId()).unwrap_or(0);
            if owner != own && session.GetState()? == AudioSessionStateActive {
                return Ok(true);
            }
        }
        Ok(false)
    }
}
