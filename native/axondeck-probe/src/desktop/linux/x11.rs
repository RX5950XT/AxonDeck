//! X11：視窗清單、視窗截圖、滑鼠。鍵盤在 keys.rs。

use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::composite::{ConnectionExt as _, Redirect};
use x11rb::protocol::randr::ConnectionExt as _;
use x11rb::protocol::xproto::*;
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

use super::super::{Button, Rect, Shot, Window, one_line};

/// WM 沒回報時，太小的視窗通常是看不到的輔助視窗
const MIN_WINDOW: i32 = 10;
const LINK_LOST: &str = "跟桌面（X11）的連線斷了";

x11rb::atom_manager! {
    pub Atoms: AtomsCookie {
        UTF8_STRING,
        _GTK_FRAME_EXTENTS,
        _NET_ACTIVE_WINDOW,
        _NET_CLIENT_LIST,
        _NET_CLIENT_LIST_STACKING,
        _NET_CURRENT_DESKTOP,
        _NET_SUPPORTING_WM_CHECK,
        _NET_WM_DESKTOP,
        _NET_WM_NAME,
        _NET_WM_PID,
        _NET_WM_STATE,
        _NET_WM_STATE_ABOVE,
        _NET_WM_STATE_HIDDEN,
        _NET_WM_STATE_SKIP_TASKBAR,
        _NET_WM_WINDOW_TYPE,
        _NET_WM_WINDOW_TYPE_DESKTOP,
        _NET_WM_WINDOW_TYPE_DOCK,
    }
}

#[derive(PartialEq)]
enum Layer {
    App,
    Dock,
    Other,
}

pub struct X11 {
    pub con: RustConnection,
    pub root: u32,
    atoms: Atoms,
    /// 看不見的桌面沒有視窗管理員，清單要自己從根視窗找
    private: bool,
    /// 合成器在跑的話會佔著這個名字
    compositor: u32,
}

/// 固定出現在每個工作區的視窗
const EVERY_DESKTOP: u32 = u32::MAX;

/// 協定錯誤（視窗剛好關掉）與斷線都變成一句話
pub fn lost<E: std::fmt::Display>(error: E) -> String {
    eprintln!("x11: {error}");
    LINK_LOST.into()
}

impl X11 {
    pub fn open(private: bool) -> Result<X11, String> {
        let (con, screen) = x11rb::connect(None).map_err(|error| {
            eprintln!("x11: {error}");
            "連不上桌面（X11）".to_string()
        })?;
        let root = con.setup().roots[screen].root;
        let atoms = Atoms::new(&con).map_err(lost)?.reply().map_err(lost)?;
        for name in ["XTEST", "Composite"] {
            if con.extension_information(name.to_string().leak()).map_err(lost)?.is_none() {
                return Err(format!("這個桌面（X11）沒有 {name}，不能操控"));
            }
        }
        con.composite_query_version(0, 4).map_err(lost)?.reply().map_err(lost)?;
        if private {
            // 被別的視窗蓋住的部分也保留下來
            con.composite_redirect_subwindows(root, Redirect::AUTOMATIC).map_err(lost)?;
        }
        let compositor = con.intern_atom(false, format!("_NET_WM_CM_S{screen}").as_bytes()).map_err(lost)?.reply().map_err(lost)?.atom;
        Ok(X11 { con, root, atoms, private, compositor })
    }

    fn numbers(&self, window: u32, property: u32) -> Vec<u32> {
        let reply = self.con.get_property(false, window, property, AtomEnum::ANY, 0, 4096).ok().and_then(|cookie| cookie.reply().ok());
        reply.and_then(|reply| Some(reply.value32()?.collect())).unwrap_or_default()
    }

