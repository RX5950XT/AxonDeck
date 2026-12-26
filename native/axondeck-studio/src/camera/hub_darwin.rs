//! macOS 本來就讓好幾個程式同時用同一顆鏡頭，不用像 Windows／Linux（hub.rs）自己分享畫面。

use anyhow::Result;

use super::image::Image;
use super::source::Camera;
use super::Use;

pub struct SharedCamera(Camera);

impl SharedCamera {
    pub fn open(wanted: &str, wanted_width: u32, _purpose: Use) -> Result<Self> {
        Camera::open(wanted, wanted_width).map(Self)
    }

    /// macOS 不讓程式改內建鏡頭的曝光
    pub fn nudge(&self, _by: i32) {}

    pub fn read(&mut self, frame: &mut Image) -> Result<()> {
        self.0.read(frame)
    }
}
