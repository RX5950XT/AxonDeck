//! 前景動作（真的動滑鼠鍵盤）與單一視窗裡的背景動作。

use std::thread::sleep;
use std::time::Duration;

use serde_json::{Value, json};

use super::os::Desk;
use super::{Button, Item, Rect, Window, aborted, emit, find_window};

const ABORTED: &str = "ABORTED";

fn pause(ms: u64) {
    sleep(Duration::from_millis(ms));
}

fn live() -> Result<(), String> {
    if aborted() { Err(ABORTED.into()) } else { Ok(()) }
}

/// 最近的螢幕上的點（多螢幕中間可能有空的地方）
fn clamp_to(screens: &[Rect], (x, y): (i32, i32)) -> (i32, i32) {
    let near = |screen: &Rect| (x.clamp(screen.left, (screen.right - 1).max(screen.left)), y.clamp(screen.top, (screen.bottom - 1).max(screen.top)));
    let gap = |&(near_x, near_y): &(i32, i32)| i64::from(near_x - x).pow(2) + i64::from(near_y - y).pow(2);
    screens.iter().map(near).min_by_key(gap).unwrap_or((x, y))
}

fn glide(desk: &mut Desk, to: (i32, i32), ms: u64) -> Result<(i32, i32), String> {
    let screens = desk.screens()?;
    let to = clamp_to(&screens, to);
    let from = desk.cursor()?;
    let steps = (ms.clamp(20, 420) / 14).max(2);
    for step in 1..=steps {
        live()?;
        // 出發快、到的時候慢慢停在目標上
        let eased = 1.0 - (1.0 - step as f64 / steps as f64).powi(3);
        let on_way = |from: i32, to: i32| (f64::from(from) + f64::from(to - from) * eased).round() as i32;
        let (x, y) = clamp_to(&screens, (on_way(from.0, to.0), on_way(from.1, to.1)));
        desk.move_to(x, y)?;
        emit(&json!({ "type": "cursor", "x": x, "y": y, "action": "move" }));
        pause(12);
    }
    Ok(to)
}

fn point(act: &Value, x: &str, y: &str) -> Option<(i32, i32)> {
    Some((act[x].as_f64()?.round() as i32, act[y].as_f64()?.round() as i32))
}

fn click(desk: &mut Desk, act: &Value, op: &str) -> Result<(), String> {
    let (x, y) = match point(act, "x", "y") {
        Some(to) => glide(desk, to, act["ms"].as_u64().unwrap_or(130))?,
        None => desk.cursor()?,
    };
    live()?;
    emit(&json!({ "type": "cursor", "x": x, "y": y, "action": op }));
    let (button, times) = match op {
        "right_click" => (Button::Right, 1),
        "middle_click" => (Button::Middle, 1),
        "double_click" => (Button::Left, 2),
        _ => (Button::Left, 1),
    };
    for count in 1..=times {
        if count > 1 {
            pause(55);
        }
        desk.press(button, true, count)?;
        pause(22);
        desk.press(button, false, count)?;
    }
    Ok(())
}

fn drag(desk: &mut Desk, act: &Value) -> Result<(), String> {
    let from = point(act, "x1", "y1").ok_or("drag 要給 x1、y1")?;
    let to = point(act, "x2", "y2").ok_or("drag 要給 x2、y2")?;
    let (x, y) = glide(desk, from, 120)?;
    emit(&json!({ "type": "cursor", "x": x, "y": y, "action": "drag" }));
    desk.press(Button::Left, true, 1)?;
    pause(45);
    let moved = glide(desk, to, act["ms"].as_u64().unwrap_or(240));
    pause(45);
    desk.press(Button::Left, false, 1)?;
    moved.map(|_| ())
}

fn wait(ms: u64) -> Result<(), String> {
    let mut left = ms.min(5000);
    while left > 0 {
        live()?;
        let step = left.min(25);
        pause(step);
        left -= step;
    }
    Ok(())
}

