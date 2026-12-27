//! macOS 的畫面元件（輔助使用 AX）。只讀元件名稱，不讀輸入框裡的內容。

use std::ptr::{NonNull, null};
use std::thread::sleep;
use std::time::{Duration, Instant};

use objc2_application_services::{AXCopyMultipleAttributeOptions, AXError, AXUIElement, AXValue, AXValueType};
use objc2_core_foundation::{CFArray, CFBoolean, CFNumber, CFRetained, CFString, CFType, CGPoint, CGSize};

use super::super::{Item, MAX_ITEMS, MIN_SIDE, Page, Rect, Window, is_spinner, one_line};
use super::keys;

/// 對方的程式卡住時不要跟著卡
const TIMEOUT_S: f32 = 1.5;
/// 整個視窗最多問這麼久，太大的網頁或表格列到一半就好
const BUDGET: Duration = Duration::from_millis(2500);
/// 只看網頁載入好了沒，不能拖慢操作
const PAGE_BUDGET: Duration = Duration::from_millis(400);
/// 選單列與小圖示加起來最多問這麼久
const BARS_BUDGET: Duration = Duration::from_millis(1000);
/// Chromium 系（瀏覽器、Electron）被問到才開始準備網頁裡的清單，等一下再問一次才完整
const CHROMIUM_WAIT: Duration = Duration::from_millis(300);
/// 很長的清單，看得到的那幾列可能排在很後面
const MAX_CHILDREN: usize = 5000;
const FOCUS_TRIES: u32 = 10;
const FOCUS_WAIT: Duration = Duration::from_millis(30);
const MAX_STATUS_APPS: usize = 24;
/// 視窗位置差幾點以內算同一個
const NEAR: i32 = 3;
const EVERYWHERE: Rect = Rect { left: i32::MIN / 4, top: i32::MIN / 4, right: i32::MAX / 4, bottom: i32::MAX / 4 };

const NOT_HERE: &str = "這個元件不能在背景按，請改用 fg_act";
const NO_ANSWER: &str = "那支程式沒有回應，讀不到元件清單";
const NO_TYPING: &str = "這個元件不能在背景填字，請改用 fg_act";

/// 一次問完一個元件要用的全部資料；順序跟 `Facts::read` 對應
const WANTED: [&str; 12] = [
    "AXRole", "AXSubrole", "AXPosition", "AXSize", "AXTitle", "AXDescription", "AXHelp", "AXPlaceholderValue", "AXFocused", "AXSelected", "AXChildren", "AXVisibleRows",
];

pub struct Node(CFRetained<AXUIElement>);

struct Facts {
    role: String,
    subrole: String,
    rect: Option<Rect>,
    name: String,
    focused: bool,
    selected: bool,
    children: Vec<Node>,
}

fn words(value: &CFType) -> String {
    value.downcast_ref::<CFString>().map(|text| one_line(&text.to_string())).unwrap_or_default()
}

fn truth(value: &CFType) -> bool {
    value.downcast_ref::<CFBoolean>().is_some_and(CFBoolean::as_bool)
}

fn nodes(value: CFRetained<CFType>) -> Vec<Node> {
    let Ok(list) = value.downcast::<CFArray>() else { return Vec::new() };
    let list = unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(list) };
    (0..list.len().min(MAX_CHILDREN)).filter_map(|index| list.get(index)?.downcast::<AXUIElement>().ok().map(Node)).collect()
}

fn rect_from(at: &CFType, size: &CFType) -> Option<Rect> {
    let (mut point, mut side) = (CGPoint { x: 0.0, y: 0.0 }, CGSize { width: 0.0, height: 0.0 });
    let read = unsafe { at.downcast_ref::<AXValue>()?.value(AXValueType::CGPoint, NonNull::from(&mut point).cast()) && size.downcast_ref::<AXValue>()?.value(AXValueType::CGSize, NonNull::from(&mut side).cast()) };
    let whole = |value: f64| value.round() as i32;
    read.then(|| Rect::new(whole(point.x), whole(point.y), whole(side.width), whole(side.height)))
}

