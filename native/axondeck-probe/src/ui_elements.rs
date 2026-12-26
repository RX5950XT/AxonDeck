//! 畫面上按得到的東西（系統的無障礙資料），給 Axon 圈出「按這裡」：模型看圖猜位置只中六七成，挑編號才準。
//! - `ui-elements <hwnd>`：一個視窗
//! - `ui-elements screen <左> <上> <右> <下>`：整個螢幕＝那裡最前面的視窗加工作列
//!
//! 第一行是 `frame`（擷取範圍），之後一行一個：種類 \t 左 \t 上 \t 右 \t 下 \t 名稱（實際像素）。
//! 只讀名稱，不讀輸入框裡的內容。

use std::thread::sleep;
use std::time::Duration;

use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::PtInRect;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
use windows::Win32::UI::WindowsAndMessaging::FindWindowExW;
use windows::core::{Interface, PCWSTR, Result, w};

use crate::apps;

/// 使用者按得到的種類；純文字、圖片、容器不列
const KINDS: [(UIA_CONTROLTYPE_ID, &str); 14] = [
    (UIA_ButtonControlTypeId, "button"),
    (UIA_CheckBoxControlTypeId, "checkbox"),
    (UIA_ComboBoxControlTypeId, "combo"),
    (UIA_EditControlTypeId, "edit"),
    (UIA_HyperlinkControlTypeId, "link"),
    (UIA_ListItemControlTypeId, "listitem"),
    (UIA_MenuItemControlTypeId, "menuitem"),
    (UIA_RadioButtonControlTypeId, "radio"),
    (UIA_SliderControlTypeId, "slider"),
    (UIA_SplitButtonControlTypeId, "splitbutton"),
    (UIA_TabItemControlTypeId, "tab"),
    (UIA_TreeItemControlTypeId, "treeitem"),
    (UIA_DataItemControlTypeId, "dataitem"),
    (UIA_SpinnerControlTypeId, "spinner"),
];
/// Chromium 系（瀏覽器、Electron）被問到才開始準備網頁裡的清單，等一下再問一次才完整
const CHROMIUM_WAIT: Duration = Duration::from_millis(300);
const MIN_SIDE: i32 = 4;

/// 轉圈圈的大小（實際像素）：小小一顆、差不多方；影片進度條是長的，不算
const SPINNER_SIDE: i32 = 160;

pub(crate) struct Item {
    pub kind: &'static str,
    pub rect: RECT,
    pub name: String,
}

/// 一個視窗裡看到的東西
pub(crate) struct Scan {
    pub items: Vec<Item>,
    pub chromium: bool,
    /// 網頁（或文件）那一塊
    pub page: Option<RECT>,
    pub spinning: bool,
}

pub(crate) fn connect() -> Result<IUIAutomation> {
    unsafe {
        let auto: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        // 對方的程式卡住時不要跟著卡
        let limits: IUIAutomation2 = auto.cast()?;
        limits.SetConnectionTimeout(1500)?;
        limits.SetTransactionTimeout(2500)?;
        Ok(auto)
    }
}

fn is_spinner(rect: &RECT) -> bool {
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    width.min(height) >= MIN_SIDE && width.max(height) <= SPINNER_SIDE && width.max(height) <= width.min(height) * 2
}

pub(crate) fn scan(auto: &IUIAutomation, hwnd: HWND) -> Result<Scan> {
    let chromium = apps::class_is(hwnd, "Chrome_WidgetWin_1");
    let size = |rect: &RECT| i64::from(rect.right - rect.left) * i64::from(rect.bottom - rect.top);
    unsafe {
        let cache = auto.CreateCacheRequest()?;
        for property in [UIA_NamePropertyId, UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId] {
            cache.AddProperty(property)?;
        }
        cache.SetAutomationElementMode(AutomationElementMode_None)?;
        let shown = auto.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false))?;
        let wanted = auto.CreateAndCondition(&auto.ControlViewCondition()?, &shown)?;
        let found = auto.ElementFromHandle(hwnd)?.FindAllBuildCache(TreeScope_Descendants, &wanted, &cache)?;
        let mut out = Scan { items: Vec::new(), chromium, page: None, spinning: false };
        for i in 0..found.Length()? {
            let element = found.GetElement(i)?;
            let kind = element.CachedControlType()?;
            let rect = element.CachedBoundingRectangle()?;
            if kind == UIA_ProgressBarControlTypeId {
                out.spinning |= is_spinner(&rect);
                continue;
            }
            let name = || {
                let raw = element.CachedName().map(|name| name.to_string()).unwrap_or_default();
                raw.split_whitespace().collect::<Vec<_>>().join(" ")
            };
            if kind == UIA_DocumentControlTypeId {
                if out.page.is_none_or(|page| size(&rect) > size(&page)) {
                    out.page = Some(rect);
                }
                // 記事本、Word 的編輯區要能點；瀏覽器的是整頁，點了沒意義
                if !chromium {
                    out.items.push(Item { kind: "document", rect, name: name() });
                }
                continue;
            }
            let Some((_, kind)) = KINDS.iter().find(|(id, _)| *id == kind) else { continue };
            if rect.right - rect.left < MIN_SIDE || rect.bottom - rect.top < MIN_SIDE {
                continue;
            }
            out.items.push(Item { kind, rect, name: name() });
        }
        Ok(out)
    }
}

