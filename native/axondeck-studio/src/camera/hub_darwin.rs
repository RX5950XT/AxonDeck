//! macOS 本來就讓好幾個程式同時用同一顆鏡頭，不用像 Windows／Linux（hub.rs）自己分享畫面。

use anyhow::Result;

use super::image::Image;
use super::source::{Camera, Shutter};

pub struct SharedCamera(Camera);

impl SharedCamera {
    pub fn open(wanted: &str, wanted_width: u32, _is_vcam: bool) -> Result<Self> {
        Camera::open(wanted, wanted_width).map(Self)
    }

    /// 沒有虛擬鏡頭，不會有人因為調暗而受影響
    pub fn vcam_active(&self) -> bool {
        false
    }

    pub fn is_producer(&self) -> bool {
        true
    }

    pub fn shutter(&self) -> Option<Shutter> {
        self.0.shutter()
    }

    pub fn read(&mut self, frame: &mut Image) -> Result<()> {
        self.0.read(frame)
    }
}
