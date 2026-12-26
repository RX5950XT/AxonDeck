//! X11 的鍵盤：組合鍵、打字、送按鍵給單一視窗。

use std::collections::HashMap;
use std::thread::sleep;
use std::time::Duration;

use x11rb::connection::Connection;
use x11rb::protocol::xproto::*;
use x11rb::wrapper::ConnectionExt as _;

use super::super::aborted;
use super::x11::{X11, lost};

const NO_SYMBOL: u32 = 0;
const CAPS_LOCK: u32 = 0xFFE5;
const RETURN: u32 = 0xFF0D;
const SHIFT: u32 = 0xFFE1;
const TAB: u32 = 0xFF09;
/// 一般字母、數字、標點的編號到這裡為止
const LATIN_END: u32 = 0xFF;
/// 借來的鍵換成別的字之前，等對方把前一批處理完
const SETTLE: Duration = Duration::from_millis(160);
const TYPE_GAP: Duration = Duration::from_millis(5);

/// 名稱對按鍵（keysym），跟 Windows 版收一樣的寫法
fn keysym(raw: &str) -> Option<u32> {
    let name = raw.trim().to_ascii_lowercase();
    if let &[byte] = name.as_bytes() {
        return byte.is_ascii_graphic().then_some(byte.into());
    }
    if let Some(number) = name.strip_prefix('f').and_then(|number| number.parse::<u32>().ok()) {
        return (1..=12).contains(&number).then_some(0xFFBD + number);
    }
    Some(match name.as_str() {
        "ctrl" | "control" => 0xFFE3,
        "alt" | "option" => 0xFFE9,
        "shift" => SHIFT,
        "win" | "meta" | "super" | "cmd" | "command" => 0xFFEB,
        "enter" | "return" => RETURN,
        "tab" => TAB,
        "esc" | "escape" => 0xFF1B,
        "space" => 0x20,
        "backspace" | "bs" => 0xFF08,
        "delete" | "del" => 0xFFFF,
        "insert" | "ins" => 0xFF63,
        "home" => 0xFF50,
        "end" => 0xFF57,
        "pageup" | "pgup" => 0xFF55,
        "pagedown" | "pgdn" => 0xFF56,
        "left" | "arrowleft" => 0xFF51,
        "up" | "arrowup" => 0xFF52,
        "right" | "arrowright" => 0xFF53,
        "down" | "arrowdown" => 0xFF54,
        "minus" => u32::from(b'-'),
        "equal" | "plus" => u32::from(b'='),
        _ => return None,
    })
}

/// 這顆鍵按著時，其他按鍵事件裡要帶的記號
fn modifier(sym: u32) -> u16 {
    match sym {
        SHIFT => 1,
        0xFFE3 => 4,
        0xFFE9 => 8,
        0xFFEB => 64,
        _ => 0,
    }
}

struct Layout {
    first: u8,
    per: usize,
    syms: Vec<u32>,
}

impl Layout {
    fn read(x: &X11) -> Result<Layout, String> {
        let (first, last) = (x.con.setup().min_keycode, x.con.setup().max_keycode);
        let reply = x.con.get_keyboard_mapping(first, last - first + 1).map_err(lost)?.reply().map_err(lost)?;
        Ok(Layout { first, per: usize::from(reply.keysyms_per_keycode).max(1), syms: reply.keysyms })
    }

    fn rows(&self) -> impl Iterator<Item = (u8, &[u32])> {
        self.syms.chunks_exact(self.per).enumerate().map(|(index, row)| (self.first + index as u8, row))
    }

    /// 打得出這個字的鍵，跟要不要按 Shift；不用按的優先。前兩種鍵盤配置各佔兩欄（不按、按 Shift），
    /// 第 5 欄起可能是要 AltGr 的字，也可能是第三種配置；本來就不是拉丁字母的鍵才當成後者（俄文＋烏克蘭文＋英文）
    fn key(&self, sym: u32) -> Option<(u8, bool)> {
        let usable = |column: usize, row: &[u32]| row[column] == sym && (column < 4 || row[0] > LATIN_END);
        (0..self.per).find_map(|column| self.rows().find(|(_, row)| usable(column, row)).map(|(code, _)| (code, column % 2 == 1)))
    }

    fn code(&self, sym: u32) -> Option<u8> {
        self.key(sym).map(|(code, _)| code)
    }

    /// 沒有用到的鍵，打字時借來放要打的字
    fn spare(&self) -> Vec<u8> {
        self.rows().filter(|(_, row)| row.iter().all(|&sym| sym == NO_SYMBOL)).map(|(code, _)| code).collect()
    }
}

fn parse(combo: &str, layout: &Layout) -> Result<Vec<(u32, u8)>, String> {
    let names: Vec<&str> = combo.split('+').map(str::trim).filter(|name| !name.is_empty()).collect();
    if names.is_empty() {
        return Err("沒有給按鍵".into());
    }
    let find = |name: &&str| keysym(name).and_then(|sym| Some((sym, layout.key(sym)?))).ok_or_else(|| format!("沒有這個按鍵：{name}"));
    let found: Vec<(u32, (u8, bool))> = names.iter().map(find).collect::<Result<_, _>>()?;
    let missing = found.iter().any(|&(_, (_, shifted))| shifted) && !found.iter().any(|&(sym, _)| sym == SHIFT);
    let shift = if missing { Some((SHIFT, layout.code(SHIFT).ok_or("鍵盤設定沒有 Shift")?)) } else { None };
    Ok(shift.into_iter().chain(found.into_iter().map(|(sym, (code, _))| (sym, code))).collect())
}

