//! ONNX Runtime 從使用者資料夾動態載入（Windows 是 DirectML 版，macOS／Linux 是官方 CPU 版）。

use std::path::Path;

use anyhow::{Context, Result};
use ort::environment::Environment;
#[cfg(windows)]
use ort::ep;
use ort::session::Session;
use std::sync::Arc;

#[cfg(windows)]
const LIBRARY: &str = "onnxruntime.dll";
#[cfg(target_os = "linux")]
const LIBRARY: &str = "libonnxruntime.so";
#[cfg(target_os = "macos")]
const LIBRARY: &str = "libonnxruntime.dylib";

pub struct Runtime {
    env: Arc<Environment>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Device {
    Cpu { threads: usize },
    Gpu { index: i32 },
}

impl Runtime {
    pub fn load(dir: &Path) -> Result<Self> {
        // DirectML.dll 要先載同資料夾那份：系統內建的版本太舊，onnxruntime 會拿到錯的
        #[cfg(windows)]
        {
            let directml = dir.join("DirectML.dll");
            if directml.exists() {
                let name = windows::core::HSTRING::from(directml.as_os_str());
                unsafe { windows::Win32::System::LibraryLoader::LoadLibraryW(&name) }.context("loading DirectML.dll")?;
            }
        }
        let env = ort::init_from(dir.join(LIBRARY)).with_context(|| format!("loading {LIBRARY}"))?.build()?;
        Ok(Self { env: Arc::new(env) })
    }

    pub fn session(&self, model: &Path, device: Device) -> Result<Session> {
        let threads = match device {
            Device::Cpu { threads } => threads,
            Device::Gpu { .. } => 1,
        };
        // 關掉 spinning：等工作時空轉會讓 CPU 用量多一截
        #[cfg_attr(not(windows), allow(unused_mut))]
        let mut builder = Session::builder(&self.env)?
            .with_intra_threads(threads)
            .and_then(|b| b.with_intra_op_spinning(false))
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        if let Device::Gpu { index } = device {
            #[cfg(windows)]
            {
                builder = builder
                    .with_memory_pattern(false)
                    .and_then(|b| b.with_execution_providers([ep::DirectML::default().with_device_id(index).build().error_on_failure()]))
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
            }
            #[cfg(not(windows))]
            anyhow::bail!("GPU {index} needs DirectML (Windows only)");
        }
        builder.commit_from_file(model).with_context(|| format!("loading {}", model.display()))
    }
}
