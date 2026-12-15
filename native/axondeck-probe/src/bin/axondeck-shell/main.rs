//! AxonDeck 檔案總管 Windows 殼層 sidecar（Rust 版，取代原本 33.5MB / 120MB RAM 的 .NET 8 AxonDeckShell.exe）。
//!
//! 協定與原版完全一致：啟動先輸出 `READY`，stdin 一行一個 JSON 請求，stdout 一行一個 JSON 回覆，stdin EOF 即結束。
//! 主執行緒跑 STA + Win32 訊息迴圈（讓殼層擴充對話框能跨執行緒叫回）；縮圖／圖示／關聯／列目錄交給 4 條 STA worker 平行處理。

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod attributes;
#[cfg(windows)]
mod overlays;
#[cfg(windows)]
mod pixels;
#[cfg(windows)]
mod portable;
#[cfg(windows)]
mod properties;
#[cfg(windows)]
mod shell_menu;
#[cfg(windows)]
mod thumbnails;

#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() {
    win_main();
}

#[cfg(windows)]
fn win_main() {
    use std::collections::{HashMap, VecDeque};
    use std::io::{BufRead, Write};
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex};

    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows::Win32::System::Ole::OleInitialize;
    use windows::Win32::System::Threading::{CreateEventW, INFINITE, SetEvent};
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, MSG, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, PM_REMOVE,
        PeekMessageW, QS_ALLINPUT, TranslateMessage,
    };

    const IMAGE_WORKERS: usize = 4;

    struct State {
        live: HashMap<i32, shell_menu::ShellMenu>,
        next_token: i32,
    }

    struct ImageQueue {
        jobs: Mutex<(VecDeque<String>, bool)>,
        cv: Condvar,
    }

    impl ImageQueue {
        fn new() -> Self {
            Self { jobs: Mutex::new((VecDeque::new(), false)), cv: Condvar::new() }
        }
        fn push(&self, line: String) {
            let mut g = self.jobs.lock().unwrap();
            g.0.push_back(line);
            self.cv.notify_one();
        }
        fn pop(&self) -> Option<String> {
            let mut g = self.jobs.lock().unwrap();
            loop {
                if let Some(job) = g.0.pop_front() {
                    return Some(job);
                }
                if g.1 {
                    return None;
                }
                g = self.cv.wait(g).unwrap();
            }
        }
        fn close(&self) {
            let mut g = self.jobs.lock().unwrap();
            g.1 = true;
            self.cv.notify_all();
        }
    }

    fn write_line(out_lock: &Mutex<std::io::Stdout>, line: &str) {
        let mut out = out_lock.lock().unwrap();
        let _ = out.write_all(line.as_bytes());
        let _ = out.write_all(b"\n");
        let _ = out.flush();
    }

    fn is_image_op(line: &str) -> bool {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            return false;
        };
        matches!(
            v.get("op").and_then(|o| o.as_str()),
            Some("thumb" | "icon" | "genericIcon" | "extractIcon" | "badge" | "assoc" | "listDir")
        )
    }

    fn ok_json(id: i64, data: serde_json::Value) -> String {
        serde_json::json!({ "id": id, "ok": true, "data": data }).to_string()
    }

    fn fail_json(id: i64, code: &str) -> String {
        serde_json::json!({ "id": id, "ok": false, "error": code }).to_string()
    }

    fn str_field<'a>(root: &'a serde_json::Value, name: &str) -> &'a str {
        root.get(name).and_then(|v| v.as_str()).unwrap_or("")
    }

    fn i32_field(root: &serde_json::Value, name: &str, fallback: i32) -> i32 {
        root.get(name).and_then(|v| v.as_i64()).map(|n| n as i32).unwrap_or(fallback)
    }

    fn paths_field(root: &serde_json::Value, name: &str) -> Vec<String> {
        root.get(name)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .take(64)
                    .collect()
            })
            .unwrap_or_default()
    }

    fn handle_image(line: &str) -> String {
        let parsed: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return fail_json(0, "BAD_JSON"),
        };
        let id = parsed.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let res = catch_unwind(AssertUnwindSafe(|| -> Result<serde_json::Value, &'static str> {
            match str_field(&parsed, "op") {
                "icon" => {
                    let path = str_field(&parsed, "path");
                    let mut obj = serde_json::Map::new();
                    if let Some(img) = overlays::icon_of(path, false, true) {
                        obj.insert("icon".into(), img.to_json());
                    }
                    if parsed.get("details").and_then(|v| v.as_bool()).unwrap_or(false) {
                        if let Some(base) = overlays::icon_of(path, false, false) {
                            obj.insert("base".into(), base.to_json());
                        }
                        if let Some(ov) = overlays::badge_of(path, Path::new(path).is_dir(), 16) {
                            obj.insert("overlay".into(), ov.to_json());
                        }
                    }
                    Ok(serde_json::Value::Object(obj))
                }
                "extractIcon" => {
                    let mut obj = serde_json::Map::new();
                    if let Some(img) = overlays::extract_file(
                        str_field(&parsed, "path"),
                        i32_field(&parsed, "index", 0),
                    ) {
                        obj.insert("icon".into(), img.to_json());
                    }
                    Ok(serde_json::Value::Object(obj))
                }
                "genericIcon" => {
                    let mut obj = serde_json::Map::new();
                    if let Some(img) = overlays::icon_of(".axondeck-unregistered-file-type", true, true) {
                        obj.insert("icon".into(), img.to_json());
                    }
                    Ok(serde_json::Value::Object(obj))
                }
                "thumb" => {
                    let size = thumbnails::clamp_size(i32_field(&parsed, "size", thumbnails::DEFAULT_SIZE));
                    let path = str_field(&parsed, "path");
                    let folder_preview = parsed.get("folderPreview").and_then(|v| v.as_bool()).unwrap_or(false);
                    let thumb = thumbnails::of(path, size, folder_preview);
                    let mut obj = serde_json::Map::new();
                    if let Some(ref img) = thumb {
                        obj.insert("thumb".into(), img.to_json());
                    }
                    if folder_preview {
                        let (entries, err) = thumbnails::folder_entries(path);
                        obj.insert("entries".into(), serde_json::Value::Array(entries));
                        if err {
                            obj.insert("previewError".into(), serde_json::json!("READ_FAILED"));
                        }
                    }
                    if thumb.is_some() {
                        if let Some(ov) = overlays::badge_of(path, Path::new(path).is_dir(), (size / 2).clamp(16, 128)) {
                            obj.insert("overlay".into(), ov.to_json());
                        }
                    }
                    Ok(serde_json::Value::Object(obj))
                }
                "badge" => {
                    let path = str_field(&parsed, "path");
                    let size = i32_field(&parsed, "size", 48).clamp(16, 256);
                    let mut obj = serde_json::Map::new();
                    if let Some(ov) = overlays::badge_of(path, false, size) {
                        obj.insert("overlay".into(), ov.to_json());
                    }
                    Ok(serde_json::Value::Object(obj))
                }
                "assoc" => Ok(serde_json::json!({ "state": thumbnails::association_of(str_field(&parsed, "ext")) })),
                "listDir" => attributes::list_dir(str_field(&parsed, "dir")),
                _ => Err("BAD_OP"),
            }
        }));
        match res {
            Ok(Ok(data)) => ok_json(id, data),
            Ok(Err(code)) => fail_json(id, code),
            Err(_) => fail_json(id, "SHELL_FAILED"),
        }
    }

    fn handle_main(line: &str, state: &mut State) -> String {
        let parsed: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return fail_json(0, "BAD_JSON"),
        };
        let id = parsed.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let res = catch_unwind(AssertUnwindSafe(|| -> Result<serde_json::Value, &'static str> {
            match str_field(&parsed, "op") {
                "overlay" => {
                    let slots: Vec<i32> = paths_field(&parsed, "paths")
                        .iter()
                        .map(|p| overlays::index_of(p))
                        .collect();
                    Ok(serde_json::json!({ "slots": slots }))
                }
                "attrs" => Ok(attributes::attrs_of(str_field(&parsed, "dir"))),
                "props" => {
                    let names: Vec<String> = parsed
                        .get("names")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    Ok(properties::props_of(str_field(&parsed, "path"), &names))
                }
                "menu" => {
                    let paths = paths_field(&parsed, "paths");
                    let extended = parsed.get("extended").and_then(|v| v.as_bool()).unwrap_or(false);
                    let menu = if !paths.is_empty() {
                        shell_menu::ShellMenu::for_paths(&paths, extended)
                    } else {
                        shell_menu::ShellMenu::for_background(str_field(&parsed, "dir"), extended)
                    };
                    let Some(menu) = menu else { return Err("SHELL_FAILED") };
                    let token = state.next_token;
                    state.next_token += 1;
                    let items: Vec<serde_json::Value> = menu.items.iter().map(shell_menu::MenuNode::to_json).collect();
                    state.live.clear();
                    state.live.insert(token, menu);
                    Ok(serde_json::json!({ "token": token, "items": items }))
                }
                "invoke" => {
                    let token = i32_field(&parsed, "token", 0);
                    let Some(menu) = state.live.get(&token) else { return Err("SHELL_FAILED") };
                    let cmd = i32_field(&parsed, "cmd", -1);
                    if cmd < 0 {
                        return Err("SHELL_FAILED");
                    }
                    let hwnd = str_field(&parsed, "hwnd").parse::<isize>().unwrap_or(0);
                    let invoked = menu.invoke(cmd as u32, hwnd, str_field(&parsed, "dir"));
                    Ok(serde_json::json!({ "invoked": invoked }))
                }
                "release" => {
                    let token = i32_field(&parsed, "token", 0);
                    state.live.remove(&token);
                    Ok(serde_json::json!({ "released": true }))
                }
                "mtpList" => portable::list(&parsed),
                "mtpCopy" => portable::copy(&parsed),
                "mtpDelete" => portable::delete(&parsed),
                "devices" => portable::devices(),
                _ => Err("BAD_OP"),
            }
        }));
        match res {
            Ok(Ok(data)) => ok_json(id, data),
            Ok(Err(code)) => fail_json(id, code),
            Err(_) => fail_json(id, "SHELL_FAILED"),
        }
    }

    fn pump_messages() {
        let mut msg = MSG::default();
        while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() } {
            unsafe {
                let _ = TranslateMessage(&msg);
                let _ = DispatchMessageW(&msg);
            }
        }
    }

    let _ = unsafe { OleInitialize(None) };
    let out_lock = Arc::new(Mutex::new(std::io::stdout()));
    write_line(&out_lock, "READY");

    let inbox = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let ended = Arc::new(AtomicBool::new(false));
    let event = unsafe { CreateEventW(None, false, false, None).expect("CreateEventW") };
    let event_raw = event.0 as usize;

    {
        let inbox = Arc::clone(&inbox);
        let ended = Arc::clone(&ended);
        std::thread::spawn(move || {
            let stdin = std::io::stdin();
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                inbox.lock().unwrap().push_back(line);
                unsafe {
                    let _ = SetEvent(windows::Win32::Foundation::HANDLE(event_raw as *mut _));
                }
            }
            ended.store(true, Ordering::Release);
            unsafe {
                let _ = SetEvent(windows::Win32::Foundation::HANDLE(event_raw as *mut _));
            }
        });
    }

    let img_queue = Arc::new(ImageQueue::new());
    let mut workers = Vec::with_capacity(IMAGE_WORKERS);
    for _ in 0..IMAGE_WORKERS {
        let q = Arc::clone(&img_queue);
        let out = Arc::clone(&out_lock);
        workers.push(std::thread::spawn(move || {
            let _ = unsafe { OleInitialize(None) };
            while let Some(job) = q.pop() {
                let reply = handle_image(&job);
                write_line(&out, &reply);
            }
        }));
    }

    let mut state = State { live: HashMap::new(), next_token: 1 };
    let handles = [event];
    loop {
        let woke = unsafe {
            MsgWaitForMultipleObjectsEx(Some(&handles), INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE)
        };
        if woke == WAIT_OBJECT_0 {
            loop {
                let line = inbox.lock().unwrap().pop_front();
                let Some(line) = line else { break };
                if line.is_empty() {
                    continue;
                }
                if is_image_op(&line) {
                    img_queue.push(line);
                } else {
                    let reply = handle_main(&line, &mut state);
                    write_line(&out_lock, &reply);
                }
            }
            if ended.load(Ordering::Acquire) && inbox.lock().unwrap().is_empty() {
                break;
            }
        }
        pump_messages();
    }

    img_queue.close();
    for w in workers {
        let _ = w.join();
    }
    state.live.clear();
    unsafe {
        let _ = CloseHandle(event);
    }
}
