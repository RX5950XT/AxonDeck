//! 盯著真的滑鼠與鍵盤，照 `Rules` 回報。XTest 送出去的假訊號來自「XTEST」裝置，要濾掉。

use std::collections::HashMap;
use std::thread;

use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xinput::*;
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

use super::super::real::{Real, Rules, Travel};
use super::x11::lost;

const ESCAPE: u32 = 0xFF1B;

/// 不會動到畫面的鍵不算插手：修飾鍵與大小寫鎖定、輸入法切換、截圖、F13 以後、音量與媒體鍵
fn harmless(symbol: u32) -> bool {
    matches!(symbol, 0 | 0xFFE1..=0xFFEE | 0xFE00..=0xFE1F | 0xFF14 | 0xFF15 | 0xFF20..=0xFF3F | 0xFF61 | 0xFF7E | 0xFF7F | 0xFFCA..=0xFFE0 | 0x1008_0000..=0x1008_FFFF)
}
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

/// 這顆鍵算什麼；不算插手就是 None
fn pressed(con: &RustConnection, key: u8) -> Result<Option<Real>, String> {
    let symbols = con.get_keyboard_mapping(key, 1).map_err(lost)?.reply().map_err(lost)?.keysyms;
    Ok(match symbols.first() {
        _ if symbols.contains(&ESCAPE) => Some(Real::Escape),
        Some(&symbol) if !harmless(symbol) => Some(Real::Key),
        _ => None,
    })
}

fn listen(con: &RustConnection, rules: &Rules) -> Result<(), String> {
    let mut known = devices(con)?;
    let mut travel = Travel::new();
    loop {
        match con.wait_for_event().map_err(lost)? {
            Event::XinputRawMotion(event) => {
                if !known.contains_key(&event.sourceid) {
                    known = devices(con)?;
                }
                let Some(device) = known.get_mut(&event.sourceid).filter(|device| !device.fake) else { continue };
                travel.add(travelled(device, &event), rules);
            }
            Event::XinputRawButtonPress(event) if !known.get(&event.sourceid).is_some_and(|device| device.fake) => (rules.tell)(Real::Press),
            Event::XinputRawKeyPress(event) if (rules.active)() && !event.flags.contains(KeyEventFlags::KEY_REPEAT) => {
                let fake = known.get(&event.sourceid).is_some_and(|device| device.fake);
                if !fake && let Some(real) = pressed(con, event.detail as u8)? {
                    (rules.tell)(real);
                }
            }
            _ => {}
        }
    }
}

/// 盯不了就不能前景操控，要讓使用者隨時能搶回來
pub fn start(rules: &'static Rules) -> Result<(), String> {
    let (con, screen) = x11rb::connect(None).map_err(lost)?;
    let root = con.setup().roots[screen].root;
    let version = con.xinput_xi_query_version(2, 2).map_err(lost)?.reply().map_err(|error| {
        eprintln!("xinput: {error}");
        "這個桌面（X11）沒有 XInput 2，看不出你有沒有動滑鼠，所以不能前景操控".to_string()
    })?;
    if (version.major_version, version.minor_version) < (2, 1) {
        return Err("這個桌面（X11）的 XInput 太舊，不能前景操控".into());
    }
    let presses = if rules.presses { XIEventMask::RAW_BUTTON_PRESS } else { XIEventMask::default() };
    let mask = EventMask { deviceid: ALL_MASTERS, mask: vec![XIEventMask::RAW_MOTION | XIEventMask::RAW_KEY_PRESS | presses] };
    con.xinput_xi_select_events(root, &[mask]).map_err(lost)?.check().map_err(lost)?;
    thread::spawn(move || {
        if let Err(error) = listen(&con, rules) {
            eprintln!("{error}");
            (rules.tell)(Real::Lost);
        }
    });
    Ok(())
}