fn overlap(a: &Rect, b: &Rect) -> Option<Rect> {
    let both = Rect { left: a.left.max(b.left), top: a.top.max(b.top), right: a.right.min(b.right), bottom: a.bottom.min(b.bottom) };
    (both.width() > 0 && both.height() > 0).then_some(both)
}

impl Node {
    pub fn app(pid: i32) -> Node {
        Node(unsafe { AXUIElement::new_application(pid) })
    }

    fn attr(&self, name: &'static str) -> Option<CFRetained<CFType>> {
        let mut raw: *const CFType = null();
        let error = unsafe { self.0.copy_attribute_value(&CFString::from_static_str(name), NonNull::from(&mut raw)) };
        let value = NonNull::new(raw.cast_mut()).map(|raw| unsafe { CFRetained::from_raw(raw) });
        value.filter(|_| error == AXError::Success)
    }

    fn list(&self, name: &'static str) -> Vec<Node> {
        self.attr(name).map(nodes).unwrap_or_default()
    }

    fn set(&self, name: &'static str, value: &CFType) -> bool {
        unsafe { self.0.set_attribute_value(&CFString::from_static_str(name), value) == AXError::Success }
    }

    fn can_set(&self, name: &'static str) -> bool {
        let mut answer = 0;
        let error = unsafe { self.0.is_attribute_settable(&CFString::from_static_str(name), NonNull::from(&mut answer)) };
        error == AXError::Success && answer != 0
    }