/// 把標題含有這段字的視窗叫到最前面。沒成功就要停，往下打字會打進別的視窗
fn focus(desk: &mut Desk, title: &str) -> Result<(), String> {
    let wanted = title.trim().to_lowercase();
    if wanted.is_empty() {
        return Err("focus 要給 title（視窗標題的一部分）".into());
    }
    let window = desk.windows()?.into_iter().find(|window| window.title.to_lowercase().contains(&wanted)).ok_or_else(|| format!("沒有標題含「{title}」的視窗"))?;
    desk.focus(&window)?;
    for _ in 0..30 {
        live()?;
        if desk.front()?.is_some_and(|front| front.id == window.id) {
            return Ok(());
        }
        pause(25);
    }
    Err(format!("系統不讓「{title}」跳到前面，請改點工作列上的圖示"))
}

fn run(desk: &mut Desk, act: &Value) -> Result<(), String> {
    live()?;
    match act["op"].as_str().unwrap_or("") {
        "move" => glide(desk, point(act, "x", "y").ok_or("move 要給 x、y")?, act["ms"].as_u64().unwrap_or(140)).map(|_| ()),
        op @ ("click" | "double_click" | "right_click" | "middle_click") => click(desk, act, op),
        "drag" => drag(desk, act),
        "scroll" => {
            if let Some(to) = point(act, "x", "y") {
                glide(desk, to, 100)?;
            }
            let turns = |key: &str| act[key].as_i64().unwrap_or(0).clamp(-30, 30) as i32;
            desk.scroll(turns("dx"), turns("dy"))
        }
        "type" => desk.type_text(act["text"].as_str().unwrap_or("")),
        "key" => desk.combo(act["combo"].as_str().unwrap_or("")),
        "focus" => focus(desk, act["title"].as_str().unwrap_or("")),
        "wait" => wait(act["ms"].as_u64().unwrap_or(200)),
        op => Err(format!("沒有這種前景動作：{op}")),
    }
}

/// 連招中途失敗要講前面做到哪，不然模型會整串重做，字就打了兩次。`step`＝模型寫的第幾步（一步可能拆成好幾個動作）
fn step_failed(act: &Value, done: usize, error: String) -> String {
    match act["step"].as_u64().unwrap_or(done as u64 + 1) {
        step if error == ABORTED => format!("{ABORTED}:{step}"),
        _ if done == 0 => error,
        step => format!("第 {step} 步失敗（在它前面的都已經做了，不要重做）：{error}"),
    }
}

pub fn batch(desk: &mut Desk, req: &Value) -> Result<Value, String> {
    let list = req["actions"].as_array().ok_or("batch 要給 actions")?;
    for (done, act) in list.iter().enumerate() {
        if let Err(error) = run(desk, act) {
            desk.release_all();
            return Err(step_failed(act, done, error));
        }
    }
    let (x, y) = desk.cursor()?;
    Ok(json!({ "done": list.len(), "cursor": { "x": x, "y": y } }))
}

/// 這一點上最小的那個元件
fn item_at(items: &[Item], at: (i32, i32)) -> Option<&Item> {
    items.iter().filter(|item| item.rect.contains(at)).min_by_key(|item| i64::from(item.rect.width()) * i64::from(item.rect.height()))
}

/// 正在輸入的那一格；沒有就用唯一的那一格
fn field(items: &[Item]) -> Option<&Item> {
    let mut fields = items.iter().filter(|item| item.kind == "edit");
    if let Some(item) = fields.clone().find(|item| item.focused) {
        return Some(item);
    }
    let first = fields.next()?;
    fields.next().is_none().then_some(first)
}

fn by_index<'a>(items: &'a [Item], req: &Value) -> Result<&'a Item, String> {
    let index = req["index"].as_u64().ok_or("缺少元件編號 index")? as usize;
    items.get(index.wrapping_sub(1)).ok_or_else(|| "沒有這個編號，畫面可能變了，請重新 observe".into())
}

