//! 虛擬鏡頭：安裝（提權一次）、向 Windows 註冊、送影格。改自 CamLights（Apache-2.0）。
//!
//! 有程式在用鏡頭時 Frame Server 會一直抓著 DLL，覆寫不了；所以檔名帶內容雜湊，
//! 新版裝成新檔名，舊檔沒人用了再刪。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use axondeck_vcam_shared::{CLSID_STRING, FRIENDLY_NAME, FrameChannel, nv12_len};
use windows::Win32::Media::MediaFoundation::{
    IMFVirtualCamera, MFCreateVirtualCamera, MFVirtualCameraAccess_AllUsers, MFVirtualCameraLifetime_System, MFVirtualCameraType_SoftwareCameraSource,
};
use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
use windows::core::{HSTRING, PCWSTR};

use super::image::{Image, to_nv12};
use super::source::{self, MediaRuntime};

const DLL_NAME: &str = "axondeck_vcam.dll";
const PREFIX: &str = "axondeck_vcam-";
const CHANNEL_RETRY: Duration = Duration::from_millis(500);

fn installed_name() -> Result<(PathBuf, String)> {
    let bundled = std::env::current_exe()?.with_file_name(DLL_NAME);
    let bytes = std::fs::read(&bundled).with_context(|| format!("reading {}", bundled.display()))?;
    let hash = bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &b| (h ^ b as u64).wrapping_mul(0x0100_0000_01b3));
    Ok((bundled, format!("{PREFIX}{hash:016x}.dll")))
}

fn install_dir() -> Result<PathBuf> {
    let base = std::env::var_os("CommonProgramFiles").context("CommonProgramFiles is not set")?;
    Ok(Path::new(&base).join("AxonDeck").join("VirtualCamera"))
}

fn regsvr32(dll: &Path, extra: &[&str]) -> Result<()> {
    let system = std::env::var_os("SystemRoot").context("SystemRoot is not set")?;
    let status = Command::new(Path::new(&system).join(r"System32\regsvr32.exe")).arg("/s").args(extra).arg(dll).status()?;
    ensure!(status.success(), "regsvr32 {} failed with {status}", dll.display());
    Ok(())
}

fn remove_copies(dir: &Path, keep: Option<&Path>) {
    for path in std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path()) {
        let ours = path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(PREFIX) && n.ends_with(".dll"));
        if ours && Some(path.as_path()) != keep {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// 系統層級的登記：重開機、AxonDeck 沒開都還在清單裡。參數一樣就會拿到同一支。
fn system_camera() -> Result<IMFVirtualCamera> {
    let (name, class) = (HSTRING::from(FRIENDLY_NAME), HSTRING::from(CLSID_STRING));
    unsafe {
        MFCreateVirtualCamera(MFVirtualCameraType_SoftwareCameraSource, MFVirtualCameraLifetime_System, MFVirtualCameraAccess_AllUsers, &name, &class, None)
    }
    .context("MFCreateVirtualCamera")
}

pub fn install() -> Result<()> {
    let _media = MediaRuntime::start()?;
    let (bundled, name) = installed_name()?;
    let dir = install_dir()?;
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(name);
    if !target.exists() {
        std::fs::copy(&bundled, &target).with_context(|| format!("writing {}", target.display()))?;
    }
    regsvr32(&target, &[])?;
    unsafe { system_camera()?.Start(None) }.context("starting the virtual camera")?;
    remove_copies(&dir, Some(&target));
    Ok(())
}

pub fn uninstall() -> Result<()> {
    let _media = MediaRuntime::start()?;
    if let Some(registered) = registered() {
        unsafe { system_camera()?.Remove() }.context("removing the virtual camera")?;
        regsvr32(&registered, &["/u"])?;
    }
    let dir = install_dir()?;
    remove_copies(&dir, None);
    // 空的才刪得掉，裡面還有別的東西就留著
    for empty in dir.ancestors().take(2) {
        let _ = std::fs::remove_dir(empty);
    }
    Ok(())
}

fn registered() -> Option<PathBuf> {
    let key = HSTRING::from(format!(r"Software\Classes\CLSID\{CLSID_STRING}\InprocServer32"));
    let mut buffer = [0u16; 1024];
    let mut bytes = (buffer.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, &key, PCWSTR::null(), RRF_RT_REG_SZ, None, Some(buffer.as_mut_ptr().cast()), Some(&mut bytes))
    };
    let path = status.is_ok().then(|| PathBuf::from(String::from_utf16_lossy(&buffer[..(bytes as usize / 2).saturating_sub(1)])))?;
    path.exists().then_some(path)
}

/// `missing`（也包含使用者從 Windows 設定把鏡頭移除）／`outdated`（App 更新後 DLL 變了）／`ready`
pub fn status() -> &'static str {
    let Some(path) = registered().filter(|_| source::listed_name(FRIENDLY_NAME).is_some()) else { return "missing" };
    let current = installed_name().is_ok_and(|(_, name)| path.file_name().is_some_and(|f| f == name.as_str()));
    if current { "ready" } else { "outdated" }
}

/// 送影格給虛擬鏡頭的通道。鏡頭本身在安裝時就登記進系統，引擎開不開都在清單裡。
#[derive(Default)]
pub struct VirtualCamera {
    channel: Option<FrameChannel>,
    tried_at: Option<Instant>,
    nv12: Vec<u8>,
}

impl VirtualCamera {
    /// 正在看的程式選的解析度；沒人看是 None。
    pub fn client(&mut self) -> Option<(usize, usize)> {
        if self.channel.is_none() && self.tried_at.is_none_or(|t| t.elapsed() >= CHANNEL_RETRY) {
            // 共用記憶體由 Frame Server 那邊建立，第一個程式開鏡頭之後才會有
            self.tried_at = Some(Instant::now());
            self.channel = FrameChannel::open().ok();
        }
        self.channel.as_ref()?.active_request().map(|(w, h)| (w as usize, h as usize))
    }

    pub fn send(&mut self, frame: &Image) {
        let Some(channel) = &self.channel else { return };
        let (width, height) = (frame.width as u32, frame.height as u32);
        self.nv12.resize(nv12_len(width, height), 0);
        to_nv12(frame, &mut self.nv12);
        channel.write_frame(width, height, |out| out.copy_from_slice(&self.nv12));
    }
}
