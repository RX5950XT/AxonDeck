//! macOS 的鍵盤：組合鍵、打字。輸入法的函式只能在主執行緒叫（`serve` 就在主執行緒）。

use std::ffi::c_void;
use std::ptr::NonNull;
use std::thread::sleep;
use std::time::Duration;

use objc2_core_foundation::{CFArray, CFBoolean, CFData, CFDictionary, CFNumber, CFPreferencesCopyAppValue, CFRetained, CFRunLoop, CFString, CFType, kCFRunLoopDefaultMode};
use objc2_core_graphics::{CGEvent, CGEventFlags};

use super::super::aborted;
use super::input::{LOST, To, send, source};

const RETURN: u16 = 36;
const TAB: u16 = 48;
const SPACE: u16 = 49;
const TYPE_GAP: Duration = Duration::from_millis(5);
/// 換輸入法要一下子才生效；打完也要等對方收完才換回去
const SETTLE: Duration = Duration::from_millis(160);

const SHIFTED: u32 = 0x02;
const COMMANDED: u32 = 0x01;
const DISPLAY: u16 = 3;
const NO_DEAD_KEYS: u32 = 1;

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    static kTISPropertyUnicodeKeyLayoutData: &'static CFString;
    static kTISPropertyInputSourceType: &'static CFString;
    static kTISTypeKeyboardLayout: &'static CFString;
    fn TISCopyCurrentKeyboardInputSource() -> Option<NonNull<CFType>>;
    fn TISCopyCurrentASCIICapableKeyboardLayoutInputSource() -> Option<NonNull<CFType>>;
    fn TISGetInputSourceProperty(source: &CFType, key: &CFString) -> Option<NonNull<CFType>>;
    fn TISSelectInputSource(source: &CFType) -> i32;
}

#[link(name = "CoreServices", kind = "framework")]
unsafe extern "C" {
    fn LMGetKbdType() -> u8;
    fn UCKeyTranslate(layout: *const c_void, code: u16, action: u16, modifiers: u32, keyboard: u32, options: u32, dead: *mut u32, room: usize, length: *mut usize, out: *mut u16) -> i32;
}

type Source = CFRetained<CFType>;

fn taken(raw: Option<NonNull<CFType>>) -> Option<Source> {
    raw.map(|raw| unsafe { CFRetained::from_raw(raw) })
}

/// 使用者換了輸入法的消息要跑一下事件迴圈才收得到，不然一直拿到程式剛開時的那個
fn current() -> Option<Source> {
    CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, 0.0, false);
    taken(unsafe { TISCopyCurrentKeyboardInputSource() })
}

type Dictionary = CFDictionary<CFString, CFType>;

fn entry(from: &CFType, key: &'static str) -> Option<CFRetained<CFType>> {
    let table = unsafe { &*(&raw const *from.downcast_ref::<CFDictionary>()?).cast::<Dictionary>() };
    table.get(&CFString::from_static_str(key))
}

/// 系統的「選擇上一個輸入方式」快速鍵；使用者關掉了就沒有
fn previous_shortcut() -> Option<(u16, CGEventFlags)> {
    let all = CFPreferencesCopyAppValue(&CFString::from_static_str("AppleSymbolicHotKeys"), &CFString::from_static_str("com.apple.symbolichotkeys"))?;
    let one = entry(&all, "60")?;
    let enabled = entry(&one, "enabled")?;
    let on = enabled.downcast_ref::<CFBoolean>().map(CFBoolean::as_bool).or_else(|| Some(enabled.downcast_ref::<CFNumber>()?.as_i64()? != 0))?;
    // 字元、鍵碼、修飾鍵；沒設鍵碼時是 65535
    let value = entry(&one, "value")?;
    let numbers = entry(&value, "parameters")?.downcast::<CFArray>().ok()?;
    let numbers = unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(numbers) };
    let number = |index: usize| numbers.get(index)?.downcast_ref::<CFNumber>()?.as_i64();
    let code = u16::try_from(number(1)?).ok().filter(|&code| on && code < 128)?;
    Some((code, CGEventFlags(number(2)? as u64)))
}

/// 目前的輸入來源是一般鍵盤配置，不是注音、拼音這種會拼字的
fn is_plain(source: &Source) -> bool {
    let kind = unsafe { TISGetInputSourceProperty(source, kTISPropertyInputSourceType) };
    kind.is_some_and(|kind| unsafe { kind.as_ref() }.downcast_ref::<CFString>() == Some(unsafe { kTISTypeKeyboardLayout }))
}

