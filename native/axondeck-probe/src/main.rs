//! AxonDeck 的常駐取樣小程式，取代原本兩支 PowerShell（每支 70～190MB）：
//!
//! - `axondeck-probe sysmon`   ＝ `src/main/sysmon/probe.ps1`：stdin 收 `static|tick|detail|bye <seq> [arg]`，
//!   stdout 吐 `#B <cmd> <seq>` … `#E <cmd> <seq>` 框住的資料塊。**協定與每一列的格式都跟 ps1 一樣**，
//!   `sampler.js`／`metrics.js` 不必知道對面換了人。
//! - `axondeck-probe observer` ＝ `src/main/screentime/observer.ps1`：每秒一列前景視窗 JSON。
//! - `axondeck-probe usage-scan <claude|codex|grok>` ＝ 用量統計的 JSONL 逐行解析（`codeusage/scan.js`）。
//! - `axondeck-probe dir-size <path> …` ＝ 檔案頁的資料夾大小（`explorer/size.js`）。
//! - `axondeck-probe disk-tree <path> …` ＝ 系統監控的磁碟空間（`sysmon/disktree.js`）。
//! - `axondeck-probe search <root> …` ＝ 專案全文搜尋（`workspace/search.js`），搜尋字串走 stdin。
//! - `axondeck-probe procs-json` ＝ 終端機認 AI 對話用的整機程序清單（`terminal/agent-processes.js`）。
//! - `axondeck-probe who-locks <path>` ＝ 刪不掉時查是哪支程式抓著（`delete-reason.js`）。
//! - `axondeck-probe raise-window <reuse,…>` ＝ Ctrl+G 開出來的編輯器抬到最前面（`terminal/foreground.js`）。
//! - `axondeck-probe list-dir <path>` ＝ 檔案頁列一層資料夾，一趟拿大小／時間／隱藏（`explorer/fs.js`）。
//! - `axondeck-probe hook [--key 0xA5]` ＝ 語音輸入的全域熱鍵（取代 .NET 的 AxonDeckHook.exe，見 hook.rs）。
//! - `axondeck-probe claude-hook` ＝ Claude Code 的 hook。stdin 收事件、寫到 exe 旁邊的 events/，**stdout 保持空白**。
//! - `axondeck-probe statusline` ＝ Claude Code／Antigravity／Grok 的狀態列（statusline.rs）。
//!
//! GUI 子系統：只靠 stdio 管道跟 main 講話，不需要主控台——主控台程式每叫起一次，
//! Windows 就多掛一顆隱形的 conhost.exe。
//!
//! 不接受任何來自 renderer 的字串：指令只有固定幾個，全由 main 送。

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod apps;
mod claude_hook;
#[cfg(windows)]
mod detail;
mod dirsize;
mod disktree;
#[cfg(windows)]
mod hook;
#[cfg(windows)]
mod inventory;
mod listdir;
#[cfg(windows)]
mod observer;
#[cfg(windows)]
mod procs;
#[cfg(windows)]
mod procs_json;
#[cfg(windows)]
mod raise;
mod search;
#[cfg(windows)]
mod smart;
mod statusline;
#[cfg(windows)]
mod tick;
mod usage;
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
    let mut st = tick::TickState { proc_buf: Vec::new(), net_buf: Vec::new(), smart_drives: Vec::new(), proc_paths: Default::default() };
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
        Some("usage-scan") => std::process::exit(usage::run(args.get(2).map_or("", String::as_str))),
        Some("dir-size") => std::process::exit(dirsize::run(&args[2..])),
        Some("disk-tree") => std::process::exit(disktree::run(&args[2..])),
        Some("search") => std::process::exit(search::run(&args[2..])),
        #[cfg(windows)]
        Some("procs-json") => std::process::exit(procs_json::run()),
        #[cfg(windows)]
        Some("who-locks") => std::process::exit(who_locks::run(&args[2..])),
        #[cfg(windows)]
        Some("raise-window") => std::process::exit(raise::run(&args[2..])),
        Some("list-dir") => std::process::exit(listdir::run(&args[2..])),
        #[cfg(windows)]
        Some("hook") => std::process::exit(hook::run(&args[2..])),
        Some("claude-hook") => std::process::exit(claude_hook::run()),
        Some("statusline") => std::process::exit(statusline::run()),
        _ => {
            eprintln!("usage: axondeck-probe sysmon|observer|usage-scan|dir-size|disk-tree|search|procs-json|who-locks|raise-window|list-dir|hook|claude-hook|statusline");
            std::process::exit(2);
        }
    }
}
