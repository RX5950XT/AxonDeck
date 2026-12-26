//! macOS 的滑鼠與滾輪。每個假事件都蓋上記號，盯使用者有沒有動手（watch.rs）時才分得出來。

use objc2_core_foundation::{CFRetained, CGPoint};
use objc2_core_graphics::{CGEvent, CGEventField, CGEventSource, CGEventSourceStateID, CGEventTapLocation, CGEventType, CGMouseButton, CGScrollEventUnit};

use super::super::Button;

/// 自家事件的記號（"AXON"）
pub const MARK: i64 = 0x4158_4F4E;
/// 滾輪一格捲幾行
const LINES: i32 = 3;
pub const LOST: &str = "macOS 沒有接受這個動作";

/// 事件要送到哪裡
#[derive(Clone, Copy)]
pub enum To {
    /// 跟真的按一樣，送給最前面的程式
    Screen,
    /// 只交給一支程式，不影響使用者
    App(i32),
}

pub fn send(event: &CGEvent, to: To) {
    match to {
        To::Screen => CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event)),
        To::App(pid) => CGEvent::post_to_pid(pid, Some(event)),
    }
}

pub fn source() -> Result<CFRetained<CGEventSource>, String> {
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState).ok_or(LOST)?;
    CGEventSource::set_user_data(Some(&source), MARK);
    // 預設送出假事件後會擋住真滑鼠四分之一秒，使用者就搶不回來
    CGEventSource::set_local_events_suppression_interval(Some(&source), 0.0);
    Ok(source)
}

#[derive(Default)]
pub struct Mouse {
    /// 剛剛移到哪裡；系統回報的位置會慢一拍
    at: Option<(i32, i32)>,
    held: Option<Button>,
}

fn number(button: Button) -> CGMouseButton {
    match button {
        Button::Left => CGMouseButton::Left,
        Button::Right => CGMouseButton::Right,
        Button::Middle => CGMouseButton(2),
    }
}

fn point((x, y): (i32, i32)) -> CGPoint {
    CGPoint { x: x.into(), y: y.into() }
}

impl Mouse {
    pub fn cursor(&mut self) -> Result<(i32, i32), String> {
        let event = CGEvent::new(None).ok_or("讀不到滑鼠位置")?;
        let CGPoint { x, y } = CGEvent::location(Some(&event));
        let at = (x.round() as i32, y.round() as i32);
        self.at = Some(at);
        Ok(at)
    }

    pub fn move_to(&mut self, x: i32, y: i32) -> Result<(), String> {
        let from = self.at.map_or_else(|| self.cursor(), Ok)?;
        let kind = match self.held {
            None => CGEventType::MouseMoved,
            Some(Button::Left) => CGEventType::LeftMouseDragged,
            Some(Button::Right) => CGEventType::RightMouseDragged,
            Some(Button::Middle) => CGEventType::OtherMouseDragged,
        };
        let source = source()?;
        let event = CGEvent::new_mouse_event(Some(&source), kind, point((x, y)), number(self.held.unwrap_or(Button::Left))).ok_or(LOST)?;
        CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventDeltaX, (x - from.0).into());
        CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventDeltaY, (y - from.1).into());
        send(&event, To::Screen);
        self.at = Some((x, y));
        Ok(())
    }

    /// `count`：連按的第幾下，雙擊的第二下要說是 2
    pub fn press(&mut self, button: Button, down: bool, count: i64) -> Result<(), String> {
        let at = self.at.map_or_else(|| self.cursor(), Ok)?;
        let kind = match (button, down) {
            (Button::Left, true) => CGEventType::LeftMouseDown,
            (Button::Left, false) => CGEventType::LeftMouseUp,
            (Button::Right, true) => CGEventType::RightMouseDown,
            (Button::Right, false) => CGEventType::RightMouseUp,
            (Button::Middle, true) => CGEventType::OtherMouseDown,
            (Button::Middle, false) => CGEventType::OtherMouseUp,
        };
        let source = source()?;
        let event = CGEvent::new_mouse_event(Some(&source), kind, point(at), number(button)).ok_or(LOST)?;
        CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventClickState, count);
        send(&event, To::Screen);
        self.held = down.then_some(button);
        Ok(())
    }

    pub fn release_all(&mut self) -> Result<(), String> {
        let released = self.held.map_or(Ok(()), |button| self.press(button, false, 1));
        self.at = None;
        released
    }
}

/// 正的 `dy` 往上、正的 `dx` 往右，跟 Windows 一樣
pub fn scroll(dx: i32, dy: i32) -> Result<(), String> {
    wheel(CGScrollEventUnit::Line, dx * LINES, dy * LINES)
}

/// 一點一點捲，跟觸控板一樣順
pub fn scroll_points(dx: i32, dy: i32) -> Result<(), String> {
    wheel(CGScrollEventUnit::Pixel, dx, dy)
}

fn wheel(unit: CGScrollEventUnit, dx: i32, dy: i32) -> Result<(), String> {
    let source = source()?;
    let event = CGEvent::new_scroll_wheel_event2(Some(&source), unit, 2, dy, -dx, 0).ok_or(LOST)?;
    send(&event, To::Screen);
    Ok(())
}
