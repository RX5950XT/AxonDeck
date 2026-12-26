//! 前景操控時盯著真的滑鼠與 Esc：使用者一動就停手。XTest 送出去的假訊號來自「XTEST」裝置，要濾掉。

use std::collections::HashMap;
use std::thread;
use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xinput::*;
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

use super::super::{WATCHING, trigger_abort};
use super::x11::lost;
use std::sync::atomic::Ordering;

const REAL_MOVE_PX: f64 = 14.0;
const REAL_MOVE_GAP: Duration = Duration::from_millis(350);
const ESCAPE: u32 = 0xFF1B;
/// 平板這種直接回報位置的裝置，整個面當成這麼多像素
const ABSOLUTE_SPAN: f64 = 1000.0;

#[derive(Clone, Copy, Default)]
struct Axis {
    /// 直接回報位置的裝置才有：量測範圍
    span: Option<f64>,
    last: f64,
}

#[derive(Default)]
struct Device {
    fake: bool,
    axes: [Axis; 2],
}

fn number(value: Fp3232) -> f64 {
    f64::from(value.integral) + f64::from(value.frac) / 4_294_967_296.0
}

fn describe(info: &XIDeviceInfo) -> Device {
    let mut axes = [Axis::default(); 2];
    for class in &info.classes {
        if let DeviceClassData::Valuator(axis) = &class.data
            && let Some(slot) = axes.get_mut(usize::from(axis.number))
            && axis.mode == ValuatorMode::ABSOLUTE
        {
            slot.span = Some((number(axis.max) - number(axis.min)).max(1.0));
            slot.last = number(axis.value);
        }
    }
    Device { fake: String::from_utf8_lossy(&info.name).contains("XTEST"), axes }
}

fn devices(con: &RustConnection) -> Result<HashMap<u16, Device>, String> {
    let infos = con.xinput_xi_query_device(Device_ALL).map_err(lost)?.reply().map_err(lost)?.infos;
    Ok(infos.iter().map(|info| (info.deviceid, describe(info))).collect())
}

/// 全部的裝置
#[allow(non_upper_case_globals)]
const Device_ALL: u16 = 0;
const ALL_MASTERS: u16 = 1;

/// 這次動了多遠
fn travelled(device: &mut Device, event: &RawMotionEvent) -> f64 {
    let mask = event.valuator_mask.first().copied().unwrap_or(0);
    let mut values = event.axisvalues.iter().map(|&value| number(value));
    let mut sum = 0.0;
    for (index, axis) in device.axes.iter_mut().enumerate() {
        if mask & 1 << index == 0 {
            continue;
        }
        let Some(value) = values.next() else { break };
        sum += match axis.span {
            Some(span) => (value - std::mem::replace(&mut axis.last, value)).abs() / span * ABSOLUTE_SPAN,
            None => value.abs(),
        };
    }
    sum
}

fn listen(con: &RustConnection) -> Result<(), String> {
    let mut known = devices(con)?;
    let (mut last, mut total) = (Instant::now(), 0.0);
    loop {
        match con.wait_for_event().map_err(lost)? {
            Event::XinputRawMotion(event) => {
                if !known.contains_key(&event.sourceid) {
                    known = devices(con)?;
                }
                let Some(device) = known.get_mut(&event.sourceid).filter(|device| !device.fake) else { continue };
                let step = travelled(device, &event);
                if !WATCHING.load(Ordering::Relaxed) || last.elapsed() > REAL_MOVE_GAP {
                    total = 0.0;
                } else {
                    total += step;
                }
                last = Instant::now();
                if total >= REAL_MOVE_PX {
                    trigger_abort("mouse");
                }
            }
            Event::XinputRawKeyPress(event) if WATCHING.load(Ordering::Relaxed) => {
                if known.get(&event.sourceid).is_some_and(|device| device.fake) {
                    continue;
                }
                let row = con.get_keyboard_mapping(event.detail as u8, 1).map_err(lost)?.reply().map_err(lost)?.keysyms;
                if row.contains(&ESCAPE) {
                    trigger_abort("esc");
                }
            }
            _ => {}
        }
    }
}

/// 盯不了就不能前景操控，要讓使用者隨時能搶回來
pub fn start() -> Result<(), String> {
    let (con, screen) = x11rb::connect(None).map_err(lost)?;
    let root = con.setup().roots[screen].root;
    let version = con.xinput_xi_query_version(2, 2).map_err(lost)?.reply().map_err(|error| {
        eprintln!("xinput: {error}");
        "這個桌面（X11）沒有 XInput 2，看不出你有沒有動滑鼠，所以不能前景操控".to_string()
    })?;
    if (version.major_version, version.minor_version) < (2, 1) {
        return Err("這個桌面（X11）的 XInput 太舊，不能前景操控".into());
    }
    let mask = EventMask { deviceid: ALL_MASTERS, mask: vec![XIEventMask::RAW_MOTION | XIEventMask::RAW_KEY_PRESS] };
    con.xinput_xi_select_events(root, &[mask]).map_err(lost)?.check().map_err(lost)?;
    thread::spawn(move || {
        if let Err(error) = listen(&con) {
            eprintln!("{error}");
            // 盯不到了就當成使用者要停
            trigger_abort("mouse");
        }
    });
    Ok(())
}
