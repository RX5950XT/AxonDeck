//! AxonDeck 的原生小程式（取代原本兩支 70～190MB 的 PowerShell 與幾個 JS 熱點）：
//!
//! - `axondeck-probe sysmon`：系統監控取樣（`sysmon/sampler.js`）。stdin 收 `static|tick|detail|about|bye <seq> [arg]`，
//!   stdout 吐 `#B <cmd> <seq>` … `#E <cmd> <seq>` 框住的資料塊；每一列的格式是 `metrics.js` 逐格解析的契約。
//! - `axondeck-probe observer`：使用時長的前景視窗觀測（`screentime/observer.js`），每秒一列 JSON。
//! - `axondeck-probe usage-scan <claude|codex|grok>` ＝ 用量統計的 JSONL 逐行解析（`codeusage/scan.js`）。
//! - `axondeck-probe agy-usage` ＝ Antigravity CLI 對話檔（SQLite）的用量（`codeusage/db-sources.js`）。
//! - `axondeck-probe dir-size <path> …` ＝ 檔案頁的資料夾大小（`explorer/size.js`）。
//! - `axondeck-probe disk-tree <path> …` ＝ 系統監控的磁碟空間（`sysmon/disktree.js`）。
//! - `axondeck-probe search <root> …` ＝ 專案全文搜尋（`workspace/search.js`），搜尋字串走 stdin。
//! - `axondeck-probe walk <root> …` ＝ 專案檔案清單（檔名搜尋、快速開檔；`workspace/search.js`）。
//! - `axondeck-probe procs-json` ＝ 終端機認 AI 對話用的整機程序清單（`terminal/agent-processes.js`）。
//! - `axondeck-probe proc-io` ＝ macOS 每個程式的執行緒、記憶體與磁碟讀寫量（`sysmon/darwin-probe.js`）。
//! - `axondeck-probe drives` ＝ 檔案頁「本機」的磁碟清單（`explorer/drives.js#driveInfo`）。
//! - `axondeck-probe who-locks <path>` ＝ 刪不掉時查是哪支程式抓著（`delete-reason.js`）。
//! - `axondeck-probe raise-window <reuse,…>` ＝ Ctrl+G 開出來的編輯器抬到最前面（`terminal/foreground.js`）。
//! - `axondeck-probe list-dir <path>` ＝ 檔案頁列一層資料夾，一趟拿大小／時間／隱藏（`explorer/fs.js`）。
//! - `axondeck-probe hook [--key 0xA5]` ＝ 語音輸入的全域熱鍵（見 hook.rs）。
//! - `axondeck-probe pointer` ＝ 手勢滑鼠：把手勢變成真的滑鼠訊號（`hands/pointer.js`，見 pointer.rs）。
//! - `axondeck-probe ui-elements <視窗>|screen …` ＝ Axon 看畫面時列出按得到的東西（`axon/screen.js`；Windows 見 ui_elements.rs，macOS／Linux 見 desktop/）。
//! - `axondeck-probe cua` ＝ Axon 的 Computer Use（`axon/cua.js`；Windows 見 cua.rs，macOS／Linux 見 desktop/）。
//! - `axondeck-probe claude-hook` ＝ Claude Code 的 hook。stdin 收事件、寫到 exe 旁邊的 events/，**stdout 保持空白**。
//! - `axondeck-probe statusline` ＝ Claude Code／Antigravity／Grok 的狀態列（statusline.rs）。
//! - `axondeck-probe vad` ＝ 語音輸入的說話偵測（Silero VAD，`dictation/vad.js` 呼叫），權重與樣本走 stdin。
//!
//! GUI 子系統：只靠 stdio 管道跟 main 講話，不需要主控台——主控台程式每叫起一次，
//! Windows 就多掛一顆隱形的 conhost.exe。
//!
//! 不接受任何來自 renderer 的字串：指令只有固定幾個，全由 main 送。

#![cfg_attr(windows, windows_subsystem = "windows")]

mod agy;
#[cfg(windows)]
mod apps;
#[cfg(windows)]
mod cua;
#[cfg(windows)]
mod cua_desktop;
#[cfg(windows)]
mod cua_look;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod desktop;
#[cfg(windows)]
mod drives;
mod claude_hook;
#[cfg(windows)]
mod detail;
mod dirsize;
mod dirlist;
mod disktree;
#[cfg(windows)]
mod hook;
#[cfg(windows)]
mod inventory;
mod listdir;
#[cfg(windows)]
mod observer;
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
mod pointer;
#[cfg(windows)]
mod procs;
#[cfg(windows)]
mod procs_json;
#[cfg(target_os = "macos")]
mod proc_io;
#[cfg(windows)]
mod proc_info;
#[cfg(windows)]
mod raise;
mod search;
#[cfg(windows)]
mod smart;
mod statusline;
#[cfg(windows)]
mod tick;
#[cfg(windows)]
mod ui_elements;
mod usage;
mod vad;
#[cfg(windows)]
mod util;
#[cfg(windows)]
mod who_locks;