/// 打字用的鍵值；換行與 Tab 按真的那顆鍵。其他字一律用「萬國碼」那一段：注音、拼音輸入法只認得一般字母，才不會把英文攔下來拼字
fn char_sym(ch: char) -> u32 {
    match ch {
        '\n' => RETURN,
        '\t' => TAB,
        _ => 0x0100_0000 | ch as u32,
    }
}

impl X11 {
    fn key(&self, code: u8, down: bool) -> Result<(), String> {
        self.fake(if down { KEY_PRESS_EVENT } else { KEY_RELEASE_EVENT }, code, (0, 0))
    }

    fn tap(&self, code: u8) -> Result<(), String> {
        self.key(code, true)?;
        self.key(code, false)
    }

    pub fn combo(&self, combo: &str) -> Result<(), String> {
        let keys = parse(combo, &Layout::read(self)?)?;
        for &(_, code) in &keys {
            self.key(code, true)?;
            sleep(Duration::from_millis(12));
        }
        sleep(Duration::from_millis(20));
        for &(_, code) in keys.iter().rev() {
            self.key(code, false)?;
            sleep(Duration::from_millis(10));
        }
        Ok(())
    }

    fn assign(&self, code: u8, sym: u32) -> Result<(), String> {
        self.con.change_keyboard_mapping(1, code, 2, &[sym, sym]).map_err(lost)?;
        Ok(())
    }

    /// 把字放到借來的鍵上再按；鍵不夠就分批
    fn type_with(&self, text: &str, layout: &Layout, spare: &[u8]) -> Result<(), String> {
        let syms: Vec<u32> = text.chars().filter(|&ch| ch != '\r').map(char_sym).collect();
        let real: HashMap<u32, u8> = [RETURN, TAB].into_iter().filter_map(|sym| Some((sym, layout.code(sym)?))).collect();
        let mut rest = syms.as_slice();
        while !rest.is_empty() {
            let mut held: HashMap<u32, u8> = HashMap::new();
            let mut free = spare.iter();
            let fits = rest.iter().position(|sym| !real.contains_key(sym) && !held.contains_key(sym) && free.next().map(|&code| held.insert(*sym, code)).is_none());
            let (now, later) = rest.split_at(fits.unwrap_or(rest.len()));
            for (&sym, &code) in &held {
                self.assign(code, sym)?;
            }
            self.con.sync().map_err(lost)?;
            for sym in now {
                if aborted() {
                    return Err("ABORTED".into());
                }
                self.tap(real.get(sym).copied().unwrap_or_else(|| held[sym]))?;
                sleep(TYPE_GAP);
            }
            sleep(SETTLE);
            rest = later;
        }
        Ok(())
    }

    pub fn type_text(&self, text: &str) -> Result<(), String> {
        let layout = Layout::read(self)?;
        let spare = layout.spare();
        if spare.is_empty() {
            return Err("鍵盤設定沒有空的鍵可以借來打字".into());
        }
        // 大寫鎖定開著會把字變成大寫，先關掉再還原
        let locked = u16::from(self.con.query_pointer(self.root).map_err(lost)?.reply().map_err(lost)?.mask) & u16::from(KeyButMask::LOCK) != 0;
        let caps = layout.code(CAPS_LOCK).filter(|_| locked);
        if let Some(code) = caps {
            self.tap(code)?;
        }
        let typed = self.type_with(text, &layout, &spare);
        sleep(SETTLE);
        for &code in &spare {
            self.assign(code, NO_SYMBOL)?;
        }
        if let Some(code) = caps {
            self.tap(code)?;
        }
        self.con.sync().map_err(lost)?;
        typed
    }

    /// 不搶焦點，把按鍵直接交給一個視窗（有些程式會不理）
    pub fn send_key(&self, window: u32, combo: &str) -> Result<(), String> {
        let keys = parse(combo, &Layout::read(self)?)?;
        let state = keys.iter().fold(0, |state, &(sym, _)| state | modifier(sym));
        let &(_, code) = keys.iter().rfind(|&&(sym, _)| modifier(sym) == 0).ok_or("只有 Ctrl、Alt、Shift 沒有意義")?;
        let mut event = KeyPressEvent {
            response_type: KEY_PRESS_EVENT,
            detail: code,
            sequence: 0,
            time: x11rb::CURRENT_TIME,
            root: self.root,
            event: window,
            child: x11rb::NONE,
            root_x: 0,
            root_y: 0,
            event_x: 0,
            event_y: 0,
            state: state.into(),
            same_screen: true,
        };
        self.con.send_event(true, window, EventMask::KEY_PRESS, event).map_err(lost)?;
        sleep(Duration::from_millis(15));
        event.response_type = KEY_RELEASE_EVENT;
        self.con.send_event(true, window, EventMask::KEY_RELEASE, event).map_err(lost)?;
        self.con.sync().map_err(lost)
    }

    pub fn release_all(&self) -> Result<(), String> {
        for button in 1..=3 {
            self.fake(BUTTON_RELEASE_EVENT, button, (0, 0))?;
        }
        let layout = Layout::read(self)?;
        for code in [0xFFE1, 0xFFE3, 0xFFE9, 0xFFEB].into_iter().filter_map(|sym| layout.code(sym)) {
            self.key(code, false)?;
        }
        self.con.sync().map_err(lost)
    }
}
