//! Linux：X11 直接操控；Wayland 不讓程式送滑鼠鍵盤或讀別人的視窗，只剩無障礙資料（背景按鈕、填字）與看不見的桌面。

mod atspi;
mod hidden;
mod keys;
mod watch;
mod x11;

use serde_json::{Value, json};

pub use atspi::Node;
use atspi::Spi;
use hidden::Slots;
use x11::X11;

use super::real::{COMPUTER_USE, Rules};
use super::{Button, Item, Page, Rect, Shot, Window, emit};

const WAYLAND: &str = "Wayland 桌面不讓程式控制滑鼠鍵盤，不能前景操控。請改用隱藏桌面（desktop_*）、背景視窗（bg_*）或背景瀏覽器 cua_browser";

const NOTCH: i32 = 120;

pub struct Desk {
    screen: Result<X11, String>,
    spi: Option<Result<Spi, String>>,
    slots: Slots,
    private: bool,
    watched: bool,
}

fn on_wayland() -> bool {
    let set = |name: &str| std::env::var(name).unwrap_or_default();
    !set("WAYLAND_DISPLAY").is_empty() || set("XDG_SESSION_TYPE") == "wayland"
}

/// 手勢滑鼠能不能動這台的滑鼠；不能就回代碼
pub fn can_point() -> Result<(), &'static str> {
    if on_wayland() { Err("WAYLAND") } else { Ok(()) }
}

pub fn watch(rules: &'static Rules) -> Result<(), String> {
    watch::start(rules)
}

impl Desk {
    pub fn open() -> Desk {
        Desk::with(false)
    }

    fn with(private: bool) -> Desk {
        let screen = if on_wayland() { Err(WAYLAND.to_string()) } else { X11::open(private) };
        Desk { screen, spi: None, slots: Slots::default(), private, watched: false }
    }

    fn x(&self) -> Result<&X11, String> {
        self.screen.as_ref().map_err(Clone::clone)
    }

    fn spi(&mut self) -> Result<&Spi, String> {
        self.spi.get_or_insert_with(Spi::open).as_ref().map_err(|error| error.clone())
    }

    /// 是不是看不見的桌面
    pub fn is_private(&self) -> bool {
        self.private
    }

    pub fn arm(&mut self) -> Result<(), String> {
        self.x()?;
        if !self.watched {
            watch::start(&COMPUTER_USE)?;
            self.watched = true;
        }
        Ok(())
    }

    pub fn cursor(&mut self) -> Result<(i32, i32), String> {
        self.x()?.cursor()
    }

    pub fn screens(&mut self) -> Result<Vec<Rect>, String> {
        self.x()?.screens()
    }

    pub fn move_to(&mut self, x: i32, y: i32) -> Result<(), String> {
        self.x()?.move_to(x, y)
    }

    /// X11 自己會把間隔很短的兩下算成雙擊，不用 `count`
    pub fn press(&mut self, button: Button, down: bool, _count: i64) -> Result<(), String> {
        self.x()?.press(button, down)
    }

    pub fn scroll(&mut self, dx: i32, dy: i32) -> Result<(), String> {
        self.x()?.scroll(dx, dy)
    }

    /// 120＝一格；X11 只能整格捲，回傳剩下的
    pub fn wheel(&mut self, dx: i32, dy: i32) -> Result<(i32, i32), String> {
        self.scroll(dx / NOTCH, dy / NOTCH)?;
        Ok((dx % NOTCH, dy % NOTCH))
    }

    pub fn combo(&mut self, combo: &str) -> Result<(), String> {
        self.x()?.combo(combo)
    }

    pub fn type_text(&mut self, text: &str) -> Result<(), String> {
        self.x()?.type_text(text)
    }

    pub fn release_all(&mut self) {
        if let Ok(x) = &self.screen
            && let Err(error) = x.release_all()
        {
            eprintln!("{error}");
        }
    }

    /// 最近用過的在前
    pub fn windows(&mut self) -> Result<Vec<Window>, String> {
        if on_wayland() {
            return Ok(self.spi()?.windows());
        }
        self.x()?.windows()
    }

    /// 正在用的那個；釘在最上層的視窗永遠疊在最前面，不能只看疊放順序
    pub fn front(&mut self) -> Result<Option<Window>, String> {
        let active = if on_wayland() { None } else { self.x()?.active() };
        let shown: Vec<Window> = self.windows()?.into_iter().filter(|window| !window.minimized).collect();
        let at = shown.iter().position(|window| Some(window.id) == active).unwrap_or(0);
        Ok(shown.into_iter().nth(at))
    }

    pub fn shot(&mut self, window: &Window) -> Result<Shot, String> {
        if on_wayland() {
            return Err("Wayland 桌面不能在背景拍視窗".into());
        }
        self.x()?.shot(window)
    }

    pub fn items(&mut self, window: &Window) -> Result<Vec<Item>, String> {
        let shadow = self.screen.as_ref().map(|x| x.shadow(window.id as u32)).unwrap_or_default();
        self.spi()?.items(window, on_wayland(), shadow)
    }

    pub fn page(&mut self, window: &Window) -> Option<Page> {
        let shadow = self.screen.as_ref().map(|x| x.shadow(window.id as u32)).unwrap_or_default();
        self.spi().ok()?.page(window, on_wayland(), shadow)
    }

    /// 工作列、面板上的東西
    pub fn bars(&mut self, area: &Rect, _front: Option<&Window>) -> Vec<Item> {
        let docks = self.x().map(X11::docks).unwrap_or_default();
        docks.iter().filter(|dock| area.contains(dock.rect.middle())).filter_map(|dock| self.items(dock).ok()).flatten().collect()
    }

    pub fn invoke(&mut self, item: &Item) -> Result<&'static str, String> {
        // 輸入欄位的動作是「送出」（等於按 Enter），不是把游標放進去；那件事一定會搶焦點
        if item.kind == "edit" { Err("輸入欄位不用先按，直接用 set_value 填字".into()) } else { item.node.invoke() }
    }

    pub fn open_menu(&mut self, item: &Item) -> Result<&'static str, String> {
        item.node.open_menu()
    }

    pub fn set_value(&mut self, item: &Item, text: &str) -> Result<&'static str, String> {
        item.node.set_value(text)
    }

    pub fn insert_text(&mut self, item: &Item, text: &str) -> Result<&'static str, String> {
        item.node.insert_text(text)
    }

    pub fn window_key(&mut self, window: &Window, combo: &str) -> Result<&'static str, String> {
        if on_wayland() {
            return Err("Wayland 桌面不能把按鍵送給背景視窗，請改用 invoke 或 set_value".into());
        }
        self.x()?.send_key(window.id as u32, combo).map(|()| "x11_send_event")
    }

    pub fn focus(&mut self, window: &Window) -> Result<(), String> {
        self.x()?.focus(window.id as u32)
    }
}

pub fn extra(desk: &mut Desk, op: &str, req: &Value) -> Result<Value, String> {
    if desk.private && op == "launch" {
        return hidden::launch(req);
    }
    desk.slots.handle(op, req)
}

pub fn start(args: &[String], serve: fn(Desk)) -> i32 {
    match args.first().map(String::as_str) {
        Some("hidden") => {
            if let Err(error) = hidden::enter() {
                emit(&json!({ "type": "failed", "error": error }));
                return 1;
            }
        }
        Some("hidden-bus") => {}
        _ => {
            serve(Desk::open());
            return 0;
        }
    }
    serve(Desk::with(true));
    hidden::leave()
}