    fn words(&self, window: u32, property: u32) -> String {
        let reply = self.con.get_property(false, window, property, AtomEnum::ANY, 0, 1024).ok().and_then(|cookie| cookie.reply().ok());
        // 其他編碼（COMPOUND_TEXT）是很舊的寫法，看不懂就當沒有
        let Some(reply) = reply.filter(|reply| reply.type_ == self.atoms.UTF8_STRING || reply.type_ == u32::from(AtomEnum::STRING)) else { return String::new() };
        // 舊程式的 WM_NAME 是 Latin-1，一個位元組就是一個字
        let latin = std::str::from_utf8(&reply.value).is_err();
        let text = if latin { reply.value.iter().map(|&byte| byte as char).collect() } else { String::from_utf8_lossy(&reply.value).into_owned() };
        // WM_CLASS 用 0 隔開「個體名、程式名」，取最後一個
        one_line(text.trim_end_matches('\0').rsplit('\0').next().unwrap_or(""))
    }

    /// 最上層的在前
    fn stack(&self) -> Result<Vec<u32>, String> {
        if !self.private {
            for list in [self.atoms._NET_CLIENT_LIST_STACKING, self.atoms._NET_CLIENT_LIST] {
                let windows = self.numbers(self.root, list);
                if !windows.is_empty() {
                    return Ok(windows.into_iter().rev().collect());
                }
            }
        }
        let children = self.con.query_tree(self.root).map_err(lost)?.reply().map_err(lost)?.children;
        Ok(children.into_iter().rev().filter(|&window| self.shown(window)).collect())
    }

    fn shown(&self, window: u32) -> bool {
        let reply = self.con.get_window_attributes(window).ok().and_then(|cookie| cookie.reply().ok());
        reply.is_some_and(|it| it.class == WindowClass::INPUT_OUTPUT && it.map_state == MapState::VIEWABLE)
    }

    /// 內容區在整個桌面的位置（不含視窗管理員畫的標題列，跟截到的圖同一塊）
    pub fn rect_of(&self, window: u32) -> Option<Rect> {
        let size = self.con.get_geometry(window).ok()?.reply().ok()?;
        let at = self.con.translate_coordinates(window, self.root, 0, 0).ok()?.reply().ok()?;
        Some(Rect::new(at.dst_x.into(), at.dst_y.into(), size.width.into(), size.height.into()))
    }

    /// GTK 自己畫的陰影：左、右、上、下
    pub fn shadow(&self, window: u32) -> [i32; 4] {
        <[u32; 4]>::try_from(self.numbers(window, self.atoms._GTK_FRAME_EXTENTS)).map(|sides| sides.map(|side| side as i32)).unwrap_or_default()
    }

    fn layer(&self, window: u32) -> Layer {
        let kinds = self.numbers(window, self.atoms._NET_WM_WINDOW_TYPE);
        if kinds.contains(&self.atoms._NET_WM_WINDOW_TYPE_DOCK) {
            return Layer::Dock;
        }
        let states = self.numbers(window, self.atoms._NET_WM_STATE);
        // Electron 在 Linux 沒辦法把視窗移出工作列，Axon 的懸浮視窗、亮邊用「自己開的又永遠在最上層」來認
        let ours = states.contains(&self.atoms._NET_WM_STATE_ABOVE) && self.pid(window) == std::os::unix::process::parent_id();
        let hidden_from_list = ours || states.contains(&self.atoms._NET_WM_STATE_SKIP_TASKBAR);
        let desktop = kinds.contains(&self.atoms._NET_WM_WINDOW_TYPE_DESKTOP);
        if desktop || (hidden_from_list && !self.private) { Layer::Other } else { Layer::App }
    }

    fn pid(&self, window: u32) -> u32 {
        self.numbers(window, self.atoms._NET_WM_PID).first().copied().unwrap_or(0)
    }

    /// 在別的工作區，現在看不到。多數視窗管理員會把那些視窗收起來，看 `shown` 就好；GNOME、Cinnamon、KDE 會留著。
    /// 不能只比編號：i3 這類每塊螢幕各有自己的工作區，編號不同也可能正看得到
    fn elsewhere(&self, window: u32) -> bool {
        let number = |window: u32, name: u32| self.numbers(window, name).first().copied();
        let current = number(self.root, self.atoms._NET_CURRENT_DESKTOP);
        let away = number(window, self.atoms._NET_WM_DESKTOP).zip(current).is_some_and(|(own, current)| own != EVERY_DESKTOP && own != current);
        let manager = || number(self.root, self.atoms._NET_SUPPORTING_WM_CHECK).map(|check| self.words(check, self.atoms._NET_WM_NAME).to_ascii_lowercase()).unwrap_or_default();
        away && ["mutter", "gnome shell", "kwin"].iter().any(|name| manager().contains(name))
    }