#[cfg(windows)]
use std::io::{BufRead, Write};
#[cfg(windows)]
use std::panic::{AssertUnwindSafe, catch_unwind};

#[cfg(windows)]
use wmi::WMIConnection;

#[cfg(windows)]
fn frame(cmd: &str, seq: &str, body: &str) -> String {
    let mut s = String::with_capacity(body.len() + 64);
    s.push_str(&format!("#B {cmd} {seq}\n"));
    s.push_str(body);
    if !body.is_empty() && !body.ends_with('\n') {
        s.push('\n');
    }
    s.push_str(&format!("#E {cmd} {seq}\n"));
    s
}

#[cfg(windows)]
fn lines_to_body(rows: Vec<String>) -> String {
    let mut body = rows.join("\n");
    if !body.is_empty() {
        body.push('\n');
    }
    body
}

#[cfg(windows)]
fn sysmon() {
    // WMI 連不上就只剩原生那幾段（程序／網路／SMART），不要整支掛掉
    let con = WMIConnection::new().ok();
    let mut st = tick::TickState { proc_buf: Vec::new(), net_buf: Vec::new(), smart_drives: Vec::new(), proc_paths: Default::default(), versions: Default::default() };
    let stdout = std::io::stdout();
    let write = |s: &str| -> bool {
        let mut out = stdout.lock();
        out.write_all(s.as_bytes()).and_then(|_| out.flush()).is_ok()
    };
    if !write("#READY\n") {
        return;
    }
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split(' ').collect();
        let (cmd, seq, arg) = (parts[0], parts.get(1).copied().unwrap_or("0"), parts.get(2).copied().unwrap_or(""));
        if cmd == "bye" {
            break;
        }
        let result = catch_unwind(AssertUnwindSafe(|| match cmd {
            "static" => {
                let (rows, disks) = inventory::emit(con.as_ref());
                st.smart_drives = disks;
                lines_to_body(rows)
            }
            "tick" => tick::emit(con.as_ref(), &mut st),
            "detail" => detail::emit(arg.parse().unwrap_or(0), &mut st.proc_buf),
            "about" => proc_info::emit(arg, &mut st.proc_buf, &mut st.versions),
            _ => String::new(),
        }));
        let out = match result {
            Ok(body) => frame(cmd, seq, &body),
            // 單輪失敗不能讓取樣器死掉：回一個帶錯誤的空框，下一輪照跑
            Err(_) => frame(cmd, seq, "#ERR|sampler panic\n"),
        };
        if !write(&out) {
            break;
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        #[cfg(windows)]
        Some("observer") => observer::run(),
        #[cfg(windows)]
        Some("sysmon") => sysmon(),
        Some("agy-usage") => std::process::exit(agy::run()),
        Some("usage-scan") => std::process::exit(usage::run(args.get(2).map_or("", String::as_str))),
        Some("dir-size") => std::process::exit(dirsize::run(&args[2..])),
        Some("disk-tree") => std::process::exit(disktree::run(&args[2..])),
        Some("search") => std::process::exit(search::run(&args[2..])),
        Some("walk") => std::process::exit(search::run_walk(&args[2..])),
        #[cfg(windows)]
        Some("procs-json") => std::process::exit(procs_json::run()),
        #[cfg(target_os = "macos")]
        Some("proc-io") => std::process::exit(proc_io::run()),
        #[cfg(windows)]
        Some("drives") => std::process::exit(drives::run()),
        #[cfg(windows)]
        Some("who-locks") => std::process::exit(who_locks::run(&args[2..])),
        #[cfg(windows)]
        Some("raise-window") => std::process::exit(raise::run(&args[2..])),
        #[cfg(windows)]
        Some("front-windows") => std::process::exit(apps::front_windows()),
        #[cfg(windows)]
        Some("ui-elements") => std::process::exit(ui_elements::run(&args[2..])),
        Some("list-dir") => std::process::exit(listdir::run(&args[2..])),
        #[cfg(windows)]
        Some("hook") => std::process::exit(hook::run(&args[2..])),
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        Some("pointer") => std::process::exit(pointer::run()),
        #[cfg(windows)]
        Some("cua") => std::process::exit(cua::run()),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Some("ui-elements") => std::process::exit(desktop::run_elements(&args[2..])),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Some("cua") => std::process::exit(desktop::run_cua(&args[2..])),
        Some("claude-hook") => std::process::exit(claude_hook::run()),
        Some("statusline") => std::process::exit(statusline::run()),
        Some("vad") => std::process::exit(vad::run()),
        _ => {
            eprintln!("usage: axondeck-probe sysmon|observer|usage-scan|agy-usage|drives|dir-size|disk-tree|search|walk|procs-json|who-locks|raise-window|list-dir|hook|pointer|ui-elements|cua|claude-hook|statusline|vad");
            std::process::exit(2);
        }
    }
}
