#![cfg(windows)]

use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    CMF_EXPLORE, CMF_EXTENDEDVERBS, CMF_ITEMMENU, CMF_NORMAL, CMF_SYNCCASCADEMENU,
    CMINVOKECOMMANDINFOEX, GCS_VERBW, IContextMenu, IContextMenu2, IContextMenu3, ILFindLastID,
    ILFree, IShellFolder, SHBindToObject, SHBindToParent, SHParseDisplayName,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreatePopupMenu, DestroyMenu, GetDesktopWindow, GetMenuItemCount, GetMenuItemInfoW,
    GetMenuStringW, HMENU, IsWindow, MENUITEMINFOW, MF_BYPOSITION, MFS_CHECKED, MFS_DISABLED,
    MFT_SEPARATOR, MIIM_BITMAP, MIIM_FTYPE, MIIM_ID, MIIM_STATE, MIIM_STRING, MIIM_SUBMENU,
    SW_SHOWNORMAL, WM_INITMENUPOPUP,
};
use windows::core::{HSTRING, Interface, PCSTR, PCWSTR, PSTR, PWSTR};

use crate::pixels::{self, Bgra};

const ID_FIRST: u32 = 1;
const ID_LAST: u32 = 0x6FFF;
const MAX_DEPTH: usize = 4;
const CMIC_MASK_UNICODE: u32 = 0x00004000;

pub struct MenuNode {
    pub id: u32,
    pub label: String,
    pub verb: Option<String>,
    pub separator: bool,
    pub disabled: bool,
    pub checked: bool,
    pub icon: Option<Bgra>,
    pub children: Option<Vec<MenuNode>>,
}

impl MenuNode {
    pub fn to_json(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        if self.separator {
            map.insert("sep".into(), serde_json::json!(true));
        } else {
            map.insert("cmd".into(), serde_json::json!(self.id));
            map.insert("label".into(), serde_json::json!(self.label));
            if let Some(ref v) = self.verb {
                map.insert("verb".into(), serde_json::json!(v));
            }
            if self.disabled {
                map.insert("disabled".into(), serde_json::json!(true));
            }
            if self.checked {
                map.insert("checked".into(), serde_json::json!(true));
            }
            if let Some(ref img) = self.icon {
                map.insert("icon".into(), img.to_json());
            }
            if let Some(ref kids) = self.children {
                map.insert(
                    "children".into(),
                    serde_json::Value::Array(kids.iter().map(MenuNode::to_json).collect()),
                );
            }
        }
        serde_json::Value::Object(map)
    }
}

pub struct ShellMenu {
    hmenu: HMENU,
    cm: IContextMenu,
    cm2: Option<IContextMenu2>,
    cm3: Option<IContextMenu3>,
    pidls: Vec<*mut ITEMIDLIST>,
    pub items: Vec<MenuNode>,
}

impl Drop for ShellMenu {
    fn drop(&mut self) {
        if !self.hmenu.0.is_null() {
            unsafe {
                let _ = DestroyMenu(self.hmenu);
            }
            self.hmenu = HMENU::default();
        }
        for pidl in self.pidls.drain(..) {
            unsafe { ILFree(Some(pidl.cast_const())) };
        }
    }
}

impl ShellMenu {
    pub fn for_paths(paths: &[String], extended: bool) -> Option<Self> {
        if paths.is_empty() {
            return None;
        }
        let first = parse_pidl(&paths[0])?;
        let mut pidls = vec![first];
        let mut last_ignored: *mut ITEMIDLIST = std::ptr::null_mut();
        let folder: IShellFolder = match unsafe { SHBindToParent(first.cast_const(), Some(&mut last_ignored)) } {
            Ok(f) => f,
            Err(_) => {
                free_pidls(&mut pidls);
                return None;
            }
        };
        let mut children: Vec<*const ITEMIDLIST> = vec![unsafe { ILFindLastID(first.cast_const()) }];
        for p in paths.iter().skip(1).take(63) {
            if let Some(full) = parse_pidl(p) {
                pidls.push(full);
                children.push(unsafe { ILFindLastID(full.cast_const()) });
            }
        }
        let cm_res: windows::core::Result<IContextMenu> =
            unsafe { folder.GetUIObjectOf(HWND::default(), &children, None) };
        let Ok(cm) = cm_res else {
            free_pidls(&mut pidls);
            return None;
        };
        let mut menu = Self::attach(cm, pidls);
        menu.populate(extended, true);
        Some(menu)
    }

