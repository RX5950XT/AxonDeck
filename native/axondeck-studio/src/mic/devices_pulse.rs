//! Linux 的音訊裝置：一律問 `pactl`（PulseAudio 與 PipeWire 的 pipewire-pulse 都吃這套）。
//!
//! 虛擬麥克風＝一個 null sink（我們把降噪後的聲音放進去）＋ 一個 remap source（把 sink 的
//! monitor 包成「麥克風」，Discord 這類程式的清單只列真正的輸入裝置，monitor 會被藏起來）。
//! 不用 root、不用驅動；音訊伺服器重開（登出、重開機）就會消失，引擎開著功能時會補建。

use std::process::Command;

use anyhow::{Context, Result, bail};

const SINK: &str = "axondeck_mic_sink";
const SOURCE: &str = "axondeck_mic";
const SINK_LABEL: &str = "AxonDeck 內部線路";
const SOURCE_LABEL: &str = "AxonDeck 麥克風";

pub struct Endpoint {
    pub id: String,
    pub name: String,
}

pub struct Cable {
    pub render: Endpoint,
    pub capture: Endpoint,
}

#[derive(Default, Debug, PartialEq)]
struct Source {
    name: String,
    description: String,
    monitor: bool,
}

fn pactl(args: &[&str]) -> Result<String> {
    let output = Command::new("pactl").env("LC_ALL", "C").args(args).output().context("running pactl (is pulseaudio-utils installed?)")?;
    if !output.status.success() {
        bail!("pactl {} failed: {}", args.join(" "), String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// `pactl list sources` 的長格式：每個 `Source #N` 一段，欄位縮排一層、屬性縮排兩層。
fn parse_sources(text: &str) -> Vec<Source> {
    let mut sources = Vec::new();
    for line in text.lines() {
        if line.starts_with("Source #") {
            sources.push(Source::default());
            continue;
        }
        let Some(current) = sources.last_mut() else { continue };
        let field = line.trim();
        if let Some(name) = field.strip_prefix("Name: ") {
            current.name = name.to_owned();
        } else if let Some(description) = field.strip_prefix("Description: ") {
            current.description = description.to_owned();
        } else if field == "device.class = \"monitor\"" {
            current.monitor = true;
        }
    }
    sources
}

/// `pactl list sources short`：一行一個，tab 分隔（編號、名稱、驅動、格式、狀態）。
fn short_sources() -> Result<Vec<(String, String)>> {
    Ok(pactl(&["list", "sources", "short"])?
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let name = fields.nth(1)?.to_owned();
            Some((name, fields.nth(2).unwrap_or_default().to_owned()))
        })
        .collect())
}

/// 真的麥克風：不含 monitor 與我們自己的虛擬麥克風。
pub fn list_inputs() -> Result<Vec<Endpoint>> {
    Ok(parse_sources(&pactl(&["list", "sources"])?)
        .into_iter()
        .filter(|s| !s.monitor && s.name != SOURCE && !s.name.is_empty())
        .map(|s| Endpoint { name: if s.description.is_empty() { s.name.clone() } else { s.description }, id: s.name })
        .collect())
}

/// 使用者沒挑就用系統預設；預設是虛擬麥克風或 monitor 時改挑第一支真的麥克風。
pub fn pick_input(wanted: &str) -> Result<Endpoint> {
    let mut inputs = list_inputs()?;
    let default = pactl(&["info"])?.lines().find_map(|l| l.strip_prefix("Default Source: ").map(str::to_owned)).unwrap_or_default();
    let found = inputs.iter().position(|e| e.id == wanted).or_else(|| inputs.iter().position(|e| e.id == default));
    match found {
        Some(index) => Ok(inputs.swap_remove(index)),
        None => inputs.into_iter().next().context("no physical microphone"),
    }
}

pub fn find_cable() -> Result<Option<Cable>> {
    let sources = short_sources()?;
    let has = |name: &str| sources.iter().any(|(n, _)| n == name);
    Ok((has(&format!("{SINK}.monitor")) && has(SOURCE)).then(|| Cable {
        render: Endpoint { id: SINK.to_owned(), name: SINK_LABEL.to_owned() },
        capture: Endpoint { id: SOURCE.to_owned(), name: SOURCE_LABEL.to_owned() },
    }))
}

/// 有程式正在從虛擬麥克風收音時，伺服器把它標成 RUNNING。
pub fn in_use(id: &str) -> Result<bool> {
    Ok(short_sources()?.iter().any(|(name, state)| name == id && state == "RUNNING"))
}

/// 缺哪個建哪個；已經有的不重建（Discord 正在用的那支不會被拔掉）。
pub fn ensure_cable() -> Result<Cable> {
    let sources = short_sources()?;
    let has = |name: &str| sources.iter().any(|(n, _)| n == name);
    if !has(&format!("{SINK}.monitor")) {
        pactl(&[
            "load-module",
            "module-null-sink",
            &format!("sink_name={SINK}"),
            "rate=48000",
            "channels=1",
            "channel_map=mono",
            &format!("sink_properties='device.description=\"{SINK_LABEL}\"'"),
        ])?;
    }
    if !has(SOURCE) {
        pactl(&[
            "load-module",
            "module-remap-source",
            &format!("master={SINK}.monitor"),
            &format!("source_name={SOURCE}"),
            "channels=1",
            "channel_map=mono",
            "master_channel_map=mono",
            &format!("source_properties='device.description=\"{SOURCE_LABEL}\"'"),
        ])?;
    }
    find_cable()?.context("virtual microphone did not appear")
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        /// 有幾個來源就讀到幾個，名稱、說明、是不是喇叭回錄都對
        #[test]
        fn every_source_is_read(wanted in prop::collection::vec(("[a-z_.-]{1,20}", "[a-zA-Z麥克風](.{0,20}[a-z)])?", any::<bool>()), 0..6), junk in ".{0,60}") {
            let wanted: Vec<Source> = wanted.into_iter().map(|(name, description, monitor)| Source { name, description, monitor }).collect();
            let text: String = wanted.iter().enumerate().map(|(i, s)| {
                let class = if s.monitor { "monitor" } else { "sound" };
                format!("Source #{i}\n\tState: IDLE\n\tName: {}\n\tDescription: {}\n\tProperties:\n\t\tdevice.class = \"{class}\"\n\n", s.name, s.description)
            }).collect();
            prop_assert_eq!(parse_sources(&text), wanted);
            parse_sources(&junk);
        }
    }
}