    fn describe(&self, window: u32) -> Option<Window> {
        let rect = self.rect_of(window)?;
        let named = [self.atoms._NET_WM_NAME, AtomEnum::WM_NAME.into(), AtomEnum::WM_CLASS.into()].into_iter().map(|name| self.words(window, name)).find(|title| !title.is_empty());
        Some(Window {
            id: window.into(),
            title: named.unwrap_or_default(),
            rect,
            pid: self.pid(window) as i32,
            minimized: self.numbers(window, self.atoms._NET_WM_STATE).contains(&self.atoms._NET_WM_STATE_HIDDEN) || !self.shown(window) || self.elsewhere(window),
        })
    }

    pub fn windows(&self) -> Result<Vec<Window>, String> {
        let apps = self.stack()?.into_iter().filter(|&window| self.layer(window) == Layer::App).filter_map(|window| self.describe(window));
        // 選單這類彈出視窗沒有標題，在看不見的桌面上也要能操作
        let listed = |window: &Window| window.rect.width() >= MIN_WINDOW && window.rect.height() >= MIN_WINDOW && (self.private || !window.title.is_empty());
        Ok(apps.filter(listed).map(|window| if window.title.is_empty() { Window { title: "（沒有標題，可能是選單）".into(), ..window } } else { window }).collect())
    }

    /// 拿到鍵盤的視窗；看不見的桌面沒有視窗管理員，不會有
    pub fn active(&self) -> Option<i64> {
        self.numbers(self.root, self.atoms._NET_ACTIVE_WINDOW).first().map(|&window| window.into())
    }

    /// 工作列、面板
    pub fn docks(&self) -> Vec<Window> {
        self.stack().unwrap_or_default().into_iter().filter(|&window| self.layer(window) == Layer::Dock).filter_map(|window| self.describe(window)).collect()
    }

    /// 根視窗底下、包著這個視窗的那一層（視窗管理員的外框）
    fn outermost(&self, window: u32) -> Result<u32, String> {
        let mut top = window;
        loop {
            let parent = self.con.query_tree(top).map_err(lost)?.reply().map_err(lost)?.parent;
            if parent == self.root || parent == x11rb::NONE {
                return Ok(top);
            }
            top = parent;
        }
    }

    /// 只拍這個視窗，被蓋住的部分也拍得到
    pub fn shot(&self, window: &Window) -> Result<Shot, String> {
        let id = window.id as u32;
        if window.minimized || !self.shown(id) {
            return Err("視窗縮小了或在別的工作區，拍不到".into());
        }
        let top = self.outermost(id)?;
        // 看不見的桌面一開始就整片開好了
        if !self.private {
            self.con.composite_redirect_window(top, Redirect::AUTOMATIC).map_err(lost)?.check().map_err(lost)?;
            let composited = self.con.get_selection_owner(self.compositor).map_err(lost)?.reply().map_err(lost)?.owner != x11rb::NONE;
            if !composited {
                // 被蓋住的部分要等程式重畫
                std::thread::sleep(std::time::Duration::from_millis(120));
            }
        }
        let shot = self.picture_of(top, window);
        if !self.private {
            self.con.composite_unredirect_window(top, Redirect::AUTOMATIC).map_err(lost)?.check().map_err(lost)?;
        }
        shot
    }

    fn picture_of(&self, top: u32, window: &Window) -> Result<Shot, String> {
        let picture = self.con.generate_id().map_err(lost)?;
        self.con.composite_name_window_pixmap(top, picture).map_err(lost)?.check().map_err(lost)?;
        let shot = self.pixels(picture, top, window);
        self.con.free_pixmap(picture).map_err(lost)?;
        shot
    }