    pub fn for_background(dir: &str, extended: bool) -> Option<Self> {
        if dir.is_empty() {
            return None;
        }
        let pidl = parse_pidl(dir)?;
        let mut pidls = vec![pidl];
        let folder: IShellFolder = match unsafe { SHBindToObject(None, pidl.cast_const(), None) } {
            Ok(f) => f,
            Err(_) => {
                free_pidls(&mut pidls);
                return None;
            }
        };
        let cm_res: windows::core::Result<IContextMenu> =
            unsafe { folder.CreateViewObject(HWND::default()) };
        let Ok(cm) = cm_res else {
            free_pidls(&mut pidls);
            return None;
        };
        let mut menu = Self::attach(cm, pidls);
        menu.populate(extended, false);
        Some(menu)
    }

    fn attach(cm: IContextMenu, pidls: Vec<*mut ITEMIDLIST>) -> Self {
        let cm2 = cm.cast::<IContextMenu2>().ok();
        let cm3 = cm.cast::<IContextMenu3>().ok();
        Self { hmenu: HMENU::default(), cm, cm2, cm3, pidls, items: Vec::new() }
    }

    fn populate(&mut self, extended: bool, item_menu: bool) {
        let Ok(hmenu) = (unsafe { CreatePopupMenu() }) else {
            return;
        };
        self.hmenu = hmenu;
        let mut flags = CMF_NORMAL | CMF_EXPLORE | CMF_SYNCCASCADEMENU;
        if item_menu {
            flags |= CMF_ITEMMENU;
        }
        if extended {
            flags |= CMF_EXTENDEDVERBS;
        }
        let hr = unsafe { self.cm.QueryContextMenu(hmenu, 0, ID_FIRST, ID_LAST, flags) };
        if hr.is_err() {
            return;
        }
        self.items = self.read_menu(hmenu, 0);
    }

    fn read_menu(&self, hmenu: HMENU, depth: usize) -> Vec<MenuNode> {
        let count = unsafe { GetMenuItemCount(Some(hmenu)) };
        if count <= 0 {
            return Vec::new();
        }
        let mut list = Vec::with_capacity(count as usize);
        for i in 0..(count as u32) {
            if let Some(node) = self.read_one(hmenu, i, depth) {
                list.push(node);
            }
        }
        list
    }

    fn read_one(&self, hmenu: HMENU, index: u32, depth: usize) -> Option<MenuNode> {
        let mut text = [0u16; 512];
        let mut info = MENUITEMINFOW {
            cbSize: std::mem::size_of::<MENUITEMINFOW>() as u32,
            fMask: MIIM_STRING | MIIM_ID | MIIM_SUBMENU | MIIM_FTYPE | MIIM_STATE | MIIM_BITMAP,
            dwTypeData: PWSTR(text.as_mut_ptr()),
            cch: (text.len() - 1) as u32,
            ..Default::default()
        };
        unsafe { GetMenuItemInfoW(hmenu, index, true, &mut info).ok()? };
        if (info.fType & MFT_SEPARATOR) != windows::Win32::UI::WindowsAndMessaging::MENU_ITEM_TYPE(0) {
            return Some(MenuNode {
                id: 0,
                label: String::new(),
                verb: None,
                separator: true,
                disabled: false,
                checked: false,
                icon: None,
                children: None,
            });
        }
        let len = (info.cch as usize).min(text.len());
        let mut label = String::from_utf16_lossy(&text[..len]).replace('&', "");
        if label.trim().is_empty() {
            label = menu_string(hmenu, index);
        }
        let id = if info.wID >= ID_FIRST { info.wID - ID_FIRST } else { 0 };
        let disabled = (info.fState & MFS_DISABLED) != windows::Win32::UI::WindowsAndMessaging::MENU_ITEM_STATE(0);
        let checked = (info.fState & MFS_CHECKED) != windows::Win32::UI::WindowsAndMessaging::MENU_ITEM_STATE(0);
        let icon = if pixels::is_real_bitmap(info.hbmpItem) {
            pixels::from_bitmap(info.hbmpItem)
        } else {
            None
        };
        let children = if !info.hSubMenu.0.is_null() && depth < MAX_DEPTH {
            self.init_popup(info.hSubMenu, index);
            Some(self.read_menu(info.hSubMenu, depth + 1))
        } else {
            None
        };
        let verb = if children.is_none() && info.wID >= ID_FIRST {
            self.verb_of(id)
        } else {
            None
        };
        let trimmed = label.trim().to_string();
        if trimmed.is_empty() && children.is_none() {
            return None;
        }
        Some(MenuNode {
            id,
            label: trimmed,
            verb,
            separator: false,
            disabled,
            checked,
            icon,
            children,
        })
    }

