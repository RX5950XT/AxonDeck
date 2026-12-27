//! macOS：滑鼠鍵盤走 CGEvent，元件走輔助使用（AX），都要「輔助使用」權限（算在 AxonDeck.app 上）。
//! 視窗截圖由 AxonDeck 那邊拍；這裡沒有看不見的獨立桌面。

mod ax;
mod input;
mod keys;
mod watch;

use objc2_application_services::AXIsProcessTrusted;
use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGRect};
use objc2_core_graphics::{CGDisplayBounds, CGError, CGGetActiveDisplayList, CGWindowListCopyWindowInfo, CGWindowListOption, kCGWindowAlpha, kCGWindowBounds, kCGWindowLayer, kCGWindowName, kCGWindowNumber, kCGWindowOwnerName, kCGWindowOwnerPID};
use serde_json::{Value, json};

use ax::Ax;
pub use ax::Node;
use input::{Mouse, To};

use super::real::{COMPUTER_USE, Rules};
use super::{Button, Item, Page, Rect, Shot, Window, one_line};

const NO_ACCESS: &str = "macOS 還沒開「輔助使用」權限：到 系統設定 → 隱私權與安全性 → 輔助使用，打開 AxonDeck";
const NO_HIDDEN: &str = "macOS 沒有看不見的獨立桌面，請改用背景視窗（bg_*）或背景瀏覽器 cua_browser";
/// Dock 與選單列右邊那些小圖示的層級
const DOCK_LAYER: i64 = 20;
const STATUS_LAYER: i64 = 25;
/// 手勢捲一格走幾個點，跟 Windows 瀏覽器差不多
const NOTCH_POINTS: i32 = 96;
const MAX_SCREENS: usize = 16;

fn trusted() -> Result<(), String> {
    if unsafe { AXIsProcessTrusted() } { Ok(()) } else { Err(NO_ACCESS.into()) }
}

/// 手勢滑鼠能不能動這台的滑鼠；不能就回代碼
pub fn can_point() -> Result<(), &'static str> {
    trusted().map_err(|_| "NO_ACCESS")
}

pub fn watch(rules: &'static Rules) -> Result<(), String> {
    watch::start(rules)
}

fn rect_of(rect: CGRect) -> Rect {
    let whole = |value: f64| value.round() as i32;
    Rect::new(whole(rect.origin.x), whole(rect.origin.y), whole(rect.size.width), whole(rect.size.height))
}

/// 系統視窗清單裡的一筆
struct Entry(CFRetained<CFDictionary<CFString, CFType>>);

impl Entry {
    fn number(&self, key: &CFString) -> Option<i64> {
        self.0.get(key)?.downcast_ref::<CFNumber>()?.as_i64()
    }
    fn text(&self, key: &CFString) -> String {
        self.0.get(key).and_then(|value| value.downcast_ref::<CFString>().map(|text| one_line(&text.to_string()))).unwrap_or_default()
    }
    fn alpha(&self) -> f64 {
        self.0.get(unsafe { kCGWindowAlpha }).and_then(|value| value.downcast_ref::<CFNumber>()?.as_f64()).unwrap_or(1.0)
    }
    fn rect(&self) -> Option<Rect> {
        let sides = self.0.get(unsafe { kCGWindowBounds })?.downcast::<CFDictionary>().ok()?;
        let sides = unsafe { CFRetained::cast_unchecked::<CFDictionary<CFString, CFType>>(sides) };
        let side = |name: &'static str| Some(sides.get(&CFString::from_static_str(name))?.downcast_ref::<CFNumber>()?.as_f64()?.round() as i32);
        Some(Rect::new(side("X")?, side("Y")?, side("Width")?, side("Height")?))
    }
    fn layer(&self) -> i64 {
        self.number(unsafe { kCGWindowLayer }).unwrap_or(-1)
    }
    fn pid(&self) -> i32 {
        self.number(unsafe { kCGWindowOwnerPID }).unwrap_or(0) as i32
    }
    /// 沒有「螢幕錄製」權限時系統不給視窗標題，用程式名稱代替
    fn window(&self) -> Option<Window> {
        let name = self.text(unsafe { kCGWindowName });
        let title = if name.is_empty() { self.text(unsafe { kCGWindowOwnerName }) } else { name };
        Some(Window { id: self.number(unsafe { kCGWindowNumber })?, title, rect: self.rect()?, pid: self.pid(), minimized: false })
    }
}

/// 畫面上的視窗，最前面的在前
fn entries() -> Vec<Entry> {
    let Some(list) = CGWindowListCopyWindowInfo(CGWindowListOption::OptionOnScreenOnly, 0) else { return Vec::new() };
    let list = unsafe { CFRetained::cast_unchecked::<CFArray<CFDictionary<CFString, CFType>>>(list) };
    list.to_vec().into_iter().map(Entry).collect()
}

pub struct Desk {
    mouse: Mouse,
    ax: Ax,
    watched: bool,
}

impl Desk {
    pub fn open() -> Desk {
        Desk { mouse: Mouse::default(), ax: Ax::new(), watched: false }
    }

    pub fn is_private(&self) -> bool {
        false
    }

    pub fn arm(&mut self) -> Result<(), String> {
        trusted()?;
        if !self.watched {
            watch::start(&COMPUTER_USE)?;
            self.watched = true;
        }
        watch::enable(true);
        Ok(())
    }

