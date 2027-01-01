//! Computer Use 的「看一眼」：等畫面不再變、載入完，再一次交出截圖與按得到的東西。
//!
//! 以前是固定等幾秒再拍，等太短拍到載入中、等太長白等，模型還得再問一次按鈕清單。這裡邊等邊看：
//! - 畫面縮成 96×54 格比對；一直在動的地方（影片、廣告）不算「還在變」
//! - 瀏覽器另外看網頁裡有沒有轉圈圈、是不是還一個東西都沒有

use std::thread::sleep;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, GetDC, GetDIBits, HALFTONE, HGDIOBJ, ReleaseDC, SRCCOPY, SelectObject, SetStretchBltMode, StretchBlt,
};
use windows::Win32::UI::Accessibility::IUIAutomation;

use crate::ui_elements::{self, Scan};
use crate::{apps, cua};

const SHOT_SIDE: i32 = 1280;
const MAX_ITEMS: usize = 200;
const GRID: (i32, i32) = (96, 54);
/// 一格的顏色差這麼多才算變
const COLOR_GAP: u8 = 14;
/// 新變動的格子不到這麼多（約 0.4%）不算變，游標閃爍、時鐘跳字都在這以下
const FRESH_CELLS: usize = 20;
/// 這段時間內又變一次的格子是「一直在動」，不是新變動
const REPEAT_MS: u64 = 900;
const CALM_MS: u64 = 280;
const POLL_MS: u64 = 60;
/// 重看一次按鈕清單比較花時間，不用每次比對畫面都看
const RESCAN_MS: u64 = 180;
/// 網頁一個東西都沒有：可能還沒好，也可能本來就是空的，最多多等這麼久
const EMPTY_PAGE_MS: u64 = 1500;

/// 畫面靜下來了沒
struct Calm {
    last: Vec<u8>,
    moved_at: Vec<Option<u64>>,
    since: u64,
}

impl Calm {
    fn new(first: Vec<u8>) -> Self {
        let cells = first.len() / 4;
        Calm { last: first, moved_at: vec![None; cells], since: 0 }
    }

    /// 餵一張新畫面，回傳已經靜了多久
    fn feed(&mut self, now: u64, frame: Vec<u8>) -> u64 {
        let mut fresh = 0;
        for (cell, (new, old)) in frame.chunks_exact(4).zip(self.last.chunks_exact(4)).enumerate() {
            if (0..3).all(|i| new[i].abs_diff(old[i]) <= COLOR_GAP) {
                continue;
            }
            if self.moved_at[cell].is_none_or(|at| now - at > REPEAT_MS) {
                fresh += 1;
            }
            self.moved_at[cell] = Some(now);
        }
        self.last = frame;
        if fresh >= FRESH_CELLS {
            self.since = now;
        }
        now - self.since
    }
}

/// 把螢幕的一塊縮成指定大小（BGRA、由上到下）；有內容保護的視窗（自家亮邊、狀態條）不會入鏡
fn grab(area: &RECT, width: i32, height: i32) -> Result<Vec<u8>, String> {
    let (full_w, full_h) = (area.right - area.left, area.bottom - area.top);
    let mut pixels = vec![0u8; (width * height * 4) as usize];
    let lines = unsafe {
        let screen = GetDC(None);
        let (full_dc, small_dc) = (CreateCompatibleDC(Some(screen)), CreateCompatibleDC(Some(screen)));
        let full = CreateCompatibleBitmap(screen, full_w, full_h);
        let small = CreateCompatibleBitmap(screen, width, height);
        let (full_old, small_old) = (SelectObject(full_dc, HGDIOBJ(full.0)), SelectObject(small_dc, HGDIOBJ(small.0)));
        let copied = BitBlt(full_dc, 0, 0, full_w, full_h, Some(screen), area.left, area.top, SRCCOPY).is_ok();
        SetStretchBltMode(small_dc, HALFTONE);
        let shrunk = StretchBlt(small_dc, 0, 0, width, height, Some(full_dc), 0, 0, full_w, full_h, SRCCOPY).as_bool();
        // GetDIBits 規定那張圖不能還選在 DC 裡
        SelectObject(small_dc, small_old);
        SelectObject(full_dc, full_old);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let lines = if copied && shrunk {
            GetDIBits(small_dc, small, 0, height as u32, Some(pixels.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS)
        } else {
            0
        };
        let _ = DeleteObject(HGDIOBJ(full.0));
        let _ = DeleteObject(HGDIOBJ(small.0));
        let _ = DeleteDC(full_dc);
        let _ = DeleteDC(small_dc);
        ReleaseDC(None, screen);
        lines
    };
    if lines == 0 {
        return Err("拍不到畫面".into());
    }
    Ok(pixels)
}

fn front_window() -> Option<HWND> {
    apps::windows_by_recent().first().map(|raw| HWND(*raw as *mut _))
}

fn holds(area: &RECT, (x, y): (i32, i32)) -> bool {
    x >= area.left && x < area.right && y >= area.top && y < area.bottom
}

fn middle(rect: &RECT) -> (i32, i32) {
    ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)
}

