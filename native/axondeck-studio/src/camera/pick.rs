//! 選哪顆鏡頭、哪種畫面大小；三個平台共用。

use anyhow::{Context, Result};

/// 別家的虛擬鏡頭：拿來當來源會變成鏡頭照鏡頭
const VIRTUAL: [&str; 4] = ["NVIDIA Broadcast", "OBS Virtual", "Unity Video", "Virtual Camera"];

pub struct Device {
    pub id: String,
    pub name: String,
}

impl AsRef<Device> for Device {
    fn as_ref(&self) -> &Device {
        self
    }
}

pub fn is_real(name: &str) -> bool {
    !VIRTUAL.iter().any(|v| name.contains(v))
}

/// 使用者挑的；沒挑或不在了就用第一顆。先比代號、再比名稱，最後才比開頭（網頁看到的名稱後面會多廠商代號）——
/// 不然「USB Camera」會搶走「USB Camera 2」。
pub fn choose<T: AsRef<Device>>(devices: Vec<T>, wanted: &str) -> Result<T> {
    let rules: [fn(&Device, &str) -> bool; 3] = [|d, wanted| d.id == wanted, |d, wanted| d.name == wanted, |d, wanted| wanted.starts_with(&d.name)];
    let found = rules.iter().filter(|_| !wanted.is_empty()).find_map(|rule| devices.iter().position(|d| rule(d.as_ref(), wanted)));
    devices.into_iter().nth(found.unwrap_or(0)).context("no camera")
}

/// 先要 24 fps 以上、寬度到得了 `wanted`，再挑最接近的大小，最後偏好沒壓縮的。
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn grade((width, height): (u32, u32), fps: f32, raw: bool, wanted: u32) -> (bool, bool, i64, bool) {
    let distance = (i64::from(width) - i64::from(wanted)).abs() + (i64::from(height) - i64::from(wanted) * 9 / 16).abs();
    (fps >= 24.0, width >= wanted, -distance - i64::from(fps > 31.0), raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_the_first_camera() {
        let devices = || [("1", "Cam A"), ("2", "Cam B"), ("3", "Cam B 2")].map(|(id, name)| Device { id: id.into(), name: name.into() }).into();
        for (wanted, id) in [("", "1"), ("2", "2"), ("Cam B (046d:0825)", "2"), ("Cam B 2", "3"), ("gone", "1")] {
            assert_eq!(choose(devices(), wanted).unwrap().id, id, "{wanted}");
        }
        assert!(choose(Vec::<Device>::new(), "").is_err());
    }
}
