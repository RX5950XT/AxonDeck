//! Axon 在 macOS／Linux 的「畫面上有哪些按鈕」與 Computer Use；Windows 版是 ui_elements.rs 與 cua.rs，指令與回傳格式相同。
//!
//! - `axondeck-probe ui-elements <視窗>`／`ui-elements screen <左> <上> <右> <下>`
//! - `axondeck-probe cua`：stdin 一行一筆 JSON，stdin 關掉就放開所有按鍵並結束
//!
//! 作業系統的部分在 `os`（linux/、macos/）：滑鼠鍵盤、視窗清單、無障礙元件。座標一律是那個系統送滑鼠時用的座標
//! （X11 是實際像素，macOS 是點），跟 Electron 換算後給的一樣。

mod actions;
#[cfg(target_os = "linux")]
#[path = "linux/mod.rs"]
mod os;
#[cfg(target_os = "macos")]
#[path = "macos/mod.rs"]
mod os;
pub mod pointer;
mod real;

use std::io::{BufRead, Write};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::thread;

use serde_json::{Value, json};

use os::Desk;

/// 一個視窗最多列幾個元件（跟 Windows 版一樣，編號才不會越過）
const MAX_ITEMS: usize = 240;
const MAX_SHOT_SIDE: usize = 1280;
const MIN_SIDE: i32 = 4;
/// 跟 Windows 版一樣
const SPINNER_SIDE: i32 = 160;

static OUT: Mutex<()> = Mutex::new(());
/// 正在前景操控：這時候使用者一碰滑鼠或鍵盤就要停
static WATCHING: AtomicBool = AtomicBool::new(false);
static ABORTED: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl Rect {
    fn new(x: i32, y: i32, width: i32, height: i32) -> Self {
        Rect { left: x, top: y, right: x + width, bottom: y + height }
    }
    fn width(&self) -> i32 {
        self.right - self.left
    }
    fn height(&self) -> i32 {
        self.bottom - self.top
    }
    fn middle(&self) -> (i32, i32) {
        ((self.left + self.right) / 2, (self.top + self.bottom) / 2)
    }
    fn contains(&self, (x, y): (i32, i32)) -> bool {
        x >= self.left && x < self.right && y >= self.top && y < self.bottom
    }
    fn json(&self) -> Value {
        json!({ "x": self.left, "y": self.top, "width": self.width(), "height": self.height() })
    }
    /// 這個矩形在外框裡的位置，整個外框當成 1000 × 1000
    fn part_of(&self, frame: &Rect) -> Value {
        let part = |value: i32, from: i32, to: i32| (f64::from(value - from) / f64::from((to - from).max(1)) * 1000.0).round().clamp(0.0, 1000.0) as i32;
        json!([
            part(self.left, frame.left, frame.right),
            part(self.top, frame.top, frame.bottom),
            part(self.right, frame.left, frame.right),
            part(self.bottom, frame.top, frame.bottom)
        ])
    }
}

struct Window {
    id: i64,
    title: String,
    rect: Rect,
    pid: i32,
    minimized: bool,
}

/// 按得到的東西
struct Item {
    kind: &'static str,
    rect: Rect,
    name: String,
    focused: bool,
    node: os::Node,
}

/// 由上到下的 BGRA 像素
#[cfg_attr(target_os = "macos", allow(dead_code))]
struct Shot {
    width: usize,
    height: usize,
    bgra: Vec<u8>,
}

/// 視窗裡的網頁載入到哪了
struct Page {
    /// 一個能按的東西都還沒有
    empty: bool,
    /// 瀏覽器自己說還在載入，或畫面上有轉圈圈
    busy: bool,
}

/// 小小方方的是轉圈圈，長條的是影片進度、音量
fn is_spinner(rect: &Rect) -> bool {
    let (width, height) = (rect.width(), rect.height());
    width.min(height) >= MIN_SIDE && width.max(height) <= SPINNER_SIDE && width.max(height) <= width.min(height) * 2
}

#[derive(Clone, Copy, PartialEq)]
enum Button {
    Left,
    Right,
    Middle,
}

