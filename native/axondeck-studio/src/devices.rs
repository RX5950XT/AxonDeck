//! `devices`：一次列出麥克風、鏡頭、顯示卡與虛擬裝置的安裝狀態。

use anyhow::Result;
use serde_json::{Value, json};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIFactory1};
use windows::Win32::Media::Audio::eCapture;

use crate::camera::{source, vcam};
use crate::mic::devices;

fn gpus() -> Result<Vec<Value>> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
        let mut seen = std::collections::HashSet::new();
        // 編號要跟 DXGI 順序一致（DirectML 認的就是這個）；軟體模擬的跳過，
        // 虛擬螢幕會讓同一張卡再出現一次，只留第一個
        Ok((0..)
            .map_while(|i| factory.EnumAdapters1(i).ok().map(|a| (i, a)))
            .filter_map(|(i, adapter)| {
                let info = adapter.GetDesc1().ok()?;
                let name = String::from_utf16_lossy(&info.Description);
                let real = info.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0;
                (real && seen.insert(name.clone())).then(|| json!({ "index": i, "name": name.trim_end_matches('\0') }))
            })
            .collect())
    }
}

pub fn run() -> Result<()> {
    let _media = source::MediaRuntime::start()?;
    let microphones: Vec<Value> =
        devices::list(eCapture)?.iter().filter(|e| !e.is_virtual()).map(|e| json!({ "id": e.id, "name": e.name })).collect();
    let cameras: Vec<Value> = source::list().unwrap_or_default().iter().map(|d| json!({ "id": d.id, "name": d.name })).collect();
    let cable = devices::find_cable()?;
    crate::engine_io::emit(json!({
        "type": "devices",
        "microphones": microphones,
        "cameras": cameras,
        "gpus": gpus().unwrap_or_default(),
        "cable": cable.as_ref().map(|c| c.capture.name.clone()),
        "cableId": cable.as_ref().map(|c| c.capture.id.clone()),
        "vcam": vcam::status(),
        "vcamName": source::listed_name(axondeck_vcam_shared::FRIENDLY_NAME),
    }));
    Ok(())
}
