//! AxonDeck 收音與鏡頭引擎。每個子命令一個程序，彼此獨立：
//! `mic`（降噪 → 虛擬麥克風）、`camera`（去背／自動置中 → 虛擬鏡頭）、`hands`（鏡頭 → 手的 21 點，手勢滑鼠用）、`devices`（列裝置）、
//! `kws`（Axon 喚醒詞）、
//! `guard-defaults`（裝虛擬麥克風時護住預設喇叭）、`name-cable`（替它改名）、`install-vcam`／`uninstall-vcam`（提權執行一次）。
//! Linux 只有麥克風與喚醒詞：`install-cable` 在 PulseAudio／PipeWire 建虛擬麥克風，其餘鏡頭相關的子命令不存在。
//! macOS 只有喚醒詞：`kws`、`devices`。

#[cfg(windows)]
mod camera;
#[cfg_attr(target_os = "linux", path = "devices_linux.rs")]
#[cfg_attr(target_os = "macos", path = "devices_darwin.rs")]
mod devices;
mod engine_io;
#[cfg(windows)]
mod gaze;
#[cfg(windows)]
mod hands;
mod kws;
#[cfg(not(target_os = "macos"))]
mod mic;
#[cfg(not(target_os = "macos"))]
mod runtime;

use std::path::PathBuf;

use anyhow::{Context, Result, bail};

fn option(name: &str) -> Result<PathBuf> {
    let mut args = std::env::args_os();
    args.find(|a| a == name).and(args.next()).map(PathBuf::from).with_context(|| format!("missing {name}"))
}

fn run() -> Result<()> {
    match std::env::args().nth(1).as_deref() {
        #[cfg(not(target_os = "macos"))]
        Some("mic") => mic::run(&option("--runtime")?, &option("--model")?),
        #[cfg(windows)]
        Some("camera") => camera::run(&option("--runtime")?, &option("--models")?),
        #[cfg(windows)]
        Some("hands") => hands::run(&option("--runtime")?, &option("--models")?),
        #[cfg(windows)]
        Some("gaze") => gaze::run(&option("--runtime")?, &option("--model")?),
        Some("kws") => kws::run(&option("--lib")?, &option("--model-dir")?, &option("--keywords-file")?),
        Some("devices") => devices::run(),
        #[cfg(windows)]
        Some("guard-defaults") => mic::guard_defaults(),
        #[cfg(windows)]
        Some("name-cable") => mic::name_cable(),
        #[cfg(windows)]
        Some("install-vcam") => camera::vcam::install(),
        #[cfg(windows)]
        Some("uninstall-vcam") => camera::vcam::uninstall(),
        #[cfg(target_os = "linux")]
        Some("install-cable") => mic::devices::ensure_cable().map(drop),
        #[cfg(not(target_os = "macos"))]
        Some("enhance") => mic::enhance_file(&option("--runtime")?, &option("--model")?, &option("--in")?, &option("--out")?),
        other => bail!("unknown command {other:?}"),
    }
}

fn main() {
    if let Err(error) = run() {
        engine_io::emit_error("FATAL", &error);
        std::process::exit(1);
    }
}
