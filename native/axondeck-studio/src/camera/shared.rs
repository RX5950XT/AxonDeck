//! macOS／Linux 的鏡頭：只有手勢滑鼠與扭頭跟隨要用的「讀畫面」。去背、置中、虛擬鏡頭只有 Windows（mod.rs）。

#[cfg(target_os = "linux")]
mod exposure;
#[cfg_attr(target_os = "macos", path = "hub_darwin.rs")]
mod hub;
#[allow(dead_code)]
pub mod image;
pub mod lens;
pub mod light;
mod pick;
#[cfg_attr(target_os = "linux", path = "source_linux.rs")]
#[cfg_attr(target_os = "macos", path = "source_darwin.rs")]
pub mod source;
mod usage;

pub use usage::Use;