/// 要看哪一塊螢幕：`follow` 跟著最前面的視窗，不然就是 `x`、`y` 那一點所在的
fn screen_of(req: &Value) -> Result<RECT, String> {
    let screens = cua::all_screens();
    let at = |point: (i32, i32)| screens.iter().copied().find(|screen| holds(screen, point));
    let front = || front_window().and_then(|hwnd| at(middle(&cua::window_rect(hwnd))));
    let asked = || at((req["x"].as_i64()? as i32, req["y"].as_i64()? as i32));
    let found = if req["follow"].as_bool() == Some(true) { front().or_else(asked) } else { asked() };
    found.or_else(|| screens.first().copied()).ok_or_else(|| "找不到螢幕".into())
}

/// 最前面的視窗與工作列；一個視窗問不到（沒反應、用系統管理員開的）不影響其他的
fn scan(auto: &IUIAutomation, area: &RECT) -> Vec<Scan> {
    ui_elements::windows_on(area).into_iter().filter_map(|hwnd| ui_elements::scan(auto, hwnd).ok()).collect()
}

/// 網頁還在載入？
fn loading(scans: &[Scan], elapsed: u64) -> bool {
    scans.iter().filter(|scan| scan.chromium).any(|scan| {
        let empty = scan.page.is_none_or(|page| !scan.items.iter().any(|item| holds(&page, middle(&item.rect))));
        scan.spinning || (empty && elapsed < EMPTY_PAGE_MS)
    })
}

fn rows(scans: &[Scan], area: &RECT) -> Vec<Value> {
    let part = |value: i32, from: i32, to: i32| (f64::from(value - from) / f64::from((to - from).max(1)) * 1000.0).round().clamp(0.0, 1000.0) as i32;
    scans
        .iter()
        .flat_map(|scan| &scan.items)
        .filter(|item| holds(area, middle(&item.rect)))
        .take(MAX_ITEMS)
        .enumerate()
        .map(|(index, item)| {
            let r = &item.rect;
            json!({
                "id": index + 1,
                "kind": item.kind,
                "name": item.name,
                "box": [part(r.left, area.left, area.right), part(r.top, area.top, area.bottom), part(r.right, area.left, area.right), part(r.bottom, area.top, area.bottom)]
            })
        })
        .collect()
}