/// 不動真滑鼠、不搶焦點
fn quietly(desk: &mut Desk, window: &Window, req: &Value, action: &str) -> Result<Value, String> {
    if action == "key" {
        let method = desk.window_key(window, req["combo"].as_str().unwrap_or(""))?;
        return Ok(json!({ "ok": true, "method": method, "note": "有些程式不收背景按鍵，請再 observe 看有沒有反應" }));
    }
    let items = desk.items(window)?;
    let text = req["text"].as_str().unwrap_or("");
    let (item, method) = match action {
        "invoke" => {
            let item = by_index(&items, req)?;
            match desk.invoke(item) {
                Err(_) if desk.is_private() => {
                    desk.focus(window)?;
                    tap(desk, item.rect.middle(), Button::Left)?;
                    (item, "input")
                }
                done => (item, done?),
            }
        }
        "set_value" => {
            let item = by_index(&items, req)?;
            match desk.set_value(item, text) {
                Err(_) if desk.is_private() => (item, retype(desk, window, item, text)?),
                done => (item, done?),
            }
        }
        "type" => {
            let item = if req["index"].is_u64() { by_index(&items, req)? } else { field(&items).ok_or("看不出要打在哪一格，請用 index 指定編號，或用 fg_act")? };
            match desk.insert_text(item, text) {
                Err(_) if desk.is_private() => {
                    desk.focus(window)?;
                    tap(desk, item.rect.middle(), Button::Left)?;
                    desk.type_text(text)?;
                    (item, "input")
                }
                done => (item, done?),
            }
        }
        "click" | "rclick" => {
            let item = item_at(&items, spot(window, req)).ok_or("這個位置沒有能在背景按的元件，請改用 invoke 指定編號，或用 fg_act")?;
            (item, if action == "click" { desk.invoke(item)? } else { desk.open_menu(item)? })
        }
        _ => return Err(format!("沒有這種背景動作：{action}")),
    };
    Ok(json!({ "ok": true, "method": method, "name": item.name }))
}

/// 視窗裡 0..1000 的相對位置換成真的座標
fn spot(window: &Window, req: &Value) -> (i32, i32) {
    let at = |key: &str, from: i32, size: i32| from + (f64::from(size) * req[key].as_f64().unwrap_or(500.0).clamp(0.0, 1000.0) / 1000.0).round() as i32;
    (at("x", window.rect.left, window.rect.width() - 1), at("y", window.rect.top, window.rect.height() - 1))
}

fn tap(desk: &mut Desk, (x, y): (i32, i32), button: Button) -> Result<(), String> {
    desk.move_to(x, y)?;
    desk.press(button, true, 1)?;
    pause(22);
    desk.press(button, false, 1)
}

/// 不支援直接填字的輸入欄位（Chromium 系）：點進去、全選、重打
fn retype(desk: &mut Desk, window: &Window, item: &Item, text: &str) -> Result<&'static str, String> {
    desk.focus(window)?;
    tap(desk, item.rect.middle(), Button::Left)?;
    desk.combo("ctrl+a")?;
    if text.is_empty() { desk.combo("Delete")? } else { desk.type_text(text)? }
    Ok("input")
}

/// 看不見的桌面上只有 Axon 自己，直接用那裡的滑鼠鍵盤，什麼程式都能操作
fn directly(desk: &mut Desk, window: &Window, req: &Value, action: &str) -> Result<Value, String> {
    desk.focus(window)?;
    match action {
        "click" => tap(desk, spot(window, req), Button::Left)?,
        "rclick" => tap(desk, spot(window, req), Button::Right)?,
        "type" => desk.type_text(req["text"].as_str().unwrap_or(""))?,
        _ => desk.combo(req["combo"].as_str().unwrap_or(""))?,
    }
    Ok(json!({ "ok": true, "method": "input" }))
}

pub fn in_window(desk: &mut Desk, req: &Value) -> Result<Value, String> {
    let window = find_window(desk, req)?;
    let action = req["action"].as_str().unwrap_or("");
    // 指定了哪一格的打字要先找到那一格，不能直接打在游標所在的地方
    let aimed = action == "type" && req["index"].is_u64();
    if desk.is_private() && !aimed && matches!(action, "click" | "rclick" | "type" | "key") {
        return directly(desk, &window, req, action);
    }
    quietly(desk, &window, req, action)
}