/// 打字時暫時換成一般鍵盤，不然輸入法會把英文攔下來拼字；用完換回去
struct PlainKeyboard(Option<Source>);

impl PlainKeyboard {
    fn enter() -> PlainKeyboard {
        let now = current().filter(|source| !is_plain(source));
        let plain = now.as_ref().and_then(|_| taken(unsafe { TISCopyCurrentASCIICapableKeyboardLayoutInputSource() }));
        let switched = plain.is_some_and(|plain| unsafe { TISSelectInputSource(&plain) } == 0);
        if switched {
            sleep(SETTLE);
        }
        PlainKeyboard(now.filter(|_| switched))
    }
}

impl Drop for PlainKeyboard {
    fn drop(&mut self) {
        if let Some(before) = &self.0 {
            sleep(SETTLE);
            // 直接換回注音、拼音的話，選單列圖示變了，最前面的程式卻還是英文；按系統的快速鍵換才會真的生效
            if let Some((code, flags)) = previous_shortcut() {
                let pressed = key(code, true, flags, To::Screen).and_then(|()| key(code, false, flags, To::Screen));
                sleep(SETTLE);
                if pressed.is_ok() && current().as_ref() == Some(before) {
                    return;
                }
            }
            let failed = unsafe { TISSelectInputSource(before) };
            if failed != 0 {
                eprintln!("TISSelectInputSource {failed}");
            }
        }
    }
}

fn letter(layout: &[u8], code: u16, modifiers: u32) -> Option<char> {
    let (mut dead, mut length, mut out) = (0u32, 0usize, [0u16; 4]);
    let failed = unsafe { UCKeyTranslate(layout.as_ptr().cast(), code, DISPLAY, modifiers, u32::from(LMGetKbdType()), NO_DEAD_KEYS, &raw mut dead, out.len(), &raw mut length, out.as_mut_ptr()) };
    if failed != 0 {
        return None;
    }
    char::decode_utf16(out.into_iter().take(length)).next()?.ok()
}

/// 打得出這個字的鍵，跟要不要按 Shift。不同語言的鍵盤位置不一樣：法文鍵盤的 A 在美式的 Q
fn key_for(ch: char, command: bool) -> Option<(u16, bool)> {
    let source = taken(unsafe { TISCopyCurrentASCIICapableKeyboardLayoutInputSource() })?;
    let data = unsafe { TISGetInputSourceProperty(&source, kTISPropertyUnicodeKeyLayoutData) }?;
    let layout = unsafe { data.as_ref() }.downcast_ref::<CFData>()?.to_vec();
    let find = |modifiers: u32| (0..127).find(|&code| letter(&layout, code, modifiers) == Some(ch));
    let first = if command { COMMANDED } else { 0 };
    find(first).or_else(|| find(0)).map(|code| (code, false)).or_else(|| find(SHIFTED).map(|code| (code, true)))
}

/// 名稱對鍵碼，跟 Windows 版收一樣的寫法
fn named(name: &str) -> Option<u16> {
    const F_KEYS: [u16; 12] = [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111];
    if let Some(number) = name.strip_prefix('f').and_then(|number| number.parse::<usize>().ok()) {
        return F_KEYS.get(number.wrapping_sub(1)).copied();
    }
    Some(match name {
        "enter" | "return" => RETURN,
        "tab" => TAB,
        "esc" | "escape" => 53,
        "space" => SPACE,
        "backspace" | "bs" => 51,
        "delete" | "del" => 117,
        "insert" | "ins" => 114,
        "home" => 115,
        "end" => 119,
        "pageup" | "pgup" => 116,
        "pagedown" | "pgdn" => 121,
        "left" | "arrowleft" => 123,
        "right" | "arrowright" => 124,
        "down" | "arrowdown" => 125,
        "up" | "arrowup" => 126,
        _ => return None,
    })
}

fn modifier(name: &str) -> Option<(u16, CGEventFlags)> {
    Some(match name {
        "cmd" | "command" | "win" | "meta" | "super" => (55, CGEventFlags::MaskCommand),
        "shift" => (56, CGEventFlags::MaskShift),
        "alt" | "option" => (58, CGEventFlags::MaskAlternate),
        "ctrl" | "control" => (59, CGEventFlags::MaskControl),
        _ => return None,
    })
}

/// 方向鍵與功能鍵真的按下去時會帶的記號；少了它，切換桌面空間這類快速鍵不會動
fn own_flags(code: u16) -> CGEventFlags {
    match code {
        123..=126 => CGEventFlags::MaskNumericPad | CGEventFlags::MaskSecondaryFn,
        96..=101 | 103 | 109 | 111 | 114..=122 => CGEventFlags::MaskSecondaryFn,
        _ => CGEventFlags::empty(),
    }
}

