//! 畫面元件（AT-SPI 無障礙資料）。執行時才載入系統的 libatspi；沒有它、或那支程式沒開無障礙時就沒有清單。
//! 只讀不改使用者的無障礙設定，也只讀元件名稱，不讀輸入框裡的內容。

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr::null_mut;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use super::super::{Item, MAX_ITEMS, MIN_SIDE, Page, Rect, Window, is_spinner, one_line};

type Raw = *mut c_void;
type Error = *mut Raw;

const TIMEOUT_MS: c_int = 1500;
/// 整個視窗最多問這麼久，太大的網頁或表格列到一半就好
const BUDGET: Duration = Duration::from_millis(2500);
/// 只看網頁載入好了沒，不能拖慢操作
const PAGE_BUDGET: Duration = Duration::from_millis(400);
const MAX_CHILDREN: c_int = 500;
const BY_WINDOW: c_int = 1;

const ROLE_PROGRESS: c_int = 42;
const ROLES_PAGE: [c_int; 2] = [82, 95];

const STATE_BUSY: c_int = 3;
const STATE_EDITABLE: c_int = 7;
const STATE_FOCUSED: c_int = 12;
const STATE_SHOWING: c_int = 25;

/// 跟 Windows 版用同樣的種類名稱。號碼是 `AtspiRole`
fn kind_of(role: c_int, editable: bool) -> Option<&'static str> {
    Some(match role {
        10 | 43 | 57 | 62 | 129 => "button",
        7 | 130 => "checkbox",
        11 => "combo",
        40 | 61 | 77 | 79 if editable => "edit",
        88 => "link",
        13 | 26 | 32 => "listitem",
        8 | 33 | 35 | 45 => "menuitem",
        44 => "radio",
        15 | 51 => "slider",
        37 => "tab",
        91 => "treeitem",
        56 | 90 => "dataitem",
        52 => "spinner",
        _ => return None,
    })
}

fn is_menu(action: &str) -> bool {
    matches!(action, "showmenu" | "show menu" | "menu" | "showcontextmenu")
}

/// 哪個動作最像「按下去」。GTK 的表格每一格都是「展開、編輯、啟用」三個，第一個多半沒反應
fn press_rank(action: &str) -> Option<u8> {
    match action {
        "setfocus" | "set focus" | "scroll to visible" => None,
        _ if is_menu(action) => None,
        "click" | "press" | "activate" | "toggle" | "jump" | "check" | "uncheck" | "select" | "open" | "dodefault" => Some(0),
        "expand or contract" | "edit" => Some(2),
        _ => Some(1),
    }
}

macro_rules! library {
    ($($name:ident($($arg:ty),*) $(-> $back:ty)?;)*) => {
        #[allow(non_snake_case)]
        struct Api { $($name: unsafe extern "C" fn($($arg),*) $(-> $back)?,)* }
        impl Api {
            fn load() -> Option<Api> {
                // 載入後就一直用到程式結束
                let open = |file: &str| unsafe { libloading::Library::new(file) }.map(|library| &*Box::leak(Box::new(library)));
                let files = [open("libatspi.so.0"), open("libgobject-2.0.so.0"), open("libglib-2.0.so.0")];
                let find = |name: &str| files.iter().flatten().find_map(|library| unsafe { library.get::<unsafe extern "C" fn()>(name.as_bytes()) }.ok().map(|found| *found));
                Some(Api { $($name: unsafe { std::mem::transmute::<unsafe extern "C" fn(), unsafe extern "C" fn($($arg),*) $(-> $back)?>(find(stringify!($name))?) },)* })
            }
        }
    };
}