/// 名稱裡的換行與 tab 會弄壞一行一筆的格式
fn one_line(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn emit(value: &Value) {
    let _guard = OUT.lock();
    let mut out = std::io::stdout().lock();
    // 對方不在了就沒有人要聽，stdin 也會跟著關掉
    let _ = writeln!(out, "{value}").and_then(|()| out.flush());
}

fn aborted() -> bool {
    ABORTED.load(Ordering::Relaxed)
}

fn trigger_abort(reason: &str) {
    if WATCHING.swap(false, Ordering::SeqCst) && !ABORTED.swap(true, Ordering::SeqCst) {
        emit(&json!({ "type": "abort", "reason": reason }));
    }
}

fn find_window(desk: &mut Desk, req: &Value) -> Result<Window, String> {
    let id = req["hwnd"].as_i64().ok_or("缺少 hwnd")?;
    desk.windows()?.into_iter().find(|window| window.id == id).ok_or_else(|| "這個視窗已經不在了，可能是使用者關掉的。用 list_windows 確認；是使用者關的就停下來告訴他，不要自己重開".into())
}

fn list_windows(desk: &mut Desk) -> Result<Value, String> {
    let rows: Vec<Value> = desk
        .windows()?
        .iter()
        .map(|Window { id, title, rect, minimized, .. }| {
            json!({ "hwnd": id, "title": title, "x": rect.left, "y": rect.top, "width": rect.width(), "height": rect.height(), "minimized": minimized })
        })
        .collect();
    Ok(json!({ "windows": rows }))
}

fn win_elements(desk: &mut Desk, req: &Value) -> Result<Value, String> {
    let window = find_window(desk, req)?;
    // 讀不到元件不算失敗：截圖還是能看、能用座標點，把原因附上就好
    let (found, note) = desk.items(&window).map_or_else(|error| (Vec::new(), Some(error)), |items| (items, None));
    let items: Vec<Value> = found
        .iter()
        .enumerate()
        .map(|(index, item)| json!({ "id": index + 1, "kind": item.kind, "name": item.name, "box": item.rect.part_of(&window.rect) }))
        .collect();
    Ok(json!({ "hwnd": window.id, "title": window.title, "rect": window.rect.json(), "items": items, "note": note }))
}

fn win_shot(desk: &mut Desk, req: &Value) -> Result<Value, String> {
    let window = find_window(desk, req)?;
    let Shot { width, height, bgra } = shrink(desk.shot(&window)?);
    Ok(json!({ "hwnd": window.id, "title": window.title, "width": width, "height": height, "rect": window.rect.json(), "bgraBase64": base64(&bgra) }))
}

fn shrink(shot: Shot) -> Shot {
    let side = shot.width.max(shot.height);
    if side <= MAX_SHOT_SIDE {
        return shot;
    }
    let (width, height) = ((shot.width * MAX_SHOT_SIDE / side).max(1), (shot.height * MAX_SHOT_SIDE / side).max(1));
    let mut bgra = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        let row = y * shot.height / height * shot.width;
        for x in 0..width {
            let from = (row + x * shot.width / width) * 4;
            bgra.extend_from_slice(&shot.bgra[from..from + 4]);
        }
    }
    Shot { width, height, bgra }
}

