//! 跟主程序講話：stdin／stdout 一行一個 JSON。stdin 關掉（App 結束或當掉）就自己結束，不留孤兒。

use std::io::{BufRead, Write};
use std::sync::mpsc::{Receiver, channel};

use serde_json::Value;

pub fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    // 寫不出去＝App 不在了，stdin 也會跟著關：由主迴圈正常收尾，鏡頭的曝光才還得回去
    let _ = writeln!(out, "{value}").and_then(|_| out.flush());
}

/// 使用者看得懂的錯誤只送代碼，文字由主程序對照；細節留在 stderr。
pub fn emit_error(code: &str, error: &anyhow::Error) {
    eprintln!("[{code}] {error:#}");
    emit(serde_json::json!({ "type": "error", "code": code }));
}

pub fn commands() -> Receiver<Value> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            match serde_json::from_str::<Value>(&line) {
                Ok(value) if value["cmd"] == "quit" => break,
                Ok(value) => {
                    if tx.send(value).is_err() {
                        break;
                    }
                }
                Err(error) => eprintln!("bad command: {error}"),
            }
        }
        // 丟掉 tx：主迴圈收到 Disconnected 就照正常順序收尾（虛擬鏡頭要先移除）
    });
    rx
}