library! {
    g_free(Raw);
    g_error_free(Raw);
    g_object_unref(Raw);
    atspi_init() -> c_int;
    atspi_set_timeout(c_int, c_int);
    atspi_get_desktop(c_int) -> Raw;
    atspi_accessible_get_process_id(Raw, Error) -> c_int;
    atspi_accessible_get_child_count(Raw, Error) -> c_int;
    atspi_accessible_get_child_at_index(Raw, c_int, Error) -> Raw;
    atspi_accessible_get_index_in_parent(Raw, Error) -> c_int;
    atspi_accessible_get_parent(Raw, Error) -> Raw;
    atspi_accessible_get_application(Raw, Error) -> Raw;
    atspi_accessible_get_name(Raw, Error) -> *mut c_char;
    atspi_accessible_get_toolkit_name(Raw, Error) -> *mut c_char;
    atspi_accessible_get_description(Raw, Error) -> *mut c_char;
    atspi_accessible_get_role(Raw, Error) -> c_int;
    atspi_accessible_get_state_set(Raw) -> Raw;
    atspi_state_set_contains(Raw, c_int) -> c_int;
    atspi_accessible_get_component_iface(Raw) -> Raw;
    atspi_component_get_extents(Raw, c_int, Error) -> *mut Extents;
    atspi_accessible_get_action_iface(Raw) -> Raw;
    atspi_action_get_n_actions(Raw, Error) -> c_int;
    atspi_action_get_action_name(Raw, c_int, Error) -> *mut c_char;
    atspi_action_do_action(Raw, c_int, Error) -> c_int;
    atspi_accessible_get_selection_iface(Raw) -> Raw;
    atspi_selection_select_child(Raw, c_int, Error) -> c_int;
    atspi_accessible_get_editable_text_iface(Raw) -> Raw;
    atspi_editable_text_set_text_contents(Raw, *const c_char, Error) -> c_int;
    atspi_editable_text_insert_text(Raw, c_int, *const c_char, c_int, Error) -> c_int;
    atspi_accessible_get_text_iface(Raw) -> Raw;
    atspi_text_get_caret_offset(Raw, Error) -> c_int;
    atspi_accessible_get_value_iface(Raw) -> Raw;
    atspi_value_set_current_value(Raw, f64, Error) -> c_int;
}

#[repr(C)]
struct Extents {
    x: c_int,
    y: c_int,
    width: c_int,
    height: c_int,
}

static API: OnceLock<Option<Api>> = OnceLock::new();

/// 一個元件（或它的某個介面）；用完會歸還
pub struct Node {
    raw: Raw,
    api: &'static Api,
}

impl Drop for Node {
    fn drop(&mut self) {
        unsafe { (self.api.g_object_unref)(self.raw) };
    }
}