fn base64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let bits = chunk.iter().enumerate().fold(0u32, |bits, (i, byte)| bits | u32::from(*byte) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() { TABLE[(bits >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

fn handle(desk: &mut Desk, req: &Value) -> Result<Value, String> {
    match req["op"].as_str().unwrap_or("") {
        "arm" => {
            desk.arm()?;
            ABORTED.store(false, Ordering::SeqCst);
            WATCHING.store(true, Ordering::SeqCst);
            Ok(json!({ "armed": true }))
        }
        "disarm" => {
            // 收到時已經停過一次，但那時 arm 可能還沒做完，又被它打開
            stop_now();
            desk.release_all();
            Ok(json!({ "armed": false }))
        }
        "batch" => actions::batch(desk, req),
        "list_windows" => list_windows(desk),
        "win_shot" => win_shot(desk, req),
        "win_elements" => win_elements(desk, req),
        "win_action" => actions::in_window(desk, req),
        // 最前面的視窗在哪：新視窗可能開在別塊螢幕，主程式要跟過去拍
        "front" => Ok(desk.front()?.map_or(Value::Null, |window| {
            let (x, y) = window.rect.middle();
            json!({ "hwnd": window.id, "title": window.title, "x": x, "y": y })
        })),
        // 最前面的視窗如果是網頁，載入好了沒；不是網頁、問不到都是 null
        "page" => {
            let page = desk.front()?.and_then(|window| desk.page(&window));
            Ok(page.map_or(Value::Null, |Page { empty, busy }| json!({ "empty": empty, "busy": busy })))
        }
        op => os::extra(desk, op, req),
    }
}

/// 做到一半的連招立刻停手
fn stop_now() {
    WATCHING.store(false, Ordering::SeqCst);
    ABORTED.store(true, Ordering::SeqCst);
}

/// 一行一筆收指令，直到 quit 或 stdin 關掉。喊停（disarm、quit）不能排在連招後面，收到就先停手
fn listen(tell: &std::sync::mpsc::Sender<Value>) {
    for line in std::io::stdin().lock().lines().map_while(Result::ok).filter(|line| !line.trim().is_empty()) {
        let Ok(req) = serde_json::from_str::<Value>(&line) else {
            emit(&json!({ "id": 0, "ok": false, "error": "invalid json" }));
            continue;
        };
        if req["op"] == "disarm" {
            stop_now();
        }
        if req["op"] == "quit" || tell.send(req).is_err() {
            break;
        }
    }
    stop_now();
}

/// `desk` 開不起來也照常回應，每一筆都說明原因
fn serve(mut desk: Desk) {
    emit(&json!({ "type": "ready" }));
    let (tell, asked) = channel();
    thread::spawn(move || listen(&tell));
    for req in asked {
        let id = req["id"].as_u64().unwrap_or(0);
        match handle(&mut desk, &req) {
            Ok(data) => emit(&json!({ "id": id, "ok": true, "data": data })),
            Err(error) => emit(&json!({ "id": id, "ok": false, "error": error })),
        }
    }
    WATCHING.store(false, Ordering::SeqCst);
    desk.release_all();
}

pub fn run_cua(args: &[String]) -> i32 {
    os::start(args, serve)
}

/// 擷取範圍，跟範圍裡要列的東西
fn seen(desk: &mut Desk, args: &[String]) -> Result<Option<(Rect, Vec<Item>)>, String> {
    // 一個視窗問不到（沒反應、沒有無障礙資料、沒有權限）還是要給外框，也不影響工作列那些
    let list = |desk: &mut Desk, window: &Window| desk.items(window).unwrap_or_else(|error| {
        eprintln!("{error}");
        Vec::new()
    });
    if args.first().map(String::as_str) != Some("screen") {
        let Some(id) = args.first().and_then(|id| id.parse::<i64>().ok()) else { return Ok(None) };
        let Some(window) = desk.windows()?.into_iter().find(|window| window.id == id) else { return Ok(None) };
        let items = list(desk, &window);
        return Ok(Some((window.rect, items)));
    }
    let sides: Vec<i32> = args[1..].iter().filter_map(|side| side.parse().ok()).collect();
    let &[left, top, right, bottom] = sides.as_slice() else { return Ok(None) };
    let area = Rect { left, top, right, bottom };
    let front = desk.windows()?.into_iter().find(|window| !window.minimized && area.contains(window.rect.middle()));
    let mut items = front.as_ref().map(|window| list(desk, window)).unwrap_or_default();
    items.extend(desk.bars(&area, front.as_ref()));
    Ok(Some((area, items)))
}

pub fn run_elements(args: &[String]) -> i32 {
    let mut desk = Desk::open();
    let (frame, items) = match seen(&mut desk, args) {
        Ok(Some(found)) => found,
        Ok(None) => return 2,
        Err(error) => {
            eprintln!("{error}");
            return 1;
        }
    };
    println!("frame\t{}\t{}\t{}\t{}\t", frame.left, frame.top, frame.right, frame.bottom);
    for Item { kind, rect, name, .. } in items.iter().filter(|item| frame.contains(item.rect.middle())) {
        println!("{kind}\t{}\t{}\t{}\t{}\t{name}", rect.left, rect.top, rect.right, rect.bottom);
    }
    0
}
