//! hub.rs 在 Linux 的共享記憶體與鎖：使用者自己的暫存區（放在記憶體裡）的檔案＋`flock`。程式當掉時系統會自動解鎖。

use std::fs::{File, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::PathBuf;

use anyhow::{Context, Result, bail, ensure};

/// 清暫存區的程式看到這個記號就不會刪
const KEEP: u32 = 0o1600;
const OPEN_TRIES: usize = 20;

pub fn now_ms() -> u64 {
    let mut at = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut at) };
    at.tv_sec as u64 * 1000 + at.tv_nsec as u64 / 1_000_000
}

fn place(kind: &str, tag: &str) -> PathBuf {
    let own = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|dir| dir.is_absolute() && dir.is_dir());
    let uid = unsafe { libc::getuid() };
    own.unwrap_or_else(|| "/dev/shm".into()).join(format!("axondeck-{uid}-cam-{kind}-{tag}"))
}

fn open(kind: &str, tag: &str) -> Result<(File, PathBuf)> {
    let path = place(kind, tag);
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(&path).context("camera hub file")?;
    // 退到大家共用的 /dev/shm 時，別人可能先放了同名的檔
    ensure!(file.metadata()?.uid() == unsafe { libc::getuid() }, "camera hub file belongs to someone else");
    unsafe { libc::fchmod(file.as_raw_fd(), KEEP) };
    Ok((file, path))
}

fn lock(file: &File, how: i32) -> bool {
    unsafe { libc::flock(file.as_raw_fd(), how) == 0 }
}

pub struct Memory {
    file: File,
    path: PathBuf,
    view: *mut libc::c_void,
    bytes: usize,
}

impl Memory {
    pub fn open(tag: &str, bytes: usize) -> Result<Self> {
        for _ in 0..OPEN_TRIES {
            let (file, path) = open("view", tag)?;
            // 沒有別人在用：上一次留下的內容不能信，清成全 0
            if lock(&file, libc::LOCK_EX | libc::LOCK_NB) {
                file.set_len(0)?;
            }
            file.set_len(bytes as u64)?;
            ensure!(lock(&file, libc::LOCK_SH), "camera hub lock");
            // 剛好碰到最後一個使用者關掉並刪檔：手上這份已經沒人看得到，重開一次
            if file.metadata()?.nlink() == 0 {
                continue;
            }
            let view = unsafe { libc::mmap(std::ptr::null_mut(), bytes, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, file.as_raw_fd(), 0) };
            ensure!(view != libc::MAP_FAILED, "camera hub mmap: {}", std::io::Error::last_os_error());
            return Ok(Self { file, path, view, bytes });
        }
        bail!("camera hub is busy")
    }

    pub fn ptr(&self) -> *mut u8 {
        self.view.cast()
    }
}

impl Drop for Memory {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.view, self.bytes) };
        // 最後一個用的人把檔案收掉
        if lock(&self.file, libc::LOCK_EX | libc::LOCK_NB) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub struct OwnerLock {
    file: File,
    owned: bool,
}

impl OwnerLock {
    pub fn open(tag: &str) -> Result<Self> {
        Ok(Self { file: open("owner", tag)?.0, owned: false })
    }

    pub fn try_acquire(&mut self) -> bool {
        self.owned = self.owned || lock(&self.file, libc::LOCK_EX | libc::LOCK_NB);
        self.owned
    }

    pub fn release(&mut self) {
        if std::mem::take(&mut self.owned) {
            lock(&self.file, libc::LOCK_UN);
        }
    }
}