impl Node {
    /// 叫一次，對方沒回應或不支援就是 None
    fn ask<T>(&self, call: impl FnOnce(&'static Api, Raw, Error) -> T) -> Option<T> {
        let mut error: Raw = null_mut();
        let value = call(self.api, self.raw, &raw mut error);
        if error.is_null() {
            return Some(value);
        }
        unsafe { (self.api.g_error_free)(error) };
        None
    }

    fn wrap(&self, raw: Raw) -> Option<Node> {
        (!raw.is_null()).then(|| Node { raw, api: self.api })
    }

    fn words(&self, call: impl FnOnce(&'static Api, Raw, Error) -> *mut c_char) -> String {
        let Some(raw) = self.ask(call).filter(|raw| !raw.is_null()) else { return String::new() };
        let words = one_line(&unsafe { CStr::from_ptr(raw) }.to_string_lossy());
        unsafe { (self.api.g_free)(raw.cast()) };
        words
    }

    fn name(&self) -> String {
        self.words(|api, raw, error| unsafe { (api.atspi_accessible_get_name)(raw, error) })
    }

    /// 只有圖示的按鈕常常只寫說明
    fn label(&self) -> String {
        let name = self.name();
        if name.is_empty() { self.words(|api, raw, error| unsafe { (api.atspi_accessible_get_description)(raw, error) }) } else { name }
    }

    fn role(&self) -> c_int {
        self.ask(|api, raw, error| unsafe { (api.atspi_accessible_get_role)(raw, error) }).unwrap_or(0)
    }

    /// 顯示中、可編輯、有游標、還在載入
    fn states(&self) -> [bool; 4] {
        let Some(set) = self.wrap(unsafe { (self.api.atspi_accessible_get_state_set)(self.raw) }) else { return [false; 4] };
        [STATE_SHOWING, STATE_EDITABLE, STATE_FOCUSED, STATE_BUSY].map(|state| unsafe { (self.api.atspi_state_set_contains)(set.raw, state) } != 0)
    }

    fn children(&self) -> Vec<Node> {
        let count = self.ask(|api, raw, error| unsafe { (api.atspi_accessible_get_child_count)(raw, error) }).unwrap_or(0);
        (0..count.min(MAX_CHILDREN)).filter_map(|index| self.wrap(self.ask(|api, raw, error| unsafe { (api.atspi_accessible_get_child_at_index)(raw, index, error) })?)).collect()
    }

    /// 在自己視窗裡的位置
    fn extents(&self) -> Option<Rect> {
        let part = self.wrap(unsafe { (self.api.atspi_accessible_get_component_iface)(self.raw) })?;
        let raw = part.ask(|api, raw, error| unsafe { (api.atspi_component_get_extents)(raw, BY_WINDOW, error) }).filter(|raw| !raw.is_null())?;
        let Extents { x, y, width, height } = *unsafe { &*raw };
        unsafe { (self.api.g_free)(raw.cast()) };
        Some(Rect::new(x, y, width, height))
    }

    fn action_names(&self) -> Vec<String> {
        let count = self.ask(|api, raw, error| unsafe { (api.atspi_action_get_n_actions)(raw, error) }).unwrap_or(0);
        (0..count.min(16)).map(|index| self.words(|api, raw, error| unsafe { (api.atspi_action_get_action_name)(raw, index, error) }).to_ascii_lowercase()).collect()
    }

    /// 做 `rank` 給的號碼最小的那個動作（None＝不要）；回傳有沒有這種動作
    fn act(&self, rank: impl Fn(&str) -> Option<u8>) -> bool {
        let Some(actions) = self.wrap(unsafe { (self.api.atspi_accessible_get_action_iface)(self.raw) }) else { return false };
        let names = actions.action_names();
        let Some((_, index)) = names.iter().enumerate().filter_map(|(index, name)| Some((rank(name)?, index))).min() else { return false };
        // 按了會跳出對話框的按鈕常常要等對話框關掉才回應，等不到不代表沒按到
        actions.ask(|api, raw, error| unsafe { (api.atspi_action_do_action)(raw, index as c_int, error) }).is_none_or(|done| done != 0)
    }

    /// 分頁、清單項目：叫上一層選它
    fn select(&self) -> bool {
        let picked = || {
            let index = self.ask(|api, raw, error| unsafe { (api.atspi_accessible_get_index_in_parent)(raw, error) })?;
            let parent = self.wrap(self.ask(|api, raw, error| unsafe { (api.atspi_accessible_get_parent)(raw, error) })?)?;
            let list = self.wrap(unsafe { (self.api.atspi_accessible_get_selection_iface)(parent.raw) })?;
            list.ask(|api, raw, error| unsafe { (api.atspi_selection_select_child)(raw, index, error) })
        };
        picked().is_some_and(|done| done != 0)
    }

    pub fn invoke(&self) -> Result<&'static str, String> {
        if self.act(press_rank) {
            return Ok("atspi_action");
        }
        if self.select() { Ok("atspi_select") } else { Err("這個元件不能在背景按，請改用 fg_act".into()) }
    }

    pub fn open_menu(&self) -> Result<&'static str, String> {
        if self.act(|name| is_menu(name).then_some(0)) { Ok("atspi_menu") } else { Err("這個元件沒有能在背景叫出來的右鍵選單，請改用 fg_act".into()) }
    }

