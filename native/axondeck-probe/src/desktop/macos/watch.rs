//! 盯著真的滑鼠與鍵盤，照 `Rules` 回報。自家送出的事件有記號，不算。

use std::ffi::c_void;
use std::ptr::{NonNull, null_mut};
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::mpsc::channel;
use std::sync::{Mutex, OnceLock};
use std::thread;

use objc2_core_foundation::{CFMachPort, CFRunLoop, kCFRunLoopCommonModes};
use objc2_core_graphics::{CGEvent, CGEventField, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventTapProxy, CGEventType};

use super::super::real::{Real, Rules, Travel};
use super::NO_ACCESS;
use super::input::MARK;

const ESCAPE: i64 = 53;
/// 不會動到畫面的鍵不算插手：F13 以後（常拿來當說話熱鍵）、英數／かな、地球鍵（切輸入法）
const HARMLESS: [i64; 11] = [105, 107, 113, 106, 64, 79, 80, 90, 102, 104, 179];
const MOVES_AND_KEYS: [CGEventType; 5] = [CGEventType::MouseMoved, CGEventType::LeftMouseDragged, CGEventType::RightMouseDragged, CGEventType::OtherMouseDragged, CGEventType::KeyDown];
const PRESSES: [CGEventType; 4] = [CGEventType::LeftMouseDown, CGEventType::RightMouseDown, CGEventType::OtherMouseDown, CGEventType::ScrollWheel];

static TAP: AtomicPtr<CFMachPort> = AtomicPtr::new(null_mut());
static RULES: OnceLock<&'static Rules> = OnceLock::new();
static MOVED: Mutex<Travel> = Mutex::new(Travel::new());

fn moved(event: &CGEvent, rules: &Rules) {
    let far = |field| CGEvent::integer_value_field(Some(event), field).abs();
    let step = far(CGEventField::MouseEventDeltaX) + far(CGEventField::MouseEventDeltaY);
    if let Ok(mut travel) = MOVED.lock() {
        travel.add(step as f64, rules);
    }
}

/// 手指真的在捲：放手後的慣性、只是把手指放在觸控板上都不算
fn scrolled(event: &CGEvent) -> bool {
    let value = |field| CGEvent::integer_value_field(Some(event), field);
    value(CGEventField::ScrollWheelEventMomentumPhase) == 0 && (value(CGEventField::ScrollWheelEventPointDeltaAxis1) != 0 || value(CGEventField::ScrollWheelEventPointDeltaAxis2) != 0)
}

/// 使用者的一個動作
fn noticed(kind: CGEventType, event: &CGEvent, rules: &Rules) {
    let value = |field| CGEvent::integer_value_field(Some(event), field);
    if PRESSES.contains(&kind) {
        if kind != CGEventType::ScrollWheel || scrolled(event) {
            (rules.tell)(Real::Press);
        }
    } else if kind != CGEventType::KeyDown {
        moved(event, rules);
    } else if value(CGEventField::KeyboardEventAutorepeat) == 0 {
        // 單獨的 ⌘／⌥／⇧ 與音量鍵不會走到這裡（不是 KeyDown）
        match value(CGEventField::KeyboardEventKeycode) {
            ESCAPE => (rules.tell)(Real::Escape),
            key if HARMLESS.contains(&key) => {}
            _ => (rules.tell)(Real::Key),
        }
    }
}

unsafe extern "C-unwind" fn seen(_proxy: CGEventTapProxy, kind: CGEventType, event: NonNull<CGEvent>, _info: *mut c_void) -> *mut CGEvent {
    let Some(rules) = RULES.get() else { return event.as_ptr() };
    if kind == CGEventType::TapDisabledByTimeout || kind == CGEventType::TapDisabledByUserInput {
        // 系統覺得我們太慢就會關掉；還在操控就打開繼續盯
        if (rules.active)() {
            enable(true);
        }
        return event.as_ptr();
    }
    let real = unsafe { event.as_ref() };
    if CGEvent::integer_value_field(Some(real), CGEventField::EventSourceUserData) != MARK {
        noticed(kind, real, rules);
    }
    event.as_ptr()
}

/// 沒在操控時不要插在使用者的滑鼠跟系統中間
pub fn enable(on: bool) {
    if let Some(tap) = unsafe { TAP.load(Ordering::Acquire).as_ref() } {
        CGEvent::tap_enable(tap, on);
    }
}

/// 盯不了就不能前景操控，要讓使用者隨時能搶回來
pub fn start(rules: &'static Rules) -> Result<(), String> {
    RULES.get_or_init(|| rules);
    let (ready, answer) = channel();
    thread::spawn(move || {
        let presses: &[CGEventType] = if rules.presses { &PRESSES } else { &[] };
        let mask = MOVES_AND_KEYS.iter().chain(presses).fold(0u64, |mask, kind| mask | 1 << kind.0);
        // 只聽不改的那種要另一個權限（輸入監控），所以用能改的，但每個事件都原樣放行
        let tap = unsafe { CGEvent::tap_create(CGEventTapLocation::SessionEventTap, CGEventTapPlacement::HeadInsertEventTap, CGEventTapOptions::Default, mask, Some(seen), null_mut()) };
        let run = tap.as_ref().and_then(|tap| CFMachPort::new_run_loop_source(None, Some(tap), 0)).zip(CFRunLoop::current());
        let (Some(tap), Some((source, run))) = (tap, run) else {
            let _ = ready.send(Err(NO_ACCESS.to_string()));
            return;
        };
        TAP.store((&raw const *tap).cast_mut(), Ordering::Release);
        run.add_source(Some(&source), unsafe { kCFRunLoopCommonModes });
        CGEvent::tap_enable(&tap, true);
        let _ = ready.send(Ok(()));
        CFRunLoop::run();
        TAP.store(null_mut(), Ordering::Release);
        (rules.tell)(Real::Lost);
    });
    answer.recv().map_err(|_| "盯不到滑鼠，所以不能前景操控")?
}
