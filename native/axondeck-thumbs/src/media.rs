//! Windows 做不出縮圖的影音圖片：交給內建 mpv（影片、音樂封面）與 magick（圖片），參數跟
//! src/main/explorer/media-thumbs.js 同一組。工具在 `MediaDir`（登記時寫進 CLSID 機碼）。
use crate::bitmap::{self, Thumb};
use crate::formats::Group;
use std::ffi::OsString;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
const TIMEOUT: Duration = Duration::from_secs(20);
/// 檔案總管一次會要很多張：同時最多開這麼多個解碼程序
const MAX_RUNNING: u32 = 3;

static RUNNING: (Mutex<u32>, Condvar) = (Mutex::new(0), Condvar::new());
static SERIAL: AtomicU32 = AtomicU32::new(0);

struct Slot;
impl Slot {
    fn take() -> Option<Self> {
        let (lock, ready) = &RUNNING;
        let mut count = lock.lock().ok()?;
        while *count >= MAX_RUNNING { count = ready.wait(count).ok()?; }
        *count += 1;
        Some(Slot)
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        let (lock, ready) = &RUNNING;
        if let Ok(mut count) = lock.lock() { *count -= 1; }
        ready.notify_one();
    }
}

/// 暫存資料夾只有一層：逐檔刪再刪資料夾，不用遞迴刪除
struct Work(PathBuf);
impl Work {
    fn new() -> Option<Self> {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
        let name = format!("axondeck-thumb-{}-{}-{stamp}", std::process::id(), SERIAL.fetch_add(1, Ordering::Relaxed));
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir(&dir).ok()?;
        Some(Work(dir))
    }
    fn first_file(&self) -> Option<PathBuf> {
        std::fs::read_dir(&self.0).ok()?.flatten().map(|entry| entry.path()).find(|path| path.is_file())
    }
}
impl Drop for Work {
    fn drop(&mut self) {
        if let Ok(entries) = std::fs::read_dir(&self.0) {
            for entry in entries.flatten() { let _ = std::fs::remove_file(entry.path()); }
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn run(exe: &Path, args: &[OsString], env: &[(&str, &Path)]) {
    let mut command = Command::new(exe);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    for (key, value) in env { command.env(key, value); }
    let Ok(mut child) = command.spawn() else { return };
    let deadline = Instant::now() + TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
    }
}

fn mpv_args(group: Group, file: &Path, edge: u32, out: &Path) -> Vec<OsString> {
    let mut args: Vec<OsString> = [
        "--no-config", "--no-terminal", "--load-scripts=no", "--cover-art-auto=no", "--audio-file-auto=no", "--sub-auto=no",
        "--audio=no", "--sub=no", "--hwdec=no", "--hr-seek=no", "--vd-lavc-threads=2",
        if group == Group::Audio { "--image-display-duration=0" } else { "--start=10%" },
        "--frames=1", "--vo=image", "--vo-image-format=jpg", "--vo-image-jpeg-quality=85",
    ].iter().map(OsString::from).collect();
    let mut outdir = OsString::from("--vo-image-outdir=");
    outdir.push(out);
    args.push(outdir);
    args.push(format!("--vf=lavfi=[scale={edge}:{edge}:force_original_aspect_ratio=decrease]").into());
    args.push("--".into());
    args.push(file.into());
    args
}

fn magick_args(ext: &str, file: &Path, edge: u32, out: &Path) -> Vec<OsString> {
    let mut args: Vec<OsString> = ["-limit", "memory", "256MiB", "-limit", "map", "512MiB", "-limit", "disk", "1GiB",
        "-limit", "time", "15", "-limit", "thread", "2"].iter().map(OsString::from).collect();
    let mut input = OsString::from(if ext == "svg" || ext == "svgz" { "MSVG:" } else { "" });
    input.push(file);
    input.push("[0]");
    args.push(input);
    for arg in ["-auto-orient", "-thumbnail", &format!("{edge}x{edge}>"), "-strip"] { args.push(arg.into()); }
    let mut output = OsString::from("PNG32:");
    output.push(out.join("thumb.png"));
    args.push(output);
    args
}

pub fn thumb(tools: &Path, group: Group, ext: &str, file: &Path, edge: u32) -> Option<Thumb> {
    let _slot = Slot::take()?;
    let work = Work::new()?;
    // 不看結束碼：mpv 逾時被砍前可能已經寫出一張，有檔案就試著讀（讀不了 WIC 自己會失敗）
    if group == Group::Image {
        run(&tools.join("magick.exe"), &magick_args(ext, file, edge, &work.0),
            &[("MAGICK_CONFIGURE_PATH", tools), ("MAGICK_TEMPORARY_PATH", &work.0)]);
    } else {
        run(&tools.join("mpv.exe"), &mpv_args(group, file, edge, &work.0), &[]);
    }
    bitmap::load(&work.first_file()?)
}
