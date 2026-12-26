//! `devices`（Linux）：麥克風與鏡頭；顯示卡與虛擬鏡頭用不到，回空值讓頁面照 Windows 的格式讀。

use anyhow::Result;
use serde_json::{Value, json};

use crate::camera::source;
use crate::mic::devices;

pub fn run() -> Result<()> {
    // 音訊服務沒開時還是要列得出鏡頭
    let inputs = devices::list_inputs().unwrap_or_else(|error| {
        eprintln!("microphones: {error:#}");
        Vec::new()
    });
    let microphones: Vec<Value> = inputs.iter().map(|e| json!({ "id": e.id, "name": e.name })).collect();
    let cameras: Vec<Value> = source::list().unwrap_or_default().iter().map(|d| json!({ "id": d.id, "name": d.name })).collect();
    let cable = devices::find_cable().unwrap_or_default();
    crate::engine_io::emit(json!({
        "type": "devices",
        "microphones": microphones,
        "cameras": cameras,
        "gpus": [],
        "cable": cable.as_ref().map(|c| c.capture.name.clone()),
        "cableId": cable.as_ref().map(|c| c.capture.id.clone()),
        "vcam": null,
        "vcamName": null,
    }));
    Ok(())
}
