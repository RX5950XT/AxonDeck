//! `devices`（macOS）：麥克風（喚醒詞用）與鏡頭（手勢滑鼠、扭頭跟隨用）；降噪與虛擬裝置在 macOS 不支援，回空值讓頁面照 Windows 的格式讀。

use std::ffi::c_void;
use std::ptr::{self, NonNull};

use anyhow::{Context, Result, ensure};
use objc2_core_audio::{
    AudioObjectGetPropertyData, AudioObjectGetPropertyDataSize, AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyScope,
    AudioObjectPropertySelector, kAudioDevicePropertyDeviceUID, kAudioDevicePropertyIsHidden, kAudioDevicePropertyStreams,
    kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDevices, kAudioObjectPropertyElementMain, kAudioObjectPropertyName,
    kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyScopeInput, kAudioObjectSystemObject,
};
use objc2_core_foundation::{CFRetained, CFString};
use serde_json::{Value, json};

const SYSTEM: AudioObjectID = kAudioObjectSystemObject as AudioObjectID;

pub struct Endpoint {
    pub id: String,
    pub name: String,
}

fn address(selector: AudioObjectPropertySelector, scope: AudioObjectPropertyScope) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress { mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain }
}

fn size_of_property(object: AudioObjectID, at: &AudioObjectPropertyAddress) -> Result<u32> {
    let mut bytes = 0u32;
    let status = unsafe { AudioObjectGetPropertyDataSize(object, NonNull::from(at), 0, ptr::null(), NonNull::from(&mut bytes)) };
    ensure!(status == 0, "AudioObjectGetPropertyDataSize failed ({status})");
    Ok(bytes)
}

/// 讀進呼叫端準備好的空間；回實際寫了幾個 byte
fn read_into(object: AudioObjectID, at: &AudioObjectPropertyAddress, out: NonNull<c_void>, capacity: u32) -> Result<u32> {
    let mut bytes = capacity;
    let status = unsafe { AudioObjectGetPropertyData(object, NonNull::from(at), 0, ptr::null(), NonNull::from(&mut bytes), out) };
    ensure!(status == 0, "AudioObjectGetPropertyData failed ({status})");
    Ok(bytes)
}

fn number(object: AudioObjectID, selector: AudioObjectPropertySelector) -> Result<u32> {
    let mut value = 0u32;
    read_into(object, &address(selector, kAudioObjectPropertyScopeGlobal), NonNull::from(&mut value).cast(), 4)?;
    Ok(value)
}

fn text(object: AudioObjectID, selector: AudioObjectPropertySelector) -> Result<String> {
    let mut value: *mut CFString = ptr::null_mut();
    let at = address(selector, kAudioObjectPropertyScopeGlobal);
    read_into(object, &at, NonNull::from(&mut value).cast(), size_of::<*mut CFString>() as u32)?;
    let value = NonNull::new(value).context("empty device text")?;
    // 系統給的這份由我們負責放掉
    Ok(unsafe { CFRetained::from_raw(value) }.to_string())
}

fn describe(device: AudioObjectID) -> Result<Endpoint> {
    Ok(Endpoint { id: text(device, kAudioDevicePropertyDeviceUID)?, name: text(device, kAudioObjectPropertyName)? })
}

/// 能收音的裝置：有「輸入」的聲道，而且系統沒把它藏起來
fn is_input(device: AudioObjectID) -> bool {
    let has_input = size_of_property(device, &address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)).is_ok_and(|bytes| bytes > 0);
    has_input && number(device, kAudioDevicePropertyIsHidden).unwrap_or(0) == 0
}

pub fn list_inputs() -> Result<Vec<Endpoint>> {
    let at = address(kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal);
    let bytes = size_of_property(SYSTEM, &at)?;
    let mut ids = vec![0 as AudioObjectID; bytes as usize / size_of::<AudioObjectID>()];
    let Some(first) = ids.first_mut() else { return Ok(Vec::new()) };
    let written = read_into(SYSTEM, &at, NonNull::from(first).cast(), bytes)?;
    ids.truncate(written as usize / size_of::<AudioObjectID>());
    Ok(ids.into_iter().filter(|id| is_input(*id)).filter_map(|id| describe(id).ok()).collect())
}

/// 使用者沒挑（或挑的不在了）就用系統預設，再不行用第一支
pub fn pick_input(wanted: &str) -> Result<Endpoint> {
    let mut inputs = list_inputs()?;
    let default = number(SYSTEM, kAudioHardwarePropertyDefaultInputDevice).and_then(describe).map(|e| e.id).unwrap_or_default();
    let found = inputs.iter().position(|e| e.id == wanted).or_else(|| inputs.iter().position(|e| e.id == default));
    match found {
        Some(index) => Ok(inputs.swap_remove(index)),
        None => inputs.into_iter().next().context("no microphone"),
    }
}

pub fn run() -> Result<()> {
    let microphones: Vec<Value> = list_inputs()?.iter().map(|e| json!({ "id": e.id, "name": e.name })).collect();
    let cameras: Vec<Value> = crate::camera::source::list().unwrap_or_default().iter().map(|d| json!({ "id": d.id, "name": d.name })).collect();
    crate::engine_io::emit(json!({
        "type": "devices",
        "microphones": microphones,
        "cameras": cameras,
        "gpus": [],
        "cable": null,
        "cableId": null,
        "vcam": null,
        "vcamName": null,
    }));
    Ok(())
}