    pub fn set_value(&self, text: &str) -> Result<&'static str, String> {
        let words = CString::new(text).map_err(|_| "文字裡有不能輸入的字元")?;
        if let Some(field) = self.wrap(unsafe { (self.api.atspi_accessible_get_editable_text_iface)(self.raw) })
            && field.ask(|api, raw, error| unsafe { (api.atspi_editable_text_set_text_contents)(raw, words.as_ptr(), error) }).is_some_and(|done| done != 0)
        {
            return Ok("atspi_text");
        }
        if let (Ok(number), Some(value)) = (text.trim().parse::<f64>(), self.wrap(unsafe { (self.api.atspi_accessible_get_value_iface)(self.raw) }))
            && value.ask(|api, raw, error| unsafe { (api.atspi_value_set_current_value)(raw, number, error) }).is_some_and(|done| done != 0)
        {
            return Ok("atspi_value");
        }
        Err("這個元件不能在背景填字，請改用 fg_act".into())
    }

    pub fn insert_text(&self, text: &str) -> Result<&'static str, String> {
        let words = CString::new(text).map_err(|_| "文字裡有不能輸入的字元")?;
        let caret = self.wrap(unsafe { (self.api.atspi_accessible_get_text_iface)(self.raw) }).and_then(|field| field.ask(|api, raw, error| unsafe { (api.atspi_text_get_caret_offset)(raw, error) }));
        let field = self.wrap(unsafe { (self.api.atspi_accessible_get_editable_text_iface)(self.raw) }).ok_or("這個元件不能在背景填字，請改用 fg_act")?;
        let at = caret.unwrap_or(0).max(0);
        // 規格是位元組數，但 Qt 當成字數，照規格給會在後面補上亂碼。用什麼做的只有整支程式的那個節點答得出來
        let app = self.ask(|api, raw, error| unsafe { (api.atspi_accessible_get_application)(raw, error) }).and_then(|raw| self.wrap(raw));
        let qt = app.is_some_and(|app| app.words(|api, raw, error| unsafe { (api.atspi_accessible_get_toolkit_name)(raw, error) }).eq_ignore_ascii_case("qt"));
        let length = if qt { text.encode_utf16().count() } else { text.len() };
        let done = field.ask(|api, raw, error| unsafe { (api.atspi_editable_text_insert_text)(raw, at, words.as_ptr(), length as c_int, error) });
        if done.is_some_and(|done| done != 0) { Ok("atspi_insert") } else { Err("這個元件不能在背景填字，請改用 fg_act".into()) }
    }
}

/// 無障礙資料裡的一個視窗
struct Frame {
    pid: i32,
    index: usize,
    node: Node,
}

pub struct Spi {
    desktop: Node,
}

/// 元件座標換成螢幕座標：視窗左上角，跟「程式以為的大小」差幾倍
struct Place {
    x: i32,
    y: i32,
    scale: f64,
}

/// 程式回報的寬度要放大幾倍才是真的寬度；高解析度螢幕上 GTK 回報的是放大前的大小。對不起來就是另一個視窗
fn scale_of(window: &Window, node: &Node, shadow: [i32; 4]) -> Option<f64> {
    let told = node.extents().map(|rect| rect.width()).filter(|&width| width > 0)?;
    let ratios = [0, shadow[0] + shadow[1]].map(|extra| f64::from(window.rect.width() - extra) / f64::from(told));
    let whole = |ratio: &f64| *ratio > 0.9 && (ratio * 4.0 - (ratio * 4.0).round()).abs() < 0.08;
    ratios.into_iter().find(whole).map(|ratio| (ratio * 4.0).round() / 4.0)
}

impl Place {

    fn put(&self, rect: Rect) -> Rect {
        let at = |value: i32| (f64::from(value) * self.scale).round() as i32;
        Rect::new(self.x + at(rect.left), self.y + at(rect.top), at(rect.width()), at(rect.height()))
    }
}

impl Spi {
    pub fn open() -> Result<Spi, String> {
        const MISSING: &str = "這台電腦沒有無障礙服務（at-spi2-core），讀不到畫面上的元件";
        let api = API.get_or_init(Api::load).as_ref().ok_or(MISSING)?;
        // 0＝好了，1＝已經開過
        if unsafe { (api.atspi_init)() } > 1 {
            return Err(MISSING.into());
        }
        let raw = unsafe { (api.atspi_get_desktop)(0) };
        if raw.is_null() {
            return Err(MISSING.into());
        }
        // 不要呼叫 atspi_accessible_set_cache_mask 關快取：libatspi 收到元件清單時會在處理訊息的途中再問一次而卡死
        unsafe { (api.atspi_set_timeout)(TIMEOUT_MS, TIMEOUT_MS) };
        Ok(Spi { desktop: Node { raw, api } })
    }

    fn frames(&self) -> Vec<Frame> {
        let apps = self.desktop.children();
        let frames = apps.iter().flat_map(|app| {
            let pid = app.ask(|api, raw, error| unsafe { (api.atspi_accessible_get_process_id)(raw, error) }).unwrap_or(0);
            app.children().into_iter().enumerate().map(move |(index, node)| Frame { pid, index, node })
        });
        frames.collect()
    }