    fn facts(&self, wanted: &CFArray) -> Option<Facts> {
        let mut raw: *const CFArray = null();
        let error = unsafe { self.0.copy_multiple_attribute_values(wanted, AXCopyMultipleAttributeOptions::empty(), NonNull::from(&mut raw)) };
        let list = NonNull::new(raw.cast_mut()).map(|raw| unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(CFRetained::from_raw(raw)) })?;
        if error != AXError::Success || list.len() != WANTED.len() {
            return None;
        }
        // 沒有的那幾項會是別的型別，讀出來就是空的
        let values = list.to_vec();
        let [role, subrole, at, size, title, description, help, hint, focused, selected, children, rows] = values.as_slice() else { return None };
        let rows = nodes(rows.clone());
        Some(Facts {
            role: words(role),
            subrole: words(subrole),
            rect: rect_from(at, size),
            // 只有圖示的按鈕常常只寫說明
            name: [title, description, help, hint].into_iter().map(|value| words(value)).find(|name| !name.is_empty()).unwrap_or_default(),
            focused: truth(focused),
            selected: truth(selected),
            children: if rows.is_empty() { nodes(children.clone()) } else { rows },
        })
    }

    /// 清單的一列自己沒有名稱，用裡面的第一段字
    fn first_text(&self, wanted: &CFArray) -> String {
        let mut next = vec![self.list("AXChildren")];
        for _ in 0..4 {
            let level: Vec<Node> = next.drain(..).flatten().take(12).collect();
            for node in &level {
                let Some(facts) = node.facts(wanted) else { continue };
                let shown = match facts.role.as_str() {
                    "AXStaticText" | "AXTextField" => node.attr("AXValue").map(|value| words(&value)).unwrap_or_default(),
                    _ => facts.name,
                };
                if !shown.is_empty() {
                    return shown;
                }
                next.push(facts.children);
            }
        }
        String::new()
    }

    fn actions(&self) -> Vec<String> {
        let mut raw: *const CFArray = null();
        let error = unsafe { self.0.copy_action_names(NonNull::from(&mut raw)) };
        let Some(raw) = NonNull::new(raw.cast_mut()) else { return Vec::new() };
        let list = unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(CFRetained::from_raw(raw)) };
        if error == AXError::Success { list.to_vec().iter().map(|name| words(name)).collect() } else { Vec::new() }
    }

    fn act(&self, wanted: &[&'static str]) -> bool {
        let known = self.actions();
        let Some(name) = wanted.iter().find(|name| known.iter().any(|known| known == *name)) else { return false };
        // 按了會跳出對話框的按鈕常常要等對話框關掉才回應，等不到不代表沒按到
        matches!(unsafe { self.0.perform_action(&CFString::from_static_str(name)) }, AXError::Success | AXError::CannotComplete)
    }

    pub fn invoke(&self) -> Result<&'static str, String> {
        if self.act(&["AXPress", "AXPick"]) {
            return Ok("ax_press");
        }
        if self.can_set("AXSelected") && self.set("AXSelected", CFBoolean::new(true)) {
            return Ok("ax_select");
        }
        if self.act(&["AXOpen"]) { Ok("ax_open") } else { Err(NOT_HERE.into()) }
    }

    /// 把游標放進輸入欄位。網頁的欄位可以「按」，其他的直接設（AXConfirm 等於按 Enter，會把表單送出去，不能用）
    pub fn take_cursor(&self) -> Result<&'static str, String> {
        if self.act(&["AXPress"]) {
            return Ok("ax_press");
        }
        // Chromium 系設完要等網頁回報，馬上讀還是舊的
        let focused = || self.attr("AXFocused").is_some_and(|value| truth(&value));
        let placed = self.can_set("AXFocused") && self.set("AXFocused", CFBoolean::new(true)) && (0..FOCUS_TRIES).any(|turn| {
            sleep(if turn == 0 { Duration::ZERO } else { FOCUS_WAIT });
            focused()
        });
        if placed { Ok("ax_focus") } else { Err(NOT_HERE.into()) }
    }

    pub fn open_menu(&self) -> Result<&'static str, String> {
        if self.act(&["AXShowMenu"]) { Ok("ax_menu") } else { Err("這個元件沒有能在背景叫出來的右鍵選單，請改用 fg_act".into()) }
    }

    pub fn set_value(&self, text: &str) -> Result<&'static str, String> {
        if !self.can_set("AXValue") {
            return Err(NO_TYPING.into());
        }
        let is_number = self.attr("AXValue").is_some_and(|value| value.downcast_ref::<CFNumber>().is_some());
        let done = match text.trim().parse::<f64>() {
            Ok(number) if is_number => self.set("AXValue", &CFNumber::new_f64(number)),
            _ if is_number => return Err("這個元件要給數字".into()),
            _ => self.set("AXValue", &CFString::from_str(text)),
        };
        if done { Ok("ax_value") } else { Err(NO_TYPING.into()) }
    }

    /// 插在游標的位置；不支援的程式（多半是網頁）改成把按鍵交給它
    pub fn insert_text(&self, text: &str, has_cursor: bool) -> Result<&'static str, String> {
        if self.can_set("AXSelectedText") && self.set("AXSelectedText", &CFString::from_str(text)) {
            return Ok("ax_insert");
        }
        // 按鍵只會進游標所在的那一格
        if !has_cursor {
            self.take_cursor()?;
        }
        let mut pid = 0;
        if unsafe { self.0.pid(NonNull::from(&mut pid)) } != AXError::Success {
            return Err(NO_TYPING.into());
        }
        keys::type_quietly(text, pid).map(|()| "cg_event_pid")
    }
}

/// 跟 Windows 版用同樣的種類名稱；純文字、圖片、容器不列
fn kind_of(role: &str, subrole: &str, parent: &str) -> Option<&'static str> {
    Some(match role {
        "AXRadioButton" if parent == "AXTabGroup" => "tab",
        _ if subrole == "AXTabButton" => "tab",
        "AXButton" | "AXMenuButton" | "AXDisclosureTriangle" | "AXColorWell" | "AXDockItem" => "button",
        "AXCheckBox" | "AXSwitch" | "AXToggle" => "checkbox",
        "AXPopUpButton" | "AXComboBox" => "combo",
        "AXTextField" | "AXTextArea" | "AXSearchField" | "AXDateField" | "AXTimeField" => "edit",
        "AXLink" => "link",
        "AXMenuItem" | "AXMenuBarItem" => "menuitem",
        "AXRadioButton" => "radio",
        "AXSlider" => "slider",
        "AXIncrementor" => "spinner",
        "AXRow" if parent == "AXOutline" => "treeitem",
        "AXRow" => "dataitem",
        "AXGroup" | "AXImage" | "AXCell" if parent == "AXList" => "listitem",
        _ => return None,
    })
}