/// 按得到的東西；整份文件不算
fn elements(auto: &IUIAutomation, hwnd: HWND) -> Result<Vec<Item>> {
    Ok(scan(auto, hwnd)?.items.into_iter().filter(|item| item.kind != "document").collect())
}

fn elements_when_ready(auto: &IUIAutomation, hwnd: HWND) -> Result<Vec<Item>> {
    let items = elements(auto, hwnd)?;
    if !items.is_empty() && !apps::class_is(hwnd, "Chrome_WidgetWin_1") {
        return Ok(items);
    }
    sleep(CHROMIUM_WAIT);
    elements(auto, hwnd)
}

/// 看得到的外框（不含陰影），跟擷取到的圖同一塊
fn frame_of(hwnd: HWND) -> RECT {
    let mut frame = RECT::default();
    unsafe {
        let _ = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, (&raw mut frame).cast(), size_of::<RECT>() as u32);
    }
    frame
}

fn middle_in(area: &RECT, rect: &RECT) -> bool {
    let middle = POINT { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
    unsafe { PtInRect(area, middle) }.as_bool()
}

fn taskbars() -> Vec<HWND> {
    let mut list = Vec::new();
    for class in [w!("Shell_TrayWnd"), w!("Shell_SecondaryTrayWnd")] {
        let mut last = None;
        while let Ok(hwnd) = unsafe { FindWindowExW(None, last, class, PCWSTR::null()) } {
            list.push(hwnd);
            last = Some(hwnd);
        }
    }
    list
}

pub(crate) fn windows_on(area: &RECT) -> Vec<HWND> {
    let on_it = |hwnd: &HWND| middle_in(area, &frame_of(*hwnd));
    let front = apps::windows_by_recent().into_iter().map(|hwnd| HWND(hwnd as *mut _)).find(on_it);
    front.into_iter().chain(taskbars().into_iter().filter(on_it)).collect()
}

/// 回傳擷取範圍與要列的視窗
fn target(args: &[String]) -> Option<(RECT, Vec<HWND>)> {
    if args.first()? != "screen" {
        let hwnd = HWND(args[0].parse::<isize>().ok()? as *mut _);
        return Some((frame_of(hwnd), vec![hwnd]));
    }
    let sides: Vec<i32> = args[1..].iter().filter_map(|value| value.parse().ok()).collect();
    let &[left, top, right, bottom] = sides.as_slice() else { return None };
    let area = RECT { left, top, right, bottom };
    Some((area, windows_on(&area)))
}

pub fn run(args: &[String]) -> i32 {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let Some((frame, windows)) = target(args) else { return 2 };
    let auto = match connect() {
        Ok(auto) => auto,
        Err(error) => {
            eprintln!("{error}");
            return 1;
        }
    };
    println!("frame\t{}\t{}\t{}\t{}\t", frame.left, frame.top, frame.right, frame.bottom);
    for hwnd in windows {
        // 一個視窗問不到（沒反應、用系統管理員開的）不影響其他的
        let items = elements_when_ready(&auto, hwnd).unwrap_or_else(|error| {
            eprintln!("{error}");
            Vec::new()
        });
        for Item { kind, rect, name } in items.iter().filter(|item| middle_in(&frame, &item.rect)) {
            println!("{kind}\t{}\t{}\t{}\t{}\t{name}", rect.left, rect.top, rect.right, rect.bottom);
        }
    }
    0
}
