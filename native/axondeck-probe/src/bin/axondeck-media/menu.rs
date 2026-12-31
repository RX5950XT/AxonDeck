//! 自繪選單浮窗；BUTTON 只提供鍵盤／讀屏名稱，外觀全部由 GDI 繪製。
use crate::ui::*;
use crate::actions::SPEED_SLIDER;
use std::cell::RefCell;
use windows::core::w;
use windows::Win32::{Foundation::*, Graphics::{Dwm::*, Gdi::*}, System::LibraryLoader::GetModuleHandleW,
    UI::{Controls::*, Input::KeyboardAndMouse::*, Shell::{SetWindowSubclass, DefSubclassProc}, WindowsAndMessaging::*}};

#[derive(Clone)]
pub struct Entry { pub id: u16, pub icon: Option<char>, pub label: String, pub checked: bool, pub children: Vec<Entry> }
const HOVER: u32 = WM_APP+2;
const BACK: u32 = 900;
const ROW: i32 = 36;
const EDGE: i32 = 6;
const GAP: i32 = 11;
/// 速度面板的常用倍速，控制項編號從 SPEED_CHIP 起
const CHIPS: [i32; 5] = [50,100,125,150,200];
const SPEED_CHIP: u16 = 910;
impl Entry {
    pub fn action(id: usize, label: &str, checked: bool) -> Self { Self { id: id as u16, icon: None, label: label.into(), checked, children: vec![] } }
    pub fn item(id: usize, icon: char, label: &str) -> Self { Self { icon: Some(icon), ..Self::action(id,label,false) } }
    pub fn on(mut self, checked: bool) -> Self { self.checked = checked; self }
    pub fn branch(icon: char, label: &str, children: Vec<Entry>) -> Self { Self { icon: Some(icon), children, ..Self::action(0,label,false) } }
    pub fn separator() -> Self { Self::action(0, "", false) }
}
struct Popup {
    owner: HWND, hwnd: HWND, paint: Paint, pages: Vec<(String, Vec<Entry>, usize)>,
    buttons: Vec<(usize, HWND)>, selected: usize, top: usize, visible: usize, max_height: i32, quiet: bool,
    speed: Option<i32>, speed_slider: HWND, pending_speed: Option<i32>,
}
impl Popup {
    fn rows(&self) -> &Vec<Entry> { &self.pages.last().unwrap().1 }
    fn close(&self) { unsafe { let _ = PostMessageW(Some(self.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)); } }
    fn rebuild(&mut self) -> windows::core::Result<()> {
        unsafe { for (_, button) in self.buttons.drain(..) { let _ = DestroyWindow(button); } }
        let p = |n| self.paint.px(n); let width = p(if self.speed.is_some() { 300 } else { 272 }); let row = p(ROW);
        if let Some(value)=self.speed {
            // 滾輪也會 rebuild：不先拆掉舊的 slider 就會疊一顆新的、舊的控制代碼漏掉
            if !self.speed_slider.is_invalid() { unsafe { let _ = DestroyWindow(self.speed_slider); } }
            self.speed_slider=slider(self.hwnd,"播放速度",SPEED_SLIDER,375)?;
            unsafe {
                SetPropW(self.speed_slider,w!("AxonDeckSliderPanel"),Some(HANDLE(1 as _)))?;
                SendMessageW(self.speed_slider,TBM_SETLINESIZE,None,Some(LPARAM(5)));
                SendMessageW(self.speed_slider,TBM_SETPAGESIZE,None,Some(LPARAM(25)));
            }
            move_control(self.speed_slider,rect(p(12),p(50),width-p(24),p(30)),true); position(self.speed_slider,value);
            let size = (width-p(32)-p(6)*4)/5;
            for (i,speed) in CHIPS.iter().enumerate() {
                let chip=button(self.hwnd,&format!("{}×",*speed as f64/100.),SPEED_CHIP+i as u16)?;
                move_control(chip,rect(p(16)+(size+p(6))*i as i32,p(90),size,p(34)),true); self.buttons.push((usize::MAX,chip));
            }
            unsafe { let _=SetWindowPos(self.hwnd,None,0,0,width,p(140),SWP_NOMOVE|SWP_NOZORDER|SWP_NOACTIVATE); }
            return Ok(());
        }
        let sub = self.pages.len() > 1;
        self.visible = ((self.max_height-p(EDGE*2+if sub { ROW } else { 0 }))/row).max(1) as usize;
        let end = (self.top+self.visible).min(self.rows().len());
        let mut y = p(EDGE);
        if sub {
            let title = self.pages.last().unwrap().0.split('\t').next().unwrap_or("").to_owned();
            let back = button(self.hwnd,&format!("返回，{title}"),BACK as u16)?;
            move_control(back, rect(p(EDGE),y,width-p(EDGE*2),row),true); y += row+p(GAP);
            self.buttons.push((usize::MAX,back));
        }
        for i in self.top..end {
            let entry = &self.rows()[i];
            if entry.label.is_empty() { y += p(GAP); continue; }
            let label = format!("{}{}", entry.label.replace('\t', "　"), if entry.checked { "，已選取" } else if !entry.children.is_empty() { "，子選單" } else { "" });
            let control = button(self.hwnd,&label,1000+i as u16)?;
            unsafe { let _ = SetWindowSubclass(control,Some(row_proc),2,0); }
            move_control(control,rect(p(EDGE),y,width-p(EDGE*2),row),true);
            self.buttons.push((i,control)); y += row;
        }
        unsafe {
            let _ = SetWindowPos(self.hwnd,None,0,0,width,y+p(EDGE),SWP_NOMOVE|SWP_NOZORDER|SWP_NOACTIVATE);
            if !self.quiet {
                let mut info = MONITORINFO { cbSize:size_of::<MONITORINFO>() as u32,..Default::default() };
                let _ = GetMonitorInfoW(MonitorFromWindow(self.hwnd,MONITOR_DEFAULTTONEAREST),&mut info);
                let mut area = RECT::default(); let _ = GetWindowRect(self.hwnd,&mut area);
                let x = area.left.clamp(info.rcWork.left+8,(info.rcWork.right-width-8).max(info.rcWork.left+8));
                let top = area.top.clamp(info.rcWork.top+8,(info.rcWork.bottom-y-p(EDGE)-8).max(info.rcWork.top+8));
                let _ = SetWindowPos(self.hwnd,None,x,top,0,0,SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE);
            }
            let _ = InvalidateRect(Some(self.hwnd),None,false);
        }
        self.highlight(); Ok(())
    }
    fn highlight(&self) {
        if self.speed.is_some() { if !self.quiet { unsafe { let _=SetFocus(Some(self.speed_slider)); } } return; }
        for &(i, hwnd) in &self.buttons {
            unsafe { let _ = InvalidateRect(Some(hwnd),None,false); }
            if i == self.selected && !self.quiet { unsafe { let _ = SetFocus(Some(hwnd)); } }
        }
    }
    fn select(&mut self, index: usize) {
        if self.rows().get(index).is_none_or(|r| r.label.is_empty()) { return; }
        self.selected = index;
        if index < self.top || index >= self.top+self.visible {
            self.top = if index < self.top { index } else { index+1-self.visible };
            if self.rebuild().is_err() { self.close(); }
        } else { self.highlight(); }
    }
    fn activate(&mut self, index: usize) {
        let Some(entry) = self.rows().get(index).cloned() else { return; };
        if entry.label.is_empty() { return; }
        if !entry.children.is_empty() {
            self.pages.last_mut().unwrap().2 = self.selected;
            self.pages.push((entry.label,entry.children,0)); self.selected = 0; self.top = 0;
            if self.rebuild().is_err() { self.close(); }
        } else if entry.id != 0 {
            unsafe { let _ = PostMessageW(Some(self.owner),WM_COMMAND,WPARAM(entry.id as usize),LPARAM(0)); }
            self.close();
        }
    }
    fn back(&mut self) {
        if self.pages.len() == 1 { self.close(); return; }
        self.pages.pop(); self.selected = self.pages.last().unwrap().2;
        self.top = self.selected.saturating_sub(self.visible.saturating_sub(1));
        if self.rebuild().is_err() { self.close(); }
    }
    fn key(&mut self, key: usize, shift: bool) {
        if self.speed.is_some() {
            match key { 0x1b => self.close(), 0x08 => self.set_speed(75,true), _=>{} }
            return;
        }
        let indexes: Vec<_> = self.rows().iter().enumerate().filter(|(_,r)| !r.label.is_empty()).map(|(i,_)| i).collect();
        if indexes.is_empty() { if key == 0x1b { self.back(); } return; }
        let at = indexes.iter().position(|&i| i == self.selected).unwrap_or(0);
        match key {
            0x1b | 0x25 => self.back(),
            0x0d | 0x20 | 0x27 => self.activate(self.selected),
            0x24 => self.select(indexes[0]), 0x23 => self.select(*indexes.last().unwrap()),
            0x26 | 0x28 | 0x09 => {
                let previous = key == 0x26 || (key == 0x09 && shift);
                self.select(indexes[(at+if previous { indexes.len()-1 } else { 1 })%indexes.len()]);
            }, _ => {}
        }
    }
    fn row(&self, item: &DRAWITEMSTRUCT) {
        let p = |n| self.paint.px(n); let r = item.rcItem; let dc = item.hDC;
        let focused = item.itemState.0 & (ODS_SELECTED.0|ODS_FOCUS.0) != 0;
        self.paint.fill(dc,r,self.paint.surface());
        if let Some(value) = self.speed {
            let speed = CHIPS[(item.CtlID as usize).saturating_sub(SPEED_CHIP as usize).min(CHIPS.len()-1)]; let on = value+25 == speed;
            self.paint.round(dc,r,if on { rgb(palette().primary) } else if focused { self.paint.selection() } else { palette().hover() },9);
            self.paint.center(dc,&format!("{}×",speed as f64/100.),r,self.paint.normal,if on { rgb(palette().on_primary) } else { self.paint.text_color() });
            return;
        }
        let back = item.CtlID == BACK; let index = (item.CtlID as usize).saturating_sub(1000);
        if focused || (!back && self.selected == index) { self.paint.round(dc,r,self.paint.selection(),7); }
        let icon = rect(p(6),0,p(28),r.bottom);
        if back {
            self.paint.center(dc,"\u{e76b}",icon,self.paint.glyphs,self.paint.muted());
            self.paint.text(dc,self.pages.last().unwrap().0.split('\t').next().unwrap_or(""),rect(p(42),0,r.right-p(52),r.bottom),self.paint.normal,self.paint.muted());
            return;
        }
        let Some(entry) = self.rows().get(index) else { return; };
        let (label, hint) = entry.label.split_once('\t').unwrap_or((&entry.label,""));
        // 勾起來的換成打勾；沒有圖示的「選其中一個」也用同一格
        if entry.checked { self.paint.center(dc,"\u{e73e}",icon,self.paint.glyphs,self.paint.accent()); }
        else if let Some(glyph) = entry.icon { self.paint.center(dc,&glyph.to_string(),icon,self.paint.glyphs,self.paint.muted()); }
        let right = r.right-p(if entry.children.is_empty() { 12 } else { 30 });
        let reserved = if hint.is_empty() { 0 } else { self.paint.width(dc,hint,self.paint.small)+p(12) };
        self.paint.text(dc,label,rect(p(42),0,right-reserved-p(42),r.bottom),self.paint.normal,self.paint.text_color());
        self.paint.write(dc,hint,rect(right-reserved,0,reserved,r.bottom),self.paint.small,self.paint.muted(),DT_RIGHT);
        if !entry.children.is_empty() { self.paint.center(dc,"\u{e76c}",rect(r.right-p(28),0,p(20),r.bottom),self.paint.small_glyphs,self.paint.muted()); }
    }
    fn render(&self, dc: HDC) {
        let p = |n| self.paint.px(n); let mut r = RECT::default(); unsafe { let _ = GetClientRect(self.hwnd,&mut r); }
        self.paint.fill(dc,r,self.paint.surface());
        if let Some(value)=self.speed {
            self.paint.text(dc,"播放速度",rect(p(18),p(12),p(120),p(32)),self.paint.normal,self.paint.text_color());
            self.paint.write(dc,&format!("{:.2}×",(value+25) as f64/100.),rect(r.right-p(118),p(12),p(100),p(32)),self.paint.heading,self.paint.accent(),DT_RIGHT);
            return;
        }
        let line = |y: i32| self.paint.fill(dc,rect(p(16),y+p(GAP)/2,r.right-p(32),p(1)),self.paint.line());
        let mut y = p(EDGE);
        if self.pages.len() > 1 { y += p(ROW); line(y); y += p(GAP); }
        for entry in self.rows().iter().skip(self.top).take(self.visible) {
            if entry.label.is_empty() { line(y); y += p(GAP); } else { y += p(ROW); }
        }
    }
    fn print(&self, dc: HDC) {
        let saved = unsafe { SaveDC(dc) };
        unsafe { let _ = SelectClipRgn(dc,None); }
        self.render(dc);
        if self.speed.is_some() { unsafe {
            let saved=SaveDC(dc); let _=SetViewportOrgEx(dc,self.paint.px(12),self.paint.px(50),None);
            SendMessageW(self.speed_slider,WM_PRINTCLIENT,Some(WPARAM(dc.0 as usize)),Some(LPARAM(PRF_CLIENT as isize))); let _=RestoreDC(dc,saved);
        } }
        for &(_,button) in &self.buttons { unsafe {
            let mut area = RECT::default(); let _ = GetWindowRect(button,&mut area);
            let mut point = POINT { x:area.left,y:area.top }; let _ = ScreenToClient(self.hwnd,&mut point);
            let saved = SaveDC(dc); let _ = SetViewportOrgEx(dc,point.x,point.y,None);
            self.row(&DRAWITEMSTRUCT { CtlType:ODT_BUTTON,CtlID:GetDlgCtrlID(button) as u32,hwndItem:button,hDC:dc,
                rcItem:rect(0,0,area.right-area.left,area.bottom-area.top),..Default::default() });
            let _ = RestoreDC(dc,saved);
        } }
        unsafe { let _ = RestoreDC(dc,saved); }
    }
    fn set_speed(&mut self,value:i32,send:bool) {
        if self.speed.is_none() { return; }
        let value=value.clamp(0,375); let changed=self.speed!=Some(value); self.speed=Some(value);
        position(self.speed_slider,value);
        if changed { unsafe {
            let _=InvalidateRect(Some(self.hwnd),None,false);
            for (_,chip) in &self.buttons { let _=InvalidateRect(Some(*chip),None,false); }
            if send { self.pending_speed=Some(value); let _=PostMessageW(Some(self.owner),WM_APP+8,WPARAM((value+25) as usize),LPARAM(0)); }
        } }
    }
}
unsafe extern "system" fn row_proc(hwnd: HWND,msg: u32,w: WPARAM,l: LPARAM,_: usize,_: usize) -> LRESULT {
    if msg == WM_MOUSEMOVE { unsafe {
        if let Ok(parent) = GetParent(hwnd) { let _ = PostMessageW(Some(parent),WM_APP+2,WPARAM(GetDlgCtrlID(hwnd) as usize),LPARAM(0)); }
    } }
    if msg == WM_MOUSEWHEEL { unsafe { if let Ok(parent) = GetParent(hwnd) { return SendMessageW(parent,msg,Some(w),Some(l)); } } }
    unsafe { DefSubclassProc(hwnd,msg,w,l) }
}
unsafe extern "system" fn proc(hwnd: HWND,msg: u32,w: WPARAM,l: LPARAM) -> LRESULT {
    unsafe {
        if let Some(result)=slider_notification(msg,l) { return result; }
        if msg==WM_ERASEBKGND { return LRESULT(1); }
        if msg == WM_NCCREATE { SetWindowLongPtrW(hwnd,GWLP_USERDATA,(*(l.0 as *const CREATESTRUCTW)).lpCreateParams as isize); }
        let ptr = GetWindowLongPtrW(hwnd,GWLP_USERDATA) as *mut RefCell<Popup>;
        if ptr.is_null() { return DefWindowProcW(hwnd,msg,w,l); }
        if msg == WM_NCDESTROY { SetWindowLongPtrW(hwnd,GWLP_USERDATA,0); drop(Box::from_raw(ptr)); return DefWindowProcW(hwnd,msg,w,l); }
        if msg == WM_CLOSE { let _ = DestroyWindow(hwnd); return LRESULT(0); }
        let Ok(mut s) = (&*ptr).try_borrow_mut() else { return DefWindowProcW(hwnd,msg,w,l); };
        match msg {
            WM_PAINT => { let mut ps = PAINTSTRUCT::default(); let dc = BeginPaint(hwnd,&mut ps); s.render(dc); let _ = EndPaint(hwnd,&ps); },
            WM_PRINTCLIENT => s.print(HDC(w.0 as _)),
            WM_PRINT => s.print(HDC(w.0 as _)),
            WM_DRAWITEM => { s.row(&*(l.0 as *const DRAWITEMSTRUCT)); return LRESULT(1); },
            WM_COMMAND => if s.speed.is_some() { if let Some(speed)=CHIPS.get((w.0 & 0xffff).wrapping_sub(SPEED_CHIP as usize)) { s.set_speed(speed-25,true); } } else if w.0 & 0xffff == BACK as usize { s.back(); } else { s.activate((w.0 & 0xffff).saturating_sub(1000)); },
            WM_HSCROLL if s.speed.is_some() && HWND(l.0 as _)==s.speed_slider => { let value=slider_pos(s.speed_slider); s.set_speed(value,true); },
            msg if msg==WM_APP+9 && s.speed.is_some() => {
                let value=w.0 as i32-25;
                // 快速拖曳時忽略較早送出的解碼器回報，避免圓點倒跳。
                if s.pending_speed.is_none_or(|pending| pending==value) {
                    s.pending_speed=None;
                    if GetCapture()!=s.speed_slider { s.set_speed(value,false); }
                }
            },
            WM_KEYDOWN => s.key(w.0,GetKeyState(VK_SHIFT.0 as i32)<0),
            HOVER => { let i = w.0.saturating_sub(1000); if w.0 >= 1000 && i != s.selected { s.select(i); } },
            WM_MOUSEWHEEL => {
                let down = ((w.0>>16) as u16 as i16) < 0;
                s.top = if down { (s.top+3).min(s.rows().len().saturating_sub(s.visible)) } else { s.top.saturating_sub(3) };
                let end = (s.top+s.visible).min(s.rows().len());
                if s.selected < s.top || s.selected >= end {
                    s.selected = (s.top..end).filter(|&i| !s.rows()[i].label.is_empty())
                        .min_by_key(|i| i.abs_diff(s.selected)).unwrap_or(s.selected);
                }
                if s.rebuild().is_err() { s.close(); }
            },
            WM_ACTIVATE if w.0 & 0xffff == WA_INACTIVE as usize && !s.quiet => s.close(),
            _ => { drop(s); return DefWindowProcW(hwnd,msg,w,l); }
        }
        LRESULT(0)
    }
}
pub fn open(owner: HWND, anchor: RECT, entries: Vec<Entry>, scale: f32, quiet: bool) -> windows::core::Result<HWND> {
    create(owner,anchor,entries,scale,quiet,None)
}
pub fn open_speed(owner: HWND,anchor:RECT,scale:f32,quiet:bool,speed:f64) -> windows::core::Result<HWND> {
    create(owner,anchor,vec![],scale,quiet,Some((speed*100.).round().clamp(25.,400.) as i32-25))
}
fn create(owner: HWND, anchor: RECT, entries: Vec<Entry>, scale: f32, quiet: bool,speed:Option<i32>) -> windows::core::Result<HWND> {
    unsafe {
        let instance = GetModuleHandleW(None)?;
        RegisterClassW(&WNDCLASSW { hInstance: instance.into(),lpszClassName:w!("AxonDeckMediaMenu"),lpfnWndProc:Some(proc),style:CS_DROPSHADOW,hCursor:LoadCursorW(None,IDC_ARROW)?,..Default::default() });
        let mut info = MONITORINFO { cbSize:size_of::<MONITORINFO>() as u32,..Default::default() };
        let _ = GetMonitorInfoW(MonitorFromWindow(owner,MONITOR_DEFAULTTONEAREST),&mut info);
        let state = Box::new(RefCell::new(Popup { owner,hwnd:HWND::default(),paint:Paint::new(scale),pages:vec![(String::new(),entries,0)],buttons:vec![],selected:0,top:0,visible:0,max_height:(info.rcWork.bottom-info.rcWork.top-24).min((760.*scale) as i32),quiet,speed,speed_slider:HWND::default(),pending_speed:None }));
        let raw = Box::into_raw(state);
        // 每一列都是獨立視窗；COMPOSITED 讓系統整窗畫完才顯示，不會先露出黑塊
        let result = CreateWindowExW(WS_EX_TOOLWINDOW|WS_EX_COMPOSITED,w!("AxonDeckMediaMenu"),w!("更多操作"),WS_POPUP|WS_CLIPCHILDREN,anchor.left,anchor.top,1,1,Some(owner),None,Some(instance.into()),Some(raw.cast()));
        // WM_NCDESTROY owns the allocation after WM_NCCREATE, including failed creation.
        let hwnd = result?;
        let mut s = (&*raw).borrow_mut(); s.hwnd = hwnd;
        if let Err(error) = s.rebuild() { drop(s); let _ = DestroyWindow(hwnd); return Err(error); }
        let mut r = RECT::default(); let _ = GetWindowRect(hwnd,&mut r);
        let width = r.right-r.left; let height = r.bottom-r.top;
        let context = anchor.left == anchor.right;
        let left = if context { anchor.left } else { anchor.right-width };
        let top = if context { anchor.top } else { anchor.top-height };
        let x = if quiet { left } else { left.clamp(info.rcWork.left+8,(info.rcWork.right-width-8).max(info.rcWork.left+8)) };
        let y = if quiet { top } else { top.clamp(info.rcWork.top+8,(info.rcWork.bottom-height-8).max(info.rcWork.top+8)) };
        let _ = SetWindowPos(hwnd,None,x,y,0,0,SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE);
        let edge = palette().line(); let _ = DwmSetWindowAttribute(hwnd,DWMWA_BORDER_COLOR,&edge as *const _ as _,4);
        let corner: i32 = 2; let _ = DwmSetWindowAttribute(hwnd,DWMWA_WINDOW_CORNER_PREFERENCE,&corner as *const _ as _,4);
        drop(s);
        let _ = ShowWindow(hwnd,if quiet { SW_SHOWNOACTIVATE } else { SW_SHOW });
        (&*raw).borrow().highlight();
        Ok(hwnd)
    }
}
pub fn dispatch(message: &MSG) -> bool {
    if message.message != WM_KEYDOWN { return false; }
    unsafe {
        let root = GetAncestor(message.hwnd,GA_ROOT);
        let mut class = [0u16;64]; let n = GetClassNameW(root,&mut class);
        if String::from_utf16_lossy(&class[..n as usize]) != "AxonDeckMediaMenu" { return false; }
        let slider=GetDlgItem(Some(root),SPEED_SLIDER as i32).unwrap_or_default();
        if IsWindow(Some(slider)).as_bool() {
            if matches!(message.wParam.0,0x21..=0x28) { SendMessageW(slider,WM_KEYDOWN,Some(message.wParam),Some(message.lParam)); return true; }
            if message.wParam.0==0x09 {
                let ptr=GetWindowLongPtrW(root,GWLP_USERDATA) as *const RefCell<Popup>;
                if !ptr.is_null() && !(&*ptr).borrow().quiet { let _=SetFocus(GetNextDlgTabItem(root,Some(GetFocus()),GetKeyState(VK_SHIFT.0 as i32)<0).ok()); }
                return true;
            }
            if matches!(message.wParam.0,0x0d|0x20) && message.hwnd!=slider { SendMessageW(root,WM_COMMAND,Some(WPARAM(GetDlgCtrlID(message.hwnd) as usize)),None); return true; }
        }
        SendMessageW(root,WM_KEYDOWN,Some(message.wParam),Some(message.lParam)); true
    }
}