struct Step {
    node: Node,
    /// 看得到的範圍：捲出去的不算
    clip: Rect,
    parent: String,
}

pub struct Ax {
    wanted: CFRetained<CFArray<CFString>>,
}

impl Ax {
    pub fn new() -> Ax {
        // 對整個系統設定的時限，會套用到之後每一次詢問
        unsafe { AXUIElement::new_system_wide().set_messaging_timeout(TIMEOUT_S) };
        Ax { wanted: CFArray::from_retained_objects(&WANTED.map(CFString::from_static_str)) }
    }

    fn facts(&self, node: &Node) -> Option<Facts> {
        node.facts(self.wanted.as_opaque())
    }

    /// 系統視窗清單裡的這個視窗，在輔助使用資料裡是哪一個
    fn frame(&self, window: &Window) -> Result<Node, String> {
        let app = Node::app(window.pid);
        // 問這兩樣，瀏覽器與 Electron 才會開始準備網頁裡的清單；別的程式會不理。第一樣就沒回應的不用再等
        app.attr("AXRole").ok_or(NO_ANSWER)?;
        app.set("AXManualAccessibility", CFBoolean::new(true));
        let near = |rect: Rect| [rect.left - window.rect.left, rect.top - window.rect.top, rect.right - window.rect.right, rect.bottom - window.rect.bottom].iter().all(|gap| gap.abs() <= NEAR);
        let described = app.list("AXWindows").into_iter().filter_map(|node| self.facts(&node).map(|facts| (!facts.rect.is_some_and(near), facts.name != window.title, node)));
        let close = described.filter(|(far, other, _)| !far || !other).min_by_key(|(far, other, _)| (*far, *other));
        close.map(|(_, _, node)| node).ok_or_else(|| "這個視窗沒有提供元件清單".into())
    }

    /// 叫到最前面
    pub fn raise(&self, window: &Window) -> Result<(), String> {
        let raised = self.frame(window)?.act(&["AXRaise"]);
        let front = Node::app(window.pid).set("AXFrontmost", CFBoolean::new(true));
        if raised && front { Ok(()) } else { Err("這個視窗不能叫到最前面".into()) }
    }

    /// 由上到下、由左到右列出看得到的元件；第二個值＝網頁的部分還沒準備好
    fn walk(&self, roots: Vec<Node>, clip: Rect, parent: &str, deadline: Instant) -> (Vec<Item>, bool) {
        let step = |node: Node, clip: Rect, parent: &str| Step { node, clip, parent: parent.into() };
        let mut left: Vec<Step> = roots.into_iter().rev().map(|node| step(node, clip, parent)).collect();
        let (mut items, mut unready) = (Vec::new(), false);
        while let Some(Step { node, clip, parent }) = left.pop() {
            if items.len() >= MAX_ITEMS || Instant::now() > deadline {
                break;
            }
            let Some(facts) = self.facts(&node) else { continue };
            let role = facts.role.as_str();
            // 打開的選單會伸出視窗外面
            let clip = if role == "AXMenu" { EVERYWHERE } else { clip };
            let shown = facts.rect.and_then(|rect| overlap(&rect, &clip));
            let sized = facts.rect.is_some_and(|rect| rect.width() > 0 && rect.height() > 0);
            if sized && shown.is_none() {
                continue;
            }
            unready |= role == "AXWebArea" && facts.children.is_empty();
            let inner = if matches!(role, "AXScrollArea" | "AXWindow" | "AXSheet") { shown.unwrap_or(clip) } else { clip };
            // 沒打開的選單也列得出內容，但畫面上沒有
            if role != "AXMenuBarItem" || facts.selected {
                left.extend(facts.children.into_iter().rev().map(|child| step(child, inner, role)));
            }
            let (Some(kind), Some(rect)) = (kind_of(role, &facts.subrole, &parent), shown) else { continue };
            let is_row = matches!(kind, "treeitem" | "dataitem" | "listitem");
            let name = if is_row && facts.name.is_empty() { node.first_text(self.wanted.as_opaque()) } else { facts.name };
            // 沒有字的選單項目是分隔線，沒有字的清單項目只是排版
            let empty = name.is_empty() && matches!(kind, "menuitem" | "listitem");
            if !empty && rect.width() >= MIN_SIDE && rect.height() >= MIN_SIDE {
                items.push(Item { kind, rect, name, focused: facts.focused, node });
            }
        }
        (items, unready)
    }