/// `minMs` 內不下定論（按下去之後要一下才有反應），最多等到 `maxMs`
pub(crate) fn look(req: &Value) -> Result<Value, String> {
    let (min, max) = (req["minMs"].as_u64().unwrap_or(0), req["maxMs"].as_u64().unwrap_or(0).min(10_000));
    let watched = cua::watching();
    let started = Instant::now();
    let elapsed = || started.elapsed().as_millis() as u64;
    let auto = ui_elements::connect().map_err(|error| error.to_string())?;
    let mut area = screen_of(req)?;
    let mut calm = Calm::new(grab(&area, GRID.0, GRID.1)?);
    let mut scans: Vec<Scan>;
    let settled;
    let mut next_scan = 0;
    loop {
        if watched && cua::aborted() {
            return Err("ABORTED".into());
        }
        // 跟著最前面的視窗時，新視窗可能晚一點才在別塊螢幕冒出來
        let now_area = screen_of(req)?;
        if now_area != area {
            area = now_area;
            calm = Calm { since: elapsed(), ..Calm::new(grab(&area, GRID.0, GRID.1)?) };
        }
        let quiet = calm.feed(elapsed(), grab(&area, GRID.0, GRID.1)?);
        let late = elapsed() >= max;
        if late || (elapsed() >= min.max(next_scan) && (min == 0 || quiet >= CALM_MS)) {
            scans = scan(&auto, &area);
            let ready = !loading(&scans, elapsed()) && (min == 0 || quiet >= CALM_MS);
            if ready || late {
                settled = ready;
                break;
            }
            next_scan = elapsed() + RESCAN_MS;
        }
        sleep(Duration::from_millis(POLL_MS));
    }
    let (full_w, full_h) = (area.right - area.left, area.bottom - area.top);
    let side = full_w.max(full_h);
    let (width, height) = if side > SHOT_SIDE { (full_w * SHOT_SIDE / side, full_h * SHOT_SIDE / side) } else { (full_w, full_h) };
    let mut pixels = grab(&area, width, height)?;
    let blank = pixels.chunks_exact(4).all(|px| px[..3].iter().all(|v| *v < 4));
    pixels.chunks_exact_mut(4).for_each(|px| px[3] = 255);
    let front = front_window().map(|hwnd| {
        let (x, y) = middle(&cua::window_rect(hwnd));
        json!({ "title": cua::window_title(hwnd), "x": x, "y": y })
    });
    Ok(json!({
        "x": area.left, "y": area.top,
        "width": width, "height": height,
        "items": rows(&scans, &area),
        "front": front,
        "settled": settled,
        "waitedMs": elapsed(),
        "blank": blank,
        "bgraBase64": cua::b64_encode(&pixels)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const CELLS: usize = (GRID.0 * GRID.1) as usize;

    /// 前 `count` 格塗成 `shade`，其他是黑的
    fn frame(count: usize, shade: u8) -> Vec<u8> {
        (0..CELLS).flat_map(|cell| [if cell < count { shade } else { 0 }; 4]).collect()
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(48))]
        /// 換頁就重新計時；之後畫面不動，靜了多久就是過了多久
        #[test]
        fn a_new_page_restarts_the_clock(before in 1u64..5_000, waits in prop::collection::vec(1u64..2_000, 0..5), shade in (COLOR_GAP + 1)..=255) {
            let mut calm = Calm::new(frame(0, 0));
            prop_assert_eq!(calm.feed(before, frame(0, 0)), before);
            prop_assert_eq!(calm.feed(before + 1, frame(CELLS, shade)), 0);
            let mut quiet = 0;
            for wait in waits {
                quiet += wait;
                prop_assert_eq!(calm.feed(before + 1 + quiet, frame(CELLS, shade)), quiet);
            }
        }

        /// 一直在播的影片、閃的游標不會讓人永遠等下去
        #[test]
        fn video_and_caret_do_not_block(size in FRESH_CELLS..CELLS, caret in 0..FRESH_CELLS, gap in 1..=REPEAT_MS, frames in 2u64..12) {
            let mut video = Calm::new(frame(0, 0));
            let mut blink = Calm::new(frame(0, 0));
            video.feed(gap, frame(size, 90));
            for step in 2..=frames {
                let shade = if step % 2 == 0 { 255 } else { 90 };
                prop_assert_eq!(video.feed(step * gap, frame(size, shade)), (step - 1) * gap);
                prop_assert_eq!(blink.feed(step * gap, frame(caret, shade)), step * gap);
            }
        }
    }
}
