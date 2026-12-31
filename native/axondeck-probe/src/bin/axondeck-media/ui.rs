//! Windows 自己的視窗／按鈕／滑桿／清單：保留鍵盤、讀屏及縮放，不載入 WebView。
use windows::core::{PCWSTR, w};
use windows::Win32::Foundation::{COLORREF, HWND, RECT, WPARAM, LPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::Controls::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::Shell::{SetWindowSubclass, DefSubclassProc};
use windows::Win32::Graphics::GdiPlus::{self, FillModeAlternate, GdipAddPathArcI, GdipClosePathFigure, GdipCreateFromHDC, GdipCreatePath, GdipCreateSolidFill, GdipDeleteBrush, GdipDeleteGraphics, GdipDeletePath, GdipFillPath, GdipSetPixelOffsetMode, GdipSetSmoothingMode, GdiplusStartup, GdiplusStartupInput, GpGraphics, PixelOffsetModeHalf, SmoothingModeAntiAlias};
use crate::actions::*;
use std::sync::OnceLock;

/// 整個程序只有一個主題（啟動時的 `--theme=`）；其他深淺層次由這幾色混出來。
/// 新增主題要補這張表：底色／面板／字／主色／主色上的字，對應 themes.css 的
/// --app-bg／--surface-solid／--text-primary／--select-option-selected／--select-option-selected-text；accent 是 --accent-primary。
pub struct Palette { pub dark: bool, pub background: u32, pub surface: u32, pub text: u32, pub accent: u32, pub primary: u32, pub on_primary: u32 }
const DARK: Palette = Palette { dark: true, background: 0x111417, surface: 0x1c2123, text: 0xf4f1e8, accent: 0x78a3b5, primary: 0x78a3b5, on_primary: 0x0d1012 };
const BLACK: Palette = Palette { dark: true, background: 0x000000, surface: 0x111112, text: 0xececec, accent: 0x78a3b5, primary: 0x78a3b5, on_primary: 0x0d1012 };
const LIGHT: Palette = Palette { dark: false, background: 0xe9eeec, surface: 0xf8f9f6, text: 0x1e2528, accent: 0x3d6a7d, primary: 0x3d6a7d, on_primary: 0xffffff };
const CHRISTMAS: Palette = Palette { dark: true, background: 0x10201a, surface: 0x14261f, text: 0xfbf6ec, accent: 0xe8bb62, primary: 0xe8bb62, on_primary: 0x10201a };
const DEEPSEEK: Palette = Palette { dark: false, background: 0xeef2ff, surface: 0xf7f9ff, text: 0x17204a, accent: 0x3f5ef0, primary: 0x3f5ef0, on_primary: 0xffffff };
const NAILONG: Palette = Palette { dark: false, background: 0xfff8e4, surface: 0xfffaec, text: 0x3a2810, accent: 0x2a7438, primary: 0xf9d04c, on_primary: 0x3a2810 };
static PALETTE: OnceLock<&'static Palette> = OnceLock::new();
pub fn set_theme(name: &str) {
    let _ = PALETTE.set(match name { "black" => &BLACK, "light" => &LIGHT, "christmas" => &CHRISTMAS, "deepseek" => &DEEPSEEK, "nailong" => &NAILONG, _ => &DARK });
}
pub fn palette() -> &'static Palette { PALETTE.get().copied().unwrap_or(&DARK) }
fn mix(base: u32, over: u32, percent: u32) -> COLORREF {
    let channel = |shift: u32| (((base >> shift) & 255) * (100 - percent) + ((over >> shift) & 255) * percent) / 100 << shift;
    rgb(channel(16) | channel(8) | channel(0))
}
impl Palette {
    pub fn background(&self) -> COLORREF { rgb(self.background) }
    pub fn surface(&self) -> COLORREF { rgb(self.surface) }
    pub fn text(&self) -> COLORREF { rgb(self.text) }
    pub fn accent(&self) -> COLORREF { rgb(self.accent) }
    pub fn muted(&self) -> COLORREF { mix(self.surface, self.text, 78) }
    pub fn disabled(&self) -> COLORREF { mix(self.surface, self.text, 45) }
    pub fn line(&self) -> COLORREF { mix(self.surface, self.text, if self.dark { 11 } else { 22 }) }
    pub fn hover(&self) -> COLORREF { mix(self.surface, self.text, 7) }
    pub fn bar_hover(&self) -> COLORREF { mix(self.background, self.text, 9) }
    pub fn bar_active(&self) -> COLORREF { mix(self.background, self.accent, if self.dark { 24 } else { 16 }) }
    pub fn track(&self) -> COLORREF { mix(self.background, self.text, if self.dark { 18 } else { 16 }) }
    pub fn selection(&self) -> COLORREF { mix(self.surface, self.primary, if self.dark { 18 } else { 14 }) }
}

pub fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() }
pub fn set_text(hwnd: HWND, s: &str) { unsafe { let _ = SetWindowTextW(hwnd, PCWSTR(wide(s).as_ptr())); } }
pub fn rect(x: i32, y: i32, w: i32, h: i32) -> RECT { RECT { left: x, top: y, right: x + w, bottom: y + h } }
/// GDI 的圓角有鋸齒；形狀一律交給 GDI+ 平滑填色，文字照舊用 GDI（ClearType）。
fn smooth(dc: HDC, draw: impl FnOnce(*mut GpGraphics)) { unsafe {
    static STARTED: OnceLock<bool> = OnceLock::new();
    let ready = *STARTED.get_or_init(|| {
        let mut token = 0usize;
        let input = GdiplusStartupInput { GdiplusVersion: 1, ..Default::default() };
        GdiplusStartup(&mut token, &input, std::ptr::null_mut()) == GdiPlus::Ok
    });
    let mut graphics = std::ptr::null_mut();
    if !ready || GdipCreateFromHDC(dc, &mut graphics) != GdiPlus::Ok { return; }
    GdipSetSmoothingMode(graphics, SmoothingModeAntiAlias); GdipSetPixelOffsetMode(graphics, PixelOffsetModeHalf);
    draw(graphics); GdipDeleteGraphics(graphics);
} }
/// 圓角矩形；半徑超過一半就是膠囊／圓形。全部用實際像素。
pub fn fill_round(dc: HDC, area: RECT, color: COLORREF, radius: i32) {
    let (w, h) = (area.right-area.left, area.bottom-area.top); if w <= 0 || h <= 0 { return; }
    let d = (radius*2).min(w).min(h).max(1); let c = color.0;
    let argb = 0xff000000 | ((c & 255) << 16) | (c & 0xff00) | ((c >> 16) & 255);
    smooth(dc, |graphics| unsafe {
        let mut path = std::ptr::null_mut(); let mut brush = std::ptr::null_mut();
        GdipCreatePath(FillModeAlternate, &mut path); GdipCreateSolidFill(argb, &mut brush);
        for (x,y,start) in [(area.left,area.top,180.),(area.right-d,area.top,270.),(area.right-d,area.bottom-d,0.),(area.left,area.bottom-d,90.)] {
            GdipAddPathArcI(path, x, y, d, d, start, 90.);
        }
        GdipClosePathFigure(path); GdipFillPath(graphics, brush.cast(), path);
        GdipDeleteBrush(brush.cast()); GdipDeletePath(path);
    });
}
pub fn rgb(hex: u32) -> COLORREF { COLORREF(((hex & 255) << 16) | (hex & 0xff00) | (hex >> 16)) }