struct Combo {
    held: Vec<(u16, CGEventFlags)>,
    codes: Vec<u16>,
}

fn parse(combo: &str) -> Result<Combo, String> {
    let names: Vec<String> = combo.split('+').map(|name| name.trim().to_ascii_lowercase()).filter(|name| !name.is_empty()).collect();
    if names.is_empty() {
        return Err("沒有給按鍵".into());
    }
    let mut held: Vec<(u16, CGEventFlags)> = names.iter().filter_map(|name| modifier(name)).collect();
    let command = held.iter().any(|(_, flag)| *flag == CGEventFlags::MaskCommand);
    let mut codes = Vec::new();
    for name in names.iter().filter(|name| modifier(name).is_none()) {
        let mut chars = match name.as_str() {
            "minus" => "-",
            "equal" | "plus" => "=",
            name => name,
        }
        .chars();
        let single = chars.next().filter(|_| chars.next().is_none());
        let (code, shift) = match single {
            Some(ch) => key_for(ch, command),
            None => named(name).map(|code| (code, false)),
        }
        .ok_or_else(|| format!("沒有這個按鍵：{name}"))?;
        if shift && !held.iter().any(|(_, flag)| *flag == CGEventFlags::MaskShift) {
            held.extend(modifier("shift"));
        }
        codes.push(code);
    }
    Ok(Combo { held, codes })
}

fn key(code: u16, down: bool, flags: CGEventFlags, to: To) -> Result<(), String> {
    let source = source()?;
    let event = CGEvent::new_keyboard_event(Some(&source), code, down).ok_or(LOST)?;
    CGEvent::set_flags(Some(&event), flags);
    send(&event, to);
    Ok(())
}

pub fn combo(combo: &str, to: To) -> Result<(), String> {
    let Combo { held, codes } = parse(combo)?;
    let mut flags = CGEventFlags::empty();
    for &(code, flag) in &held {
        flags |= flag;
        key(code, true, flags, to)?;
        sleep(Duration::from_millis(12));
    }
    for &code in &codes {
        key(code, true, flags | own_flags(code), to)?;
        sleep(Duration::from_millis(12));
    }
    sleep(Duration::from_millis(20));
    for &code in codes.iter().rev() {
        key(code, false, flags | own_flags(code), to)?;
        sleep(Duration::from_millis(10));
    }
    for &(code, flag) in held.iter().rev() {
        flags.remove(flag);
        key(code, false, flags, to)?;
        sleep(Duration::from_millis(10));
    }
    Ok(())
}

/// 一個字一個字送，字直接寫在事件上，跟鍵盤配置無關
fn spell(ch: char, to: To) -> Result<(), String> {
    let code = match ch {
        '\n' => return key(RETURN, true, CGEventFlags::empty(), to).and_then(|()| key(RETURN, false, CGEventFlags::empty(), to)),
        '\t' => return key(TAB, true, CGEventFlags::empty(), to).and_then(|()| key(TAB, false, CGEventFlags::empty(), to)),
        ' ' => SPACE,
        _ => 0,
    };
    let source = source()?;
    let mut room = [0u16; 2];
    let units = ch.encode_utf16(&mut room);
    for down in [true, false] {
        let event = CGEvent::new_keyboard_event(Some(&source), code, down).ok_or(LOST)?;
        CGEvent::set_flags(Some(&event), CGEventFlags::empty());
        unsafe { CGEvent::keyboard_set_unicode_string(Some(&event), units.len() as _, units.as_ptr()) };
        send(&event, to);
    }
    Ok(())
}

pub fn type_text(text: &str) -> Result<(), String> {
    let _keyboard = PlainKeyboard::enter();
    for ch in text.chars().filter(|&ch| ch != '\r') {
        if aborted() {
            return Err("ABORTED".into());
        }
        spell(ch, To::Screen)?;
        sleep(TYPE_GAP);
    }
    Ok(())
}

/// 不搶焦點打字給一支程式。使用者正在用會拼字的輸入法時不行：換掉會打斷使用者
pub fn type_quietly(text: &str, pid: i32) -> Result<(), String> {
    if !current().is_some_and(|source| is_plain(&source)) {
        return Err("現在用的是中文這類會拼字的輸入法，不能在背景打字，請改用 set_value 或 fg_act".into());
    }
    for ch in text.chars().filter(|&ch| ch != '\r') {
        spell(ch, To::App(pid))?;
        sleep(TYPE_GAP);
    }
    Ok(())
}