    pub fn cursor(&mut self) -> Result<(i32, i32), String> {
        self.mouse.cursor()
    }

    pub fn screens(&mut self) -> Result<Vec<Rect>, String> {
        let mut ids = [0u32; MAX_SCREENS];
        let mut count = 0u32;
        if unsafe { CGGetActiveDisplayList(MAX_SCREENS as u32, ids.as_mut_ptr(), &raw mut count) } != CGError::Success {
            return Err("讀不到螢幕清單".into());
        }
        Ok(ids.iter().take(count as usize).map(|&id| rect_of(CGDisplayBounds(id))).collect())
    }

    pub fn move_to(&mut self, x: i32, y: i32) -> Result<(), String> {
        self.mouse.move_to(x, y)
    }

    pub fn press(&mut self, button: Button, down: bool, count: i64) -> Result<(), String> {
        self.mouse.press(button, down, count)
    }

    pub fn scroll(&mut self, dx: i32, dy: i32) -> Result<(), String> {
        input::scroll(dx, dy)
    }

    /// 120＝一格，照比例捲幾個點；沒有剩下的
    pub fn wheel(&mut self, dx: i32, dy: i32) -> Result<(i32, i32), String> {
        input::scroll_points(dx * NOTCH_POINTS / 120, dy * NOTCH_POINTS / 120).map(|()| (0, 0))
    }

    pub fn combo(&mut self, combo: &str) -> Result<(), String> {
        keys::combo(combo, To::Screen)
    }

    pub fn type_text(&mut self, text: &str) -> Result<(), String> {
        keys::type_text(text)
    }

    pub fn release_all(&mut self) {
        watch::enable(false);
        if let Err(error) = self.mouse.release_all() {
            eprintln!("{error}");
        }
    }

    /// 最前面的在前。縮到 Dock 裡或在別的桌面空間的視窗不在裡面
    pub fn windows(&mut self) -> Result<Vec<Window>, String> {
        let shown = entries().into_iter().filter(|entry| entry.layer() == 0 && entry.alpha() > 0.0);
        Ok(shown.filter_map(|entry| entry.window()).filter(|window| !window.title.is_empty() && window.rect.width() >= 40 && window.rect.height() >= 40).collect())
    }

    /// 正在用的那個
    pub fn front(&mut self) -> Result<Option<Window>, String> {
        Ok(self.windows()?.into_iter().find(|window| !window.minimized))
    }

    pub fn shot(&mut self, _window: &Window) -> Result<Shot, String> {
        Err("macOS 的視窗截圖由 AxonDeck 拍".into())
    }

    pub fn items(&mut self, window: &Window) -> Result<Vec<Item>, String> {
        trusted()?;
        self.ax.items(window)
    }

    pub fn page(&mut self, window: &Window) -> Option<Page> {
        trusted().ok()?;
        self.ax.page(window)
    }

    /// 選單列、Dock 與右上角的小圖示
    pub fn bars(&mut self, _area: &Rect, front: Option<&Window>) -> Vec<Item> {
        if trusted().is_err() {
            return Vec::new();
        }
        let all = entries();
        let on_layer = |layer: i64| {
            let mut pids: Vec<i32> = all.iter().filter(|entry| entry.layer() == layer).map(Entry::pid).collect();
            pids.sort_unstable();
            pids.dedup();
            pids
        };
        let dock: Vec<i32> = on_layer(DOCK_LAYER).into_iter().filter(|&pid| all.iter().any(|entry| entry.pid() == pid && entry.text(unsafe { kCGWindowOwnerName }) == "Dock")).collect();
        self.ax.bars(front.map(|window| window.pid), &dock, &on_layer(STATUS_LAYER))
    }

    pub fn invoke(&mut self, item: &Item) -> Result<&'static str, String> {
        if item.kind == "edit" { item.node.take_cursor() } else { item.node.invoke() }
    }

    pub fn open_menu(&mut self, item: &Item) -> Result<&'static str, String> {
        item.node.open_menu()
    }

    pub fn set_value(&mut self, item: &Item, text: &str) -> Result<&'static str, String> {
        item.node.set_value(text)
    }

    pub fn insert_text(&mut self, item: &Item, text: &str) -> Result<&'static str, String> {
        item.node.insert_text(text, item.focused)
    }

    /// 不搶焦點，把按鍵直接交給那支程式（它會送給自己最前面的視窗）
    pub fn window_key(&mut self, window: &Window, combo: &str) -> Result<&'static str, String> {
        trusted()?;
        self.ax.make_main(window)?;
        keys::combo(combo, To::App(window.pid)).map(|()| "cg_event_pid")
    }

    pub fn focus(&mut self, window: &Window) -> Result<(), String> {
        trusted()?;
        self.ax.raise(window)
    }
}

pub fn extra(_desk: &mut Desk, op: &str, req: &Value) -> Result<Value, String> {
    match op {
        // 收尾時會問有沒有要關的
        "desktop_list" => Ok(json!({ "desktops": [] })),
        "desktop_close" => Ok(json!({ "desktop": req["desktop"], "closed": false })),
        _ if op.starts_with("desktop_") => Err(NO_HIDDEN.into()),
        _ => Err(format!("沒有這種指令：{op}")),
    }
}

pub fn start(_args: &[String], serve: fn(Desk)) -> i32 {
    serve(Desk::open());
    0
}
