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

/// 使用者挑的；沒挑或不在了就用第一顆。先比代號、再比名稱，最後才比開頭（網頁看到的名稱後面會多廠商代號），
/// 開頭對得上好幾顆時挑名稱最長的——不然「USB Camera」會搶走「USB Camera 2」。
pub fn choose<T: AsRef<Device>>(devices: Vec<T>, wanted: &str) -> Result<T> {
    let all = || devices.iter().map(AsRef::as_ref);
    let prefix = || all().enumerate().filter(|(_, d)| !d.name.is_empty() && wanted.starts_with(&d.name)).max_by_key(|(_, d)| d.name.len()).map(|(i, _)| i);
    let found = if wanted.is_empty() { None } else { all().position(|d| d.id == wanted).or_else(|| all().position(|d| d.name == wanted)).or_else(prefix) };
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
    use proptest::prelude::*;

    proptest! {
        /// 挑哪顆就是哪顆：代號、名稱、網頁看到的名稱都認得，不會被名稱相近的搶走；不在了用第一顆
        #[test]
        fn the_chosen_camera_is_used(names in prop::collection::hash_set("Cam( [AB])?( [12])?", 1..6), at in any::<prop::sample::Index>()) {
            let names: Vec<String> = names.into_iter().collect();
            let devices = || names.iter().enumerate().map(|(i, name)| Device { id: format!("id{i}"), name: name.clone() }).collect::<Vec<_>>();
            let name = at.get(&names);
            let id = devices().into_iter().find(|d| d.name == *name).unwrap().id;
            for wanted in [id.clone(), name.clone(), format!("{name} (046d:0825)")] {
                prop_assert_eq!(&choose(devices(), &wanted).unwrap().id, &id, "{}", wanted);
            }
            for wanted in ["", "gone"] {
                prop_assert_eq!(choose(devices(), wanted).unwrap().id, "id0");
            }
            prop_assert!(choose(Vec::<Device>::new(), name).is_err());
        }

        /// 有夠順的就不挑會頓的；順的裡面有夠大的就不挑小的
        #[test]
        fn smooth_then_big_enough(sizes in prop::collection::vec((160u32..4_000, 120u32..3_000, 5.0f32..61.0, any::<bool>()), 1..8), wanted in 320u32..2_000) {
            let best = sizes.iter().max_by_key(|(w, h, fps, raw)| grade((*w, *h), *fps, *raw, wanted)).unwrap();
            let smooth: Vec<_> = sizes.iter().filter(|size| size.2 >= 24.0).collect();
            prop_assert!(smooth.is_empty() || best.2 >= 24.0);
            prop_assert!(smooth.iter().all(|size| size.0 < wanted) || best.0 >= wanted);
        }
    }
}
