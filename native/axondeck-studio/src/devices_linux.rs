//! `devices`（Linux）：只有麥克風；鏡頭、顯示卡與虛擬鏡頭在 Linux 不支援，回空值讓頁面照 Windows 的格式讀。

use anyhow::Result;
use serde_json::{Value, json};

use crate::mic::devices;

pub fn run() -> Result<()> {
    let microphones: Vec<Value> = devices::list_inputs()?.iter().map(|e| json!({ "id": e.id, "name": e.name })).collect();
    let cable = devices::find_cable()?;
    crate::engine_io::emit(json!({
        "type": "devices",
        "microphones": microphones,
        "cameras": [],
        "gpus": [],
        "cable": cable.as_ref().map(|c| c.capture.name.clone()),
        "cableId": cable.as_ref().map(|c| c.capture.id.clone()),
        "vcam": null,
        "vcamName": null,
    }));
    Ok(())
}