pub struct Paint {
    pub scale: f32,
    pub normal: HFONT,
    pub heading: HFONT,
    pub small: HFONT,
    pub icons: HFONT,
    pub glyphs: HFONT,
    pub small_glyphs: HFONT,
    pub background: HBRUSH,
    pub panel: HBRUSH,
}
impl Paint {
    pub fn new(scale: f32) -> Self {
        let font = |size: f32, weight| unsafe { CreateFontW(-(size * scale) as i32, 0, 0, 0, weight,
            0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, 0, w!("Microsoft JhengHei UI")) };
        // Windows 11 的線條圖示；Windows 10 沒有這套字型，退回同一組編碼的舊款
        let fluent = std::env::var_os("WINDIR").is_some_and(|dir| std::path::Path::new(&dir).join("Fonts/SegoeIcons.ttf").is_file());
        let icon = |size: f32| unsafe { CreateFontW(-(size * scale) as i32, 0, 0, 0, 400, 0, 0, 0, DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, ANTIALIASED_QUALITY, 0, if fluent { w!("Segoe Fluent Icons") } else { w!("Segoe MDL2 Assets") }) };
        Self { scale, normal: font(14., 400), heading: font(20., 600), small: font(12., 400), icons: icon(18.), glyphs: icon(16.), small_glyphs: icon(11.),
            background: unsafe { CreateSolidBrush(palette().background()) },
            panel: unsafe { CreateSolidBrush(palette().surface()) } }
    }
    pub fn px(&self, n: i32) -> i32 { (n as f32 * self.scale).round() as i32 }
    pub fn text_color(&self) -> COLORREF { palette().text() }
    pub fn muted(&self) -> COLORREF { palette().muted() }
    pub fn accent(&self) -> COLORREF { palette().accent() }
    pub fn surface(&self) -> COLORREF { palette().surface() }
    pub fn line(&self) -> COLORREF { palette().line() }
    pub fn selection(&self) -> COLORREF { palette().selection() }
    pub fn round(&self, dc: HDC, area: RECT, color: COLORREF, radius: i32) { fill_round(dc,area,color,self.px(radius)); }
    pub fn fill(&self, dc: HDC, area: RECT, color: COLORREF) { unsafe {
        let brush = CreateSolidBrush(color); FillRect(dc, &area, brush); let _ = DeleteObject(brush.into());
    } }
    pub fn text(&self, dc: HDC, value: &str, area: RECT, font: HFONT, color: COLORREF) { self.write(dc, value, area, font, color, DT_LEFT); }
    pub fn center(&self, dc: HDC, value: &str, area: RECT, font: HFONT, color: COLORREF) { self.write(dc, value, area, font, color, DT_CENTER); }
    pub fn write(&self, dc: HDC, value: &str, mut area: RECT, font: HFONT, color: COLORREF, align: DRAW_TEXT_FORMAT) {
        // DrawTextW 的省略號路徑會讀取空 slice 的無效指標；沒有文字就不呼叫 Win32。
        if value.is_empty() || area.right <= area.left || area.bottom <= area.top { return; }
        unsafe {
            let old = SelectObject(dc, font.into()); SetBkMode(dc, TRANSPARENT); SetTextColor(dc, color);
            let mut text: Vec<u16> = value.encode_utf16().collect();
            DrawTextW(dc, &mut text, &mut area, align | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
            SelectObject(dc, old);
        }
    }
    pub fn width(&self, dc: HDC, value: &str, font: HFONT) -> i32 { unsafe {
        if value.is_empty() { return 0; }
        let old = SelectObject(dc, font.into()); let mut size = windows::Win32::Foundation::SIZE::default();
        let _ = GetTextExtentPoint32W(dc, &value.encode_utf16().collect::<Vec<u16>>(), &mut size); SelectObject(dc, old); size.cx
    } }
    pub fn button(&self, item: &DRAWITEMSTRUCT, active: bool, image: bool) {
        unsafe {
            let id = item.CtlID as u16; let area = item.rcItem;
            let panel = matches!(id,QUEUE_CLOSE|QUEUE_ADD|QUEUE_REMOVE);
            let state = |flag: ODS_FLAGS| item.itemState.0 & flag.0 != 0;
            let (pressed, focused, disabled) = (state(ODS_SELECTED), state(ODS_FOCUS), state(ODS_DISABLED));
            let mut point = windows::Win32::Foundation::POINT::default(); let _ = GetCursorPos(&mut point);
            let _ = ScreenToClient(item.hwndItem, &mut point);
            let hover = !disabled && PtInRect(&area,point).as_bool();
            // 圖片的主角是圖，輪播鈕跟其他按鈕同一級；影音才把播放鈕放大上色
            let primary = id == OPEN || (id == PLAY && !image);
            let base = if panel { self.surface() } else { palette().background() };
            let mut text = [0u16; 80]; let count = GetWindowTextW(item.hwndItem, &mut text);
            let label = String::from_utf16_lossy(&text[..count as usize]);
            // 先在記憶體畫完再貼上，滑過時不會閃一下底色
            let dc = CreateCompatibleDC(Some(item.hDC)); let bitmap = CreateCompatibleBitmap(item.hDC,area.right.max(1),area.bottom.max(1));
            let old = SelectObject(dc,bitmap.into());
            self.fill(dc,area,base);
            let radius = if primary { area.bottom } else { self.px(9) };
            if focused { fill_round(dc,area,self.accent(),radius); let i = self.px(2); fill_round(dc,rect(i,i,area.right-i*2,area.bottom-i*2),base,radius-i); }
            let inset = if focused { self.px(3) } else { 0 };
            let body = rect(inset,inset,area.right-inset*2,area.bottom-inset*2);
            let fill = if primary { Some(if disabled { palette().track() } else if hover || pressed { mix(palette().primary,palette().text,14) } else { rgb(palette().primary) }) }
                else if active { Some(palette().bar_active()) } else if hover || pressed { Some(palette().bar_hover()) } else { None };
            if let Some(color) = fill { fill_round(dc,body,color,radius-inset); }
            let glyph = match id {
                LIST => Some('\u{e8fd}'), MORE => Some('\u{e712}'), QUEUE_CLOSE => Some('\u{e711}'),
                QUEUE_ADD => Some('\u{e710}'), QUEUE_REMOVE => Some('\u{e74d}'),
                PREV if image => Some('\u{e76b}'), NEXT if image => Some('\u{e76c}'),
                PREV => Some('\u{f8ac}'), NEXT => Some('\u{f8ad}'),
                PLAY if image => Some(if label.starts_with("暫停") { '\u{e769}' } else { '\u{e786}' }),
                PLAY => Some(if label.starts_with("暫停") { '\u{f8ae}' } else { '\u{f5b0}' }),
                FULL => Some('\u{e740}'), FIT => Some('\u{e9a6}'), ROTATE => Some('\u{e7ad}'),
                ZOOM_IN => Some('\u{e8a3}'), ZOOM_OUT => Some('\u{e71f}'), SUBS => Some('\u{ed1e}'),
                REPEAT => Some('\u{e8ee}'), SHUFFLE => Some('\u{e8b1}'),
                MUTE => Some(if label.starts_with("取消") { '\u{e74f}' } else { '\u{e767}' }),
                _ => None
            };
            let display = if id == ACTUAL { "1:1".to_owned() } else if id == SPEED { label.trim_start_matches("播放速度 ").to_owned() } else { glyph.map(|g| g.to_string()).unwrap_or(label) };
            let ink = if disabled { palette().disabled() } else if primary { rgb(palette().on_primary) } else if active { self.accent() } else { self.text_color() };
            self.center(dc,&display,area,if glyph.is_some() { self.icons } else { self.normal },ink);
            let _ = BitBlt(item.hDC,area.left,area.top,area.right-area.left,area.bottom-area.top,Some(dc),0,0,SRCCOPY);
            SelectObject(dc,old); let _ = DeleteObject(bitmap.into()); let _ = DeleteDC(dc);
        }
    }
    pub fn base(&self, dc: HDC, area: &RECT) {
        unsafe { FillRect(dc, area, self.background); }
    }
    /// 沒有封面時的替代圖，以及空白畫面的圖示牌
    pub fn album(&self, dc: HDC, area: RECT, glyph: &str) {
        unsafe {
            let size = area.bottom-area.top;
            fill_round(dc,area,palette().bar_active(),(size/9).max(self.px(12)));
            let big = CreateFontW(-size*2/5,0,0,0,400,0,0,0,DEFAULT_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,ANTIALIASED_QUALITY,0,w!("Segoe MDL2 Assets"));
            self.center(dc,glyph,area,big,self.accent()); let _ = DeleteObject(big.into());
        }
    }
    pub fn queue(&self, item: &DRAWITEMSTRUCT, label: &str, detail: &str, active: bool) {
        if item.itemID == u32::MAX { return; }
        let p = |n| self.px(n); let r = item.rcItem;
        let selected = item.itemState.0 & (ODS_SELECTED.0|ODS_FOCUS.0) != 0;
        let hover = unsafe { GetPropW(item.hwndItem,w!("AxonDeckQueueHover")) }.0 as usize == item.itemID as usize+1;
        let ink = self.text_color(); let muted = self.muted();
        self.fill(item.hDC,r,self.surface());
        let inset = rect(r.left+p(4),r.top+p(2),r.right-r.left-p(18),r.bottom-r.top-p(4));
        if active { self.round(item.hDC,inset,self.selection(),9); } else if selected || hover { self.round(item.hDC,inset,palette().hover(),9); }
        let marker = rect(r.left+p(8),r.top,p(30),r.bottom-r.top);
        if active { self.center(item.hDC,if detail.contains("暫停") { "\u{e769}" } else if detail.contains("顯示") { "\u{e8b9}" } else { "\u{e768}" },marker,self.glyphs,self.accent()); }
        else { self.center(item.hDC,&(item.itemID+1).to_string(),marker,self.small,muted); }
        let width = r.right-r.left-p(66);
        self.text(item.hDC,label,rect(r.left+p(44),r.top+p(6),width,p(22)),self.normal,ink);
        self.text(item.hDC,detail,rect(r.left+p(44),r.top+p(27),width,p(18)),self.small,if active { self.accent() } else { muted });
    }
}
impl Drop for Paint {
    fn drop(&mut self) { unsafe {
        for font in [self.normal, self.heading, self.small, self.icons, self.glyphs, self.small_glyphs] { let _ = DeleteObject(font.into()); }
        let _ = DeleteObject(self.background.into());
        let _ = DeleteObject(self.panel.into());
    } }
}
pub fn control(parent: HWND, class: PCWSTR, label: &str, id: u16, style: WINDOW_STYLE) -> windows::core::Result<HWND> {
    unsafe { CreateWindowExW(WINDOW_EX_STYLE(0), class, PCWSTR(wide(label).as_ptr()),
        WS_CHILD | WS_VISIBLE | style, 0, 0, 10, 10, Some(parent), Some(HMENU(id as usize as _)), None, None) }
}
pub fn button(parent: HWND, label: &str, id: u16) -> windows::core::Result<HWND> {
    let hwnd = control(parent, w!("BUTTON"), label, id, WS_TABSTOP | WINDOW_STYLE(BS_OWNERDRAW as u32))?;
    unsafe { let _ = SetWindowSubclass(hwnd, Some(button_proc), 1, 0); }
    Ok(hwnd)
}
unsafe extern "system" fn button_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM, _: usize, _: usize) -> windows::Win32::Foundation::LRESULT {
    if msg == WM_MOUSEMOVE { unsafe {
        let mut track = TRACKMOUSEEVENT { cbSize: size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: hwnd, ..Default::default() };
        let _ = TrackMouseEvent(&mut track);
    } }
    let result=unsafe { DefSubclassProc(hwnd, msg, w, l) };
    // WM_SETTEXT/WM_ENABLE 可能同步畫圖；State 借用結束後仍須補畫新圖示。
    if matches!(msg, WM_SETTEXT | WM_MOUSEMOVE | WM_MOUSELEAVE | WM_SETFOCUS | WM_KILLFOCUS | WM_ENABLE) { unsafe { let _ = InvalidateRect(Some(hwnd), None, false); } }
    result
}
pub fn slider(parent: HWND, label: &str, id: u16, max: i32) -> windows::core::Result<HWND> {
    let hwnd = control(parent, TRACKBAR_CLASSW, label, id, WS_TABSTOP | WINDOW_STYLE(TBS_NOTICKS))?;
    unsafe {
        let _=SetWindowSubclass(hwnd,Some(slider_proc),5,0); SendMessageW(hwnd, TBM_SETRANGEMAX, Some(WPARAM(1)), Some(LPARAM(max as isize)));
    }
    Ok(hwnd)
}
// 不借用播放器狀態，拖曳／更新數值時的同步重入也維持自繪。
pub fn slider_notification(msg:u32,l:LPARAM) -> Option<windows::Win32::Foundation::LRESULT> { unsafe {
    if msg!=WM_NOTIFY || l.0==0 { return None; }
    let header=&*(l.0 as *const NMHDR);
    if header.code!=NM_CUSTOMDRAW || !matches!(GetDlgCtrlID(header.hwndFrom),id if id==SEEK as i32 || id==VOLUME as i32 || id==SPEED_SLIDER as i32) { return None; }
    let item=&*(l.0 as *const NMCUSTOMDRAW);
    if item.dwDrawStage!=CDDS_PREPAINT { return None; }
    draw_slider(header.hwndFrom,item.hdc); Some(windows::Win32::Foundation::LRESULT(CDRF_SKIPDEFAULT as isize))
} }
unsafe extern "system" fn slider_proc(hwnd: HWND,msg:u32,w:WPARAM,l:LPARAM,_:usize,_:usize) -> windows::Win32::Foundation::LRESULT { unsafe {
    // 原生拖曳只清舊 thumb；自繪圓點與填色較大，須在 BeginPaint 前擴大更新區。
    if msg==WM_PAINT { let _=InvalidateRect(Some(hwnd),None,false); }
    if msg==WM_PAINT && GetPropW(hwnd,w!("AxonDeckSliderProbe")).0 as usize!=0 {
        let mut damage=RECT::default(); let mut area=RECT::default();
        let _=GetUpdateRect(hwnd,Some(&mut damage),false); let _=GetClientRect(hwnd,&mut area);
        let full=damage.left==0 && damage.top==0 && damage.right==area.right && damage.bottom==area.bottom;
        let _=SetPropW(hwnd,w!("AxonDeckSliderFullPaint"),Some(windows::Win32::Foundation::HANDLE((full as usize+1) as _)));
    }
    if msg==WM_NCDESTROY { let _=RemovePropW(hwnd,w!("AxonDeckSliderPanel")); let _=RemovePropW(hwnd,w!("AxonDeckSliderDrag")); }
    if msg==WM_ERASEBKGND { return windows::Win32::Foundation::LRESULT(1); }
    if let Some(result)=slider_mouse(hwnd,msg,l) { return result; }
    DefSubclassProc(hwnd,msg,w,l)
} }
/// 進度條懸停：wParam＝位置＋1（0＝收起），lParam＝滑桿。
pub const SLIDER_HOVER: u32 = WM_APP + 10;
// Windows 預設點空白處只翻一頁；主流播放器是點哪跳哪、按住就拖。換算沿用自繪圓點的整條 channel。
fn slider_mouse(hwnd:HWND,msg:u32,l:LPARAM) -> Option<windows::Win32::Foundation::LRESULT> { unsafe {
    if !matches!(msg,WM_LBUTTONDOWN|WM_MOUSEMOVE|WM_LBUTTONUP|WM_CAPTURECHANGED|WM_MOUSELEAVE) { return None; }
    let parent=GetParent(hwnd).ok()?; let seek=GetDlgCtrlID(hwnd)==SEEK as i32;
    let dragging=GetPropW(hwnd,w!("AxonDeckSliderDrag")).0 as usize!=0;
    let x=l.0 as u16 as i16 as i32;
    let notify=|code:u32| { SendMessageW(parent,WM_HSCROLL,Some(WPARAM(code as usize)),Some(LPARAM(hwnd.0 as isize))); };
    let hover=|value:Option<i32>| if seek { SendMessageW(parent,SLIDER_HOVER,Some(WPARAM(value.map_or(0,|v| v as usize+1))),Some(LPARAM(hwnd.0 as isize))); };
    let follow=|| { let value=slider_value_at(hwnd,x); position(hwnd,value); hover(Some(value)); };
    match msg {
        WM_LBUTTONDOWN => {
            let _=SetPropW(hwnd,w!("AxonDeckSliderDrag"),Some(windows::Win32::Foundation::HANDLE(1 as _))); let _=SetCapture(hwnd);
            follow(); notify(TB_THUMBTRACK);
        },
        WM_MOUSEMOVE => {
            let mut track=TRACKMOUSEEVENT { cbSize:size_of::<TRACKMOUSEEVENT>() as u32,dwFlags:TME_LEAVE,hwndTrack:hwnd,..Default::default() }; let _=TrackMouseEvent(&mut track);
            if dragging { follow(); notify(TB_THUMBTRACK); } else { hover(Some(slider_value_at(hwnd,x))); }
        },
        WM_LBUTTONUP | WM_CAPTURECHANGED if dragging => {
            // ReleaseCapture 會同步送 WM_CAPTURECHANGED；先拿掉記號，只送一次結束。
            let _=RemovePropW(hwnd,w!("AxonDeckSliderDrag"));
            if msg==WM_LBUTTONUP { follow(); }
            notify(TB_THUMBPOSITION); notify(TB_ENDTRACK);
            if msg==WM_LBUTTONUP { let _=ReleaseCapture(); }
            let mut cursor=windows::Win32::Foundation::POINT::default(); let _=GetCursorPos(&mut cursor); let _=ScreenToClient(hwnd,&mut cursor);
            let mut area=RECT::default(); let _=GetClientRect(hwnd,&mut area);
            if !windows::Win32::Graphics::Gdi::PtInRect(&area,cursor).as_bool() { hover(None); }
        },
        WM_MOUSELEAVE if !dragging => hover(None),
        WM_LBUTTONUP | WM_CAPTURECHANGED | WM_MOUSELEAVE => return None,
        _ => {}
    }
    Some(windows::Win32::Foundation::LRESULT(0))
} }
pub fn slider_value_at(hwnd:HWND,x:i32) -> i32 { unsafe {
    let mut channel=RECT::default(); SendMessageW(hwnd,TBM_GETCHANNELRECT,None,Some(LPARAM(&mut channel as *mut _ as isize)));
    let max=SendMessageW(hwnd,TBM_GETRANGEMAX,None,None).0.max(1) as i64;
    ((x-channel.left) as i64*max/(channel.right-channel.left).max(1) as i64).clamp(0,max) as i32
} }
pub fn slider_x(hwnd:HWND,value:i32) -> i32 { unsafe {
    let mut channel=RECT::default(); SendMessageW(hwnd,TBM_GETCHANNELRECT,None,Some(LPARAM(&mut channel as *mut _ as isize)));
    let max=SendMessageW(hwnd,TBM_GETRANGEMAX,None,None).0.max(1) as i64;
    channel.left+((channel.right-channel.left) as i64*value as i64/max) as i32
} }
thread_local! { static MARKS: std::cell::RefCell<Vec<f64>> = const { std::cell::RefCell::new(Vec::new()) }; }
/// 章節刻痕（0～1）；只有進度條會畫。
pub fn set_marks(hwnd:HWND,marks:Vec<f64>) {
    MARKS.with(|m| *m.borrow_mut()=marks);
    unsafe { let _=InvalidateRect(Some(hwnd),None,false); }
}
fn draw_slider(hwnd:HWND,dc:HDC) { unsafe {
    let mut area=RECT::default(); let _=GetClientRect(hwnd,&mut area);
    let scale=windows::Win32::UI::HiDpi::GetDpiForWindow(hwnd) as f32/96.; let p=|n:i32|(n as f32*scale).round() as i32;
    let memory=CreateCompatibleDC(Some(dc)); let bitmap=CreateCompatibleBitmap(dc,area.right.max(1),area.bottom.max(1)); let old=SelectObject(memory,bitmap.into());
    let panel=GetPropW(hwnd,w!("AxonDeckSliderPanel")).0 as usize!=0;
    let brush=HBRUSH(GetStockObject(DC_BRUSH).0); SetDCBrushColor(memory,if panel { palette().surface() } else { palette().background() }); FillRect(memory,&area,brush);
    let mut channel=RECT::default(); SendMessageW(hwnd,TBM_GETCHANNELRECT,None,Some(LPARAM(&mut channel as *mut _ as isize)));
    let max=SendMessageW(hwnd,TBM_GETRANGEMAX,None,None).0.max(1);
    let x=channel.left+((channel.right-channel.left) as i64*slider_pos(hwnd) as i64/max as i64) as i32; let y=area.bottom/2;
    let accent=palette().accent();
    let thick=p(4);
    for (right,color) in [(channel.right,palette().track()),(x,accent)] { fill_round(memory,rect(channel.left,y-thick/2,(right-channel.left).max(0),thick),color,thick); }
    if GetDlgCtrlID(hwnd)==SEEK as i32 {
        // 章節像 YouTube 一樣在軌道上切出小缺口。
        SetDCBrushColor(memory,palette().background());
        MARKS.with(|marks| for mark in marks.borrow().iter() {
            let mx=channel.left+((channel.right-channel.left) as f64*mark).round() as i32;
            FillRect(memory,&rect(mx-p(1),y-p(3),p(2).max(1),p(6)),brush);
        });
    }
    let r=p(if GetFocus()==hwnd { 8 } else { 6 }); fill_round(memory,rect(x-r,y-r,r*2,r*2),accent,r);
    let _=BitBlt(dc,0,0,area.right,area.bottom,Some(memory),0,0,SRCCOPY);
    SelectObject(memory,old); let _=DeleteObject(bitmap.into()); let _=DeleteDC(memory);
} }
pub fn move_control(hwnd: HWND, area: RECT, show: bool) {
    move_controls(&[(hwnd,area,show)]);
}
pub fn move_controls(controls:&[(HWND,RECT,bool)]) { unsafe {
    let changed:Vec<_>=controls.iter().filter_map(|&(hwnd,area,show)| {
        let mut current=RECT::default(); let _=GetWindowRect(hwnd,&mut current);
        let mut origin=windows::Win32::Foundation::POINT { x:current.left,y:current.top };
        if let Ok(parent)=GetParent(hwnd) { let _=ScreenToClient(parent,&mut origin); }
        let visible=GetWindowLongPtrW(hwnd,GWL_STYLE) as u32 & WS_VISIBLE.0 != 0;
        if visible==show && origin.x==area.left && origin.y==area.top && current.right-current.left==area.right-area.left && current.bottom-current.top==area.bottom-area.top { return None; }
        let flags=SWP_NOZORDER|SWP_NOACTIVATE|SWP_NOREDRAW|SWP_NOCOPYBITS|
            if visible==show { SET_WINDOW_POS_FLAGS(0) } else if show { SWP_SHOWWINDOW } else { SWP_HIDEWINDOW };
        Some((hwnd,area,flags,show))
    }).collect();
    if changed.is_empty() { return; }
    let batch=(|| -> windows::core::Result<()> {
        let mut batch=BeginDeferWindowPos(changed.len() as i32)?;
        for &(hwnd,area,flags,_) in &changed { batch=DeferWindowPos(batch,hwnd,None,area.left,area.top,area.right-area.left,area.bottom-area.top,flags)?; }
        EndDeferWindowPos(batch)
    })();
    if let Err(error)=batch {
        eprintln!("media layout batch failed: {:?}",error.code());
        for &(hwnd,area,flags,_) in &changed { let _=SetWindowPos(hwnd,None,area.left,area.top,area.right-area.left,area.bottom-area.top,flags); }
    }
    for &(hwnd,_,_,show) in &changed {
        if show { let _=InvalidateRect(Some(hwnd),None,false); }
    }
    if let Ok(parent)=GetParent(changed[0].0) { let _=InvalidateRect(Some(parent),None,false); }
} }
pub fn queue_background(msg:u32,w:WPARAM,l:LPARAM) -> Option<windows::Win32::Foundation::LRESULT> {
    if !matches!(msg,WM_CTLCOLORLISTBOX|WM_CTLCOLOREDIT|WM_CTLCOLORSTATIC) { return None; }
    unsafe {
        if msg!=WM_CTLCOLORLISTBOX && GetDlgCtrlID(HWND(l.0 as _))!=QUEUE_SEARCH as i32 { return None; }
        let dc=HDC(w.0 as _); SetTextColor(dc,palette().text()); let field=if msg==WM_CTLCOLORLISTBOX { palette().surface() } else { palette().hover() }; SetBkColor(dc,field); SetDCBrushColor(dc,field);
        Some(windows::Win32::Foundation::LRESULT(GetStockObject(DC_BRUSH).0 as isize))
    }
}
pub fn slider_pos(hwnd: HWND) -> i32 { unsafe { SendMessageW(hwnd, WM_USER, None, None).0 as i32 } }
pub fn style_queue(hwnd: HWND) { unsafe { let _ = SetWindowSubclass(hwnd,Some(queue_proc),3,0); } }
/// 滑桿、輸入框的捲軸與提示泡泡用系統的深色樣式。
pub fn style_native(hwnd: HWND) { unsafe { let _ = SetWindowTheme(hwnd, if palette().dark { w!("DarkMode_Explorer") } else { w!("Explorer") }, None); } }
pub fn style_search(hwnd: HWND) { unsafe { let _ = SetWindowSubclass(hwnd,Some(search_proc),4,0); } }
unsafe extern "system" fn search_proc(hwnd: HWND,msg: u32,w: WPARAM,l: LPARAM,_: usize,_: usize) -> windows::Win32::Foundation::LRESULT {
    unsafe {
        if msg==WM_CONTEXTMENU {
            if let Ok(parent)=GetParent(hwnd) { SendMessageW(parent,msg,Some(WPARAM(hwnd.0 as usize)),Some(l)); }
            return windows::Win32::Foundation::LRESULT(0);
        }
        let result=DefSubclassProc(hwnd,msg,w,l);
        if matches!(msg,WM_PAINT|WM_PRINTCLIENT) && GetWindowTextLengthW(hwnd)==0 {
            let dc=if msg==WM_PAINT { GetDC(Some(hwnd)) } else { HDC(w.0 as _) };
            let mut area=RECT::default(); let _=GetClientRect(hwnd,&mut area);
            let brush=CreateSolidBrush(palette().hover()); FillRect(dc,&area,brush); let _=DeleteObject(brush.into());
            let font=SendMessageW(hwnd,WM_GETFONT,None,None); let old=SelectObject(dc,HGDIOBJ(font.0 as _));
            SetBkMode(dc,TRANSPARENT); SetTextColor(dc,palette().muted());
            DrawTextW(dc,&mut wide("搜尋檔名"),&mut area,DT_SINGLELINE|DT_VCENTER|DT_END_ELLIPSIS);
            SelectObject(dc,old); if msg==WM_PAINT { ReleaseDC(Some(hwnd),dc); }
        }
        result
    }
}
unsafe extern "system" fn queue_proc(hwnd: HWND,msg: u32,w: WPARAM,l: LPARAM,_: usize,_: usize) -> windows::Win32::Foundation::LRESULT {
    unsafe {
        if msg==WM_PAINT {
            let mut paint=PAINTSTRUCT::default(); let dc=BeginPaint(hwnd,&mut paint);
            let mut area=RECT::default(); let _=GetClientRect(hwnd,&mut area);
            let memory=CreateCompatibleDC(Some(dc)); let bitmap=CreateCompatibleBitmap(dc,area.right.max(1),area.bottom.max(1));
            let old=SelectObject(memory,bitmap.into());
            // 列與捲軸先畫完才顯示，拖曳時不露出逐列清空的中間畫面。
            SendMessageW(hwnd,WM_PRINTCLIENT,Some(WPARAM(memory.0 as usize)),Some(LPARAM(PRF_CLIENT as isize)));
            let _=BitBlt(dc,0,0,area.right,area.bottom,Some(memory),0,0,SRCCOPY);
            SelectObject(memory,old); let _=DeleteObject(bitmap.into()); let _=DeleteDC(memory); let _=EndPaint(hwnd,&paint);
            return windows::Win32::Foundation::LRESULT(0);
        }
        if matches!(msg,WM_ERASEBKGND|WM_PRINTCLIENT) {
            let dc=HDC(w.0 as _); let mut area=RECT::default(); let _=GetClientRect(hwnd,&mut area);
            SetDCBrushColor(dc,palette().surface()); FillRect(dc,&area,HBRUSH(GetStockObject(DC_BRUSH).0));
            if msg==WM_ERASEBKGND { return windows::Win32::Foundation::LRESULT(1); }
        }
        if msg == WM_NCDESTROY || msg == WM_CAPTURECHANGED {
            let _ = RemovePropW(hwnd,w!("AxonDeckQueueGrab"));
            if msg == WM_NCDESTROY { let _ = RemovePropW(hwnd,w!("AxonDeckQueueHover")); }
            return DefSubclassProc(hwnd,msg,w,l);
        }
        // 查詢 LB_* 會同步重入 subclass；只攔需要自繪／滑鼠操作的訊息。
        if !matches!(msg,WM_PAINT|WM_PRINTCLIENT|WM_MOUSEWHEEL|WM_MOUSEMOVE|WM_LBUTTONDOWN|WM_LBUTTONUP|WM_MOUSELEAVE) { return DefSubclassProc(hwnd,msg,w,l); }
        let mut area = RECT::default(); let _ = GetClientRect(hwnd,&mut area);
        let scale = windows::Win32::UI::HiDpi::GetDpiForWindow(hwnd) as f32/96.;
        let lane = (12.*scale) as i32;
        let count = SendMessageW(hwnd,LB_GETCOUNT,None,None).0.max(0);
        let row = SendMessageW(hwnd,LB_GETITEMHEIGHT,None,None).0.max(1);
        let page = (area.bottom as isize/row).max(1);
        let max = (count-page).max(0);
        let top = SendMessageW(hwnd,LB_GETTOPINDEX,None,None).0.max(0);
        let scroll = |index: isize| { SendMessageW(hwnd,LB_SETTOPINDEX,Some(WPARAM(index.clamp(0,max) as usize)),None); let _ = InvalidateRect(Some(hwnd),None,false); };
        let x = l.0 as u16 as i16 as i32; let y = (l.0>>16) as u16 as i16 as i32;
        if msg == WM_MOUSEWHEEL { scroll(top-if ((w.0>>16) as u16 as i16)>0 { 3 } else { -3 }); return windows::Win32::Foundation::LRESULT(0); }
        let thumb = ((area.bottom as isize*page/count.max(1)) as i32).max((24.*scale) as i32).min(area.bottom);
        if msg == WM_LBUTTONDOWN && max>0 && x>=area.right-lane {
            let thumb_top = ((area.bottom-thumb) as isize*top/max) as i32;
            let grab = if y>=thumb_top && y<thumb_top+thumb { y-thumb_top } else { thumb/2 };
            let _ = SetPropW(hwnd,w!("AxonDeckQueueGrab"),Some(windows::Win32::Foundation::HANDLE((grab+1) as _)));
            let _ = SetCapture(hwnd);
        }
        let grab = GetPropW(hwnd,w!("AxonDeckQueueGrab")).0 as isize;
        if (msg == WM_MOUSEMOVE || msg == WM_LBUTTONDOWN) && GetCapture() == hwnd && grab>0 {
            scroll(((y as isize-grab+1).max(0)*max)/(area.bottom-thumb).max(1) as isize);
            return windows::Win32::Foundation::LRESULT(0);
        }
        if msg == WM_LBUTTONUP && GetCapture() == hwnd && grab>0 { let _ = RemovePropW(hwnd,w!("AxonDeckQueueGrab")); let _ = ReleaseCapture(); return windows::Win32::Foundation::LRESULT(0); }
        if msg == WM_MOUSEMOVE {
            let index = SendMessageW(hwnd,LB_ITEMFROMPOINT,None,Some(l)).0;
            let hover = if index>>16 == 0 && x<area.right-lane { (index&0xffff)+1 } else { 0 };
            if GetPropW(hwnd,w!("AxonDeckQueueHover")).0 as isize != hover {
                let _ = SetPropW(hwnd,w!("AxonDeckQueueHover"),Some(windows::Win32::Foundation::HANDLE(hover as _)));
                let _ = InvalidateRect(Some(hwnd),None,false);
            }
            let mut cursor = windows::Win32::Foundation::POINT::default(); let _ = GetCursorPos(&mut cursor); let _ = ScreenToClient(hwnd,&mut cursor);
            if PtInRect(&area,cursor).as_bool() {
                let mut track = TRACKMOUSEEVENT { cbSize:size_of::<TRACKMOUSEEVENT>() as u32,dwFlags:TME_LEAVE,hwndTrack:hwnd,..Default::default() }; let _ = TrackMouseEvent(&mut track);
            }
        }
        if msg == WM_MOUSELEAVE { let _ = RemovePropW(hwnd,w!("AxonDeckQueueHover")); let _ = InvalidateRect(Some(hwnd),None,false); }
        let result = DefSubclassProc(hwnd,msg,w,l);
        if msg == WM_PRINTCLIENT {
            let dc = HDC(w.0 as _);
            let brush = CreateSolidBrush(palette().surface()); FillRect(dc,&rect(area.right-lane,0,lane,area.bottom),brush); let _ = DeleteObject(brush.into());
            if max>0 {
                let thumb = ((area.bottom as isize*page/count.max(1)) as i32).max((24.*scale) as i32).min(area.bottom);
                let top = SendMessageW(hwnd,LB_GETTOPINDEX,None,None).0;
                let y = ((area.bottom-thumb) as isize*top/max) as i32;
                fill_round(dc,rect(area.right-(8.*scale) as i32,y,(4.*scale).max(2.) as i32,thumb),mix(palette().surface,palette().text,28),(2.*scale) as i32);
            }
        }
        result
    }
}
pub fn position(hwnd: HWND, value: i32) { unsafe {
    if slider_pos(hwnd)==value { return; }
    // redraw=true 會同步更新 Windows 的 thumb 命中區；自繪不代表可以略過它。
    SendMessageW(hwnd, TBM_SETPOS, Some(WPARAM(1)), Some(LPARAM(value as isize)));
    let _ = InvalidateRect(Some(hwnd), None, false);
} }