    fn init_popup(&self, submenu: HMENU, index: u32) {
        let wparam = WPARAM(submenu.0 as usize);
        let lparam = LPARAM((index & 0xFFFF) as isize);
        let before = unsafe { GetMenuItemCount(Some(submenu)) };
        if let Some(ref cm3) = self.cm3 {
            let mut result = windows::Win32::Foundation::LRESULT(0);
            let _ = unsafe { cm3.HandleMenuMsg2(WM_INITMENUPOPUP, wparam, lparam, Some(&mut result)) };
        }
        // 「傳送到」只實作 IContextMenu2：v3 沒長出項目就退回 v2（見 AGENTS.md）
        let after = unsafe { GetMenuItemCount(Some(submenu)) };
        if after == before {
            if let Some(ref cm2) = self.cm2 {
                let _ = unsafe { cm2.HandleMenuMsg(WM_INITMENUPOPUP, wparam, lparam) };
            }
        }
    }

    fn verb_of(&self, id: u32) -> Option<String> {
        let mut buf = [0u16; 260];
        let hr = unsafe {
            self.cm.GetCommandString(
                id as usize,
                GCS_VERBW,
                None,
                PSTR(buf.as_mut_ptr().cast()),
                buf.len() as u32,
            )
        };
        if hr.is_err() {
            return None;
        }
        let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..nul]))
    }

    pub fn invoke(&self, id: u32, hwnd_raw: isize, directory: &str) -> bool {
        let candidate = HWND(hwnd_raw as *mut _);
        let owner = if hwnd_raw != 0 && unsafe { IsWindow(Some(candidate)).as_bool() } {
            candidate
        } else {
            unsafe { GetDesktopWindow() }
        };
        let wide_dir = if directory.is_empty() { None } else { Some(HSTRING::from(directory)) };
        let ansi_dir = if directory.is_empty() {
            None
        } else {
            std::ffi::CString::new(directory).ok()
        };
        let info = CMINVOKECOMMANDINFOEX {
            cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
            fMask: CMIC_MASK_UNICODE,
            hwnd: owner,
            lpVerb: PCSTR(id as usize as *const u8),
            lpVerbW: PCWSTR(id as usize as *const u16),
            lpDirectory: ansi_dir.as_ref().map_or(PCSTR::null(), |s| PCSTR(s.as_ptr().cast())),
            lpDirectoryW: wide_dir.as_ref().map_or(PCWSTR::null(), |s| PCWSTR(s.as_ptr())),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        unsafe { self.cm.InvokeCommand((&info as *const CMINVOKECOMMANDINFOEX).cast()).is_ok() }
    }
}

fn parse_pidl(path: &str) -> Option<*mut ITEMIDLIST> {
    let wide = HSTRING::from(path);
    let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
    let mut ignored = 0u32;
    let hr = unsafe { SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, Some(&mut ignored)) };
    if hr.is_ok() && !pidl.is_null() { Some(pidl) } else { None }
}

fn free_pidls(pidls: &mut Vec<*mut ITEMIDLIST>) {
    for p in pidls.drain(..) {
        unsafe { ILFree(Some(p.cast_const())) };
    }
}

fn menu_string(hmenu: HMENU, index: u32) -> String {
    let mut buf = [0u16; 512];
    let n = unsafe { GetMenuStringW(hmenu, index, Some(&mut buf), MF_BYPOSITION) };
    if n <= 0 {
        return String::new();
    }
    let len = (n as usize).min(buf.len());
    String::from_utf16_lossy(&buf[..len]).replace('&', "").trim().to_string()
}