    /// 視窗裡的網頁載入好了沒；沒有網頁就是 None
    pub fn page(&self, window: &Window) -> Option<Page> {
        let deadline = Instant::now() + PAGE_BUDGET;
        let mut page: Option<Page> = None;
        let mut left: Vec<(Node, bool)> = self.frame(window).ok()?.list("AXChildren").into_iter().rev().map(|node| (node, false)).collect();
        while let Some((node, inside)) = left.pop() {
            if Instant::now() > deadline {
                break;
            }
            let Some(facts) = self.facts(&node) else { continue };
            // 捲出去的不算
            if facts.rect.is_some_and(|rect| rect.width() > 0 && rect.height() > 0 && overlap(&rect, &window.rect).is_none()) {
                continue;
            }
            let role = facts.role.as_str();
            let area = role == "AXWebArea";
            let inside = inside || area;
            if inside {
                let found = page.get_or_insert(Page { empty: true, busy: false });
                found.empty &= kind_of(role, &facts.subrole, "").is_none();
                let unloaded = || node.attr("AXLoaded").is_some_and(|value| value.downcast_ref::<CFBoolean>().is_some_and(|loaded| !loaded.as_bool()));
                let turning = || matches!(role, "AXProgressIndicator" | "AXBusyIndicator") && facts.rect.is_some_and(|rect| is_spinner(&rect));
                found.busy |= (area && unloaded()) || turning();
                if found.busy {
                    break;
                }
            }
            left.extend(facts.children.into_iter().rev().map(|child| (child, inside)));
        }
        page
    }

    pub fn items(&self, window: &Window) -> Result<Vec<Item>, String> {
        let deadline = Instant::now() + BUDGET;
        let list = || Ok::<_, String>(self.walk(self.frame(window)?.list("AXChildren"), window.rect, "AXWindow", deadline));
        let (items, unready) = list()?;
        if (!unready && !items.is_empty()) || Instant::now() + CHROMIUM_WAIT > deadline {
            return Ok(items);
        }
        sleep(CHROMIUM_WAIT);
        // 第二輪剩的時間比較少，可能還沒列完就到期，留多的那份
        match list() {
            Err(error) if items.is_empty() => Err(error),
            Ok((again, _)) if again.len() >= items.len() => Ok(again),
            _ => Ok(items),
        }
    }

    /// 選單列、Dock、右上角的小圖示
    pub fn bars(&self, front: Option<i32>, dock: &[i32], status: &[i32]) -> Vec<Item> {
        let deadline = Instant::now() + BARS_BUDGET;
        let menus = front.into_iter().map(|pid| (pid, "AXMenuBar"));
        let extras = status.iter().take(MAX_STATUS_APPS).map(|&pid| (pid, "AXExtrasMenuBar"));
        let docked: Vec<Node> = dock.iter().flat_map(|&pid| Node::app(pid).list("AXChildren")).collect();
        let bar = |(pid, name)| Node::app(pid).attr(name)?.downcast::<AXUIElement>().ok().map(Node);
        let roots = menus.chain(extras).take_while(|_| Instant::now() < deadline).filter_map(bar).chain(docked).collect();
        self.walk(roots, EVERYWHERE, "", deadline.max(Instant::now() + BARS_BUDGET / 2)).0
    }

    /// 讓它成為那支程式自己的主視窗，按鍵才會送對地方；不會跳到使用者面前
    pub fn make_main(&self, window: &Window) -> Result<(), String> {
        let node = self.frame(window)?;
        if !node.attr("AXMain").is_some_and(|value| truth(&value)) {
            node.set("AXMain", CFBoolean::new(true));
        }
        Ok(())
    }
}