    fn pixels(&self, picture: u32, top: u32, window: &Window) -> Result<Shot, String> {
        let frame = self.con.get_geometry(top).map_err(lost)?.reply().map_err(lost)?;
        let border = i32::from(frame.border_width);
        let (left, right) = (window.rect.left - i32::from(frame.x) - border, window.rect.top - i32::from(frame.y) - border);
        let (x, y) = if top == window.id as u32 { (border, border) } else { (left, right) };
        let (width, height) = (window.rect.width(), window.rect.height());
        let image = self.con.get_image(ImageFormat::Z_PIXMAP, picture, x as i16, y as i16, width as u16, height as u16, !0).map_err(lost)?.reply().map_err(lost)?;
        let mut bgra = image.data;
        if bgra.len() != width as usize * height as usize * 4 {
            return Err("這個桌面的色彩格式不支援截圖".into());
        }
        bgra.chunks_exact_mut(4).for_each(|pixel| pixel[3] = 255);
        Ok(Shot { width: width as usize, height: height as usize, bgra })
    }

    /// 每塊螢幕的位置
    pub fn screens(&self) -> Result<Vec<Rect>, String> {
        let monitors = self.con.randr_get_monitors(self.root, true).map_err(lost)?.reply();
        let list: Vec<Rect> = monitors.map(|reply| reply.monitors.iter().map(|it| Rect::new(it.x.into(), it.y.into(), it.width.into(), it.height.into())).collect()).unwrap_or_default();
        if !list.is_empty() {
            return Ok(list);
        }
        Ok(self.rect_of(self.root).into_iter().collect())
    }

    pub fn cursor(&self) -> Result<(i32, i32), String> {
        let at = self.con.query_pointer(self.root).map_err(lost)?.reply().map_err(lost)?;
        Ok((at.root_x.into(), at.root_y.into()))
    }

    /// 送一個滑鼠或鍵盤訊號
    pub fn fake(&self, kind: u8, detail: u8, (x, y): (i32, i32)) -> Result<(), String> {
        self.con.xtest_fake_input(kind, detail, x11rb::CURRENT_TIME, self.root, x as i16, y as i16, 0).map_err(lost)?;
        self.con.flush().map_err(lost)
    }

    pub fn move_to(&self, x: i32, y: i32) -> Result<(), String> {
        self.fake(MOTION_NOTIFY_EVENT, 0, (x, y))
    }

    pub fn press(&self, button: Button, down: bool) -> Result<(), String> {
        let number = match button {
            Button::Left => 1,
            Button::Middle => 2,
            Button::Right => 3,
        };
        self.fake(if down { BUTTON_PRESS_EVENT } else { BUTTON_RELEASE_EVENT }, number, (0, 0))
    }

    /// 滾輪一格就是按一下第 4～7 顆鍵（上、下、左、右）
    pub fn scroll(&self, dx: i32, dy: i32) -> Result<(), String> {
        for (turns, button) in [(dy, if dy > 0 { 4 } else { 5 }), (dx, if dx > 0 { 7 } else { 6 })] {
            for _ in 0..turns.abs() {
                self.fake(BUTTON_PRESS_EVENT, button, (0, 0))?;
                self.fake(BUTTON_RELEASE_EVENT, button, (0, 0))?;
                std::thread::sleep(std::time::Duration::from_millis(8));
            }
        }
        Ok(())
    }

    /// 移到最上面並拿到鍵盤
    pub fn focus(&self, window: u32) -> Result<(), String> {
        if !self.private {
            // 視窗管理員才知道怎麼叫回縮小的、在別的工作區的。2＝使用者自己要的，不會被當成搶焦點擋下
            let ask = ClientMessageEvent::new(32, window, self.atoms._NET_ACTIVE_WINDOW, [2, x11rb::CURRENT_TIME, 0, 0, 0]);
            self.con.send_event(false, self.root, EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY, ask).map_err(lost)?;
            return self.con.sync().map_err(lost);
        }
        self.con.configure_window(window, &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE)).map_err(lost)?;
        let popup = self.con.get_window_attributes(window).map_err(lost)?.reply().map_err(lost)?.override_redirect;
        if !popup {
            self.con.set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME).map_err(lost)?;
        }
        self.con.sync().map_err(lost)?;
        std::thread::sleep(std::time::Duration::from_millis(30));
        Ok(())
    }
}