    /// Wayland 上問不到視窗，改用無障礙資料裡的視窗；沒有螢幕位置，只有大小
    pub fn windows(&self) -> Vec<Window> {
        let shown = self.frames().into_iter().filter(|frame| frame.node.states()[0]);
        let described = shown.map(|Frame { pid, index, node }| Window {
            id: i64::from(pid) * 1000 + index as i64,
            title: node.name(),
            rect: node.extents().unwrap_or_default(),
            pid,
            minimized: false,
        });
        described.filter(|window| !window.title.is_empty() && window.rect.width() > 0).collect()
    }

    /// 這個視窗在無障礙資料裡是哪一個，跟座標要放大幾倍
    fn frame(&self, window: &Window, by_id: bool, shadow: [i32; 4]) -> Option<(Node, f64)> {
        let mut frames = self.frames();
        if by_id {
            let at = frames.iter().position(|frame| i64::from(frame.pid) * 1000 + frame.index as i64 == window.id)?;
            return Some((frames.swap_remove(at).node, 1.0));
        }
        // 沙箱裡的程式（Flatpak）號碼會不一樣，那就只看標題
        let same_app = frames.iter().any(|frame| frame.pid == window.pid);
        frames.retain(|frame| !same_app || frame.pid == window.pid);
        let mut close: Vec<(bool, Option<f64>, Node)> = frames.into_iter().map(|frame| (frame.node.name() == window.title, scale_of(window, &frame.node, shadow), frame.node)).collect();
        // 標題與大小都對的最準；只對一樣也算，但沒有標題時要是同一支程式
        close.retain(|(titled, scale, _)| *titled || (same_app && scale.is_some()));
        close.sort_by_key(|(titled, scale, _)| (!titled, scale.is_none()));
        let (_, scale, node) = close.into_iter().next()?;
        Some((node, scale.unwrap_or(1.0)))
    }

    /// 視窗裡的網頁載入好了沒；沒有網頁就是 None
    pub fn page(&self, window: &Window, by_id: bool, shadow: [i32; 4]) -> Option<Page> {
        let (root, _) = self.frame(window, by_id, shadow)?;
        let deadline = Instant::now() + PAGE_BUDGET;
        let mut page: Option<Page> = None;
        let mut left: Vec<(Node, bool)> = root.children().into_iter().rev().map(|node| (node, false)).collect();
        while let Some((node, inside)) = left.pop() {
            if Instant::now() > deadline {
                break;
            }
            let [showing, editable, _, busy] = node.states();
            if !showing {
                continue;
            }
            let role = node.role();
            let inside = inside || ROLES_PAGE.contains(&role);
            if inside {
                let found = page.get_or_insert(Page { empty: true, busy: false });
                found.empty &= kind_of(role, editable).is_none();
                found.busy |= (busy && ROLES_PAGE.contains(&role)) || (role == ROLE_PROGRESS && node.extents().is_some_and(|rect| is_spinner(&rect)));
                if found.busy {
                    break;
                }
            }
            left.extend(node.children().into_iter().rev().map(|child| (child, inside)));
        }
        page
    }

    /// 由上到下、由左到右列出顯示中的元件
    pub fn items(&self, window: &Window, by_id: bool, shadow: [i32; 4]) -> Result<Vec<Item>, String> {
        let (root, scale) = self.frame(window, by_id, shadow).ok_or("這個視窗沒有提供元件清單（那支程式沒有開無障礙功能）")?;
        let place = Place { x: window.rect.left, y: window.rect.top, scale };
        let deadline = Instant::now() + BUDGET;
        let mut items = Vec::new();
        let mut left: Vec<Node> = root.children().into_iter().rev().collect();
        while let Some(node) = left.pop() {
            if items.len() >= MAX_ITEMS || Instant::now() > deadline {
                break;
            }
            let [showing, editable, focused, _] = node.states();
            if !showing {
                continue;
            }
            left.extend(node.children().into_iter().rev());
            let Some(kind) = kind_of(node.role(), editable) else { continue };
            let Some(rect) = node.extents().map(|rect| place.put(rect)) else { continue };
            let name = node.label();
            // 沒有名稱的「選單」是整片選單本身，不是其中一項
            if rect.width() >= MIN_SIDE && rect.height() >= MIN_SIDE && !(kind == "menuitem" && name.is_empty()) {
                items.push(Item { kind, rect, name, focused, node });
            }
        }
        Ok(items)
    }
}
