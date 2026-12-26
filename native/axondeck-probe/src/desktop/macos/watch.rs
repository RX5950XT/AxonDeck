//! 前景操控時盯著真的滑鼠與 Esc：使用者一動就停手。自家送出的事件有記號，不算。

use std::ffi::c_void;
use std::ptr::{NonNull, null_mut};
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::mpsc::channel;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use objc2_core_foundation::{CFMachPort, CFRunLoop, kCFRunLoopCommonModes};
use objc2_core_graphics::{CGEvent, CGEventField, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventTapProxy, CGEventType};

use super::super::{WATCHING, trigger_abort};
use super::NO_ACCESS;
use super::input::MARK;

const REAL_MOVE_PX: i64 = 14;
const REAL_MOVE_GAP: Duration = Duration::from_millis(350);
const ESCAPE: i64 = 53;
const WATCHED: [CGEventType; 5] = [CGEventType::MouseMoved, CGEventType::LeftMouseDragged, CGEventType::RightMouseDragged, CGEventType::OtherMouseDragged, CGEventType::KeyDown];

static TAP: AtomicPtr<CFMachPort> = AtomicPtr::new(null_mut());
/// 上次動的時間、連續動了多遠
static MOVED: Mutex<Option<(Instant, i64)>> = Mutex::new(None);

fn moved(event: &CGEvent) {
    let far = |field| CGEvent::integer_value_field(Some(event), field).abs();
    let step = far(CGEventField::MouseEventDeltaX) + far(CGEventField::MouseEventDeltaY);
    let Ok(mut last) = MOVED.lock() else { return };
    let total = match *last {
        Some((when, total)) if WATCHING.load(Ordering::Relaxed) && when.elapsed() <= REAL_MOVE_GAP => total + step,
        _ => 0,
    };
    *last = Some((Instant::now(), total));
    if total >= REAL_MOVE_PX {
        trigger_abort("mouse");
    }
}

unsafe extern "C-unwind" fn seen(_proxy: CGEventTapProxy, kind: CGEventType, event: NonNull<CGEvent>, _info: *mut c_void) -> *mut CGEvent {
    if kind == CGEventType::TapDisabledByTimeout || kind == CGEventType::TapDisabledByUserInput {
        // 系統覺得我們太慢就會關掉；還在操控就打開繼續盯
        if WATCHING.load(Ordering::Relaxed) {
            enable(true);
        }
        return event.as_ptr();
    }
    let real = unsafe { event.as_ref() };
    if CGEvent::integer_value_field(Some(real), CGEventField::EventSourceUserData) != MARK {
        if kind != CGEventType::KeyDown {
            moved(real);
        } else if CGEvent::integer_value_field(Some(real), CGEventField::KeyboardEventKeycode) == ESCAPE {
            trigger_abort("esc");
        }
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
pub fn start() -> Result<(), String> {
    let (ready, answer) = channel();
    thread::spawn(move || {
        let mask = WATCHED.iter().fold(0u64, |mask, kind| mask | 1 << kind.0);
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
        // 盯不到了就當成使用者要停
        TAP.store(null_mut(), Ordering::Release);
        trigger_abort("mouse");
    });
    answer.recv().map_err(|_| "盯不到滑鼠，所以不能前景操控")?
}
