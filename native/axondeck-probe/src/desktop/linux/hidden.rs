//! 看不見的桌面（Windows 版用 CreateDesktop，這裡用 Xvfb 虛擬螢幕）：每張桌面是一支 `axondeck-probe cua hidden`，
//! 自己開一個 Xvfb 與獨立的 session bus，程式開在裡面，碰不到使用者的滑鼠鍵盤與畫面。
//! 整張桌面是同一個程序群組，關掉時一次收乾淨；父程序不見了（stdin 關掉）也會自己收。

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const MAX_DESKTOPS: usize = 4;
const SCREEN: &str = "1600x1000x24";
const BOOT: Duration = Duration::from_secs(10);
/// 比主程式等的時間短一點，才來得及回報原因
const ANSWER: Duration = Duration::from_secs(18);
const SIGKILL: i32 = 9;
const SIGTERM: i32 = 15;
const IGNORE: usize = 1;
/// 叫程式自己收尾（Xvfb 要刪鎖檔），等這麼久還在就強制關掉
const GRACE: Duration = Duration::from_millis(500);
const NO_XVFB: &str = "這台電腦沒有 Xvfb，開不了看不見的桌面。請先安裝：Ubuntu／Debian 用 sudo apt install xvfb，Fedora 用 sudo dnf install xorg-x11-server-Xvfb，Arch 用 sudo pacman -S xorg-server-xvfb";

unsafe extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
    fn signal(number: i32, handler: usize) -> usize;
}

struct Slot {
    child: Child,
    cookie: PathBuf,
    input: ChildStdin,
    answers: Receiver<Value>,
    pids: Vec<Value>,
}

#[derive(Default)]
pub struct Slots(BTreeMap<String, Slot>);

fn in_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join(name)).find(|file| file.is_file())
}

fn clean_id(raw: &str) -> String {
    let id: String = raw.chars().map(|ch| if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' { ch } else { '_' }).take(28).collect();
    if id.is_empty() { "desk1".into() } else { id }
}

impl Drop for Slot {
    fn drop(&mut self) {
        // 群組編號就是這支子程序的編號
        let group = -(self.child.id() as i32);
        let until = Instant::now() + GRACE;
        let mut alive = unsafe { kill(group, SIGTERM) } == 0;
        while alive && Instant::now() < until {
            thread::sleep(Duration::from_millis(20));
            let _ = self.child.try_wait();
            alive = unsafe { kill(group, 0) } == 0;
        }
        if alive {
            unsafe { kill(group, SIGKILL) };
        }
        let _ = self.child.wait();
        let _ = fs::remove_file(&self.cookie);
    }
}

impl Slot {
    fn open() -> Result<Slot, String> {
        in_path("Xvfb").ok_or(NO_XVFB)?;
        let mut command = Command::new(std::env::current_exe().map_err(|error| error.to_string())?);
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let cookie = std::env::temp_dir().join(format!("axondeck-desk-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed)));
        let mut child = command.args(["cua", "hidden"]).env("XAUTHORITY", &cookie).process_group(0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|error| error.to_string())?;
        let (input, output) = (child.stdin.take().ok_or("stdin")?, child.stdout.take().ok_or("stdout")?);
        let (tell, answers) = channel();
        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
                if tell.send(value).is_err() {
                    break;
                }
            }
        });
        let slot = Slot { child, cookie, input, answers, pids: Vec::new() };
        match slot.answers.recv_timeout(BOOT) {
            Ok(value) if value["type"] == "ready" => Ok(slot),
            Ok(value) => Err(value["error"].as_str().unwrap_or("看不見的桌面開不起來").into()),
            Err(_) => Err("看不見的桌面開不起來".into()),
        }
    }

    fn ask(&mut self, op: &str, req: &Value) -> Result<Value, String> {
        let mut req = req.clone();
        req["op"] = op.into();
        writeln!(self.input, "{req}").map_err(|_| "這張看不見的桌面已經關掉了")?;
        loop {
            let answer = self.answers.recv_timeout(ANSWER).map_err(|_| "看不見的桌面沒有回應")?;
            if answer["id"] == req["id"] {
                return if answer["ok"] == true { Ok(answer["data"].clone()) } else { Err(answer["error"].as_str().unwrap_or("操作失敗").into()) };
            }
        }
    }
}

impl Slots {
    fn open(&mut self, id: &str) -> Result<bool, String> {
        if self.0.contains_key(id) {
            return Ok(true);
        }
        if self.0.len() >= MAX_DESKTOPS {
            return Err(format!("隱藏桌面最多同時開 {MAX_DESKTOPS} 張，請先關閉不需要的桌面"));
        }
        self.0.insert(id.into(), Slot::open()?);
        Ok(false)
    }

    pub fn handle(&mut self, op: &str, req: &Value) -> Result<Value, String> {
        let id = clean_id(req["desktop"].as_str().unwrap_or(""));
        let inner = match op {
            "desktop_create" => {
                let reused = self.open(&id)?;
                return Ok(json!({ "desktop": id, "name": id, "reused": reused }));
            }
            "desktop_list" => {
                let rows: Vec<Value> = self.0.iter().map(|(id, slot)| json!({ "desktop": id, "name": id, "pids": slot.pids })).collect();
                return Ok(json!({ "desktops": rows }));
            }
            "desktop_close" => return Ok(json!({ "desktop": id, "closed": self.0.remove(&id).is_some() })),
            "desktop_launch" => {
                self.open(&id)?;
                "launch"
            }
            "desktop_windows" => "list_windows",
            "desktop_shot" => "win_shot",
            "desktop_elements" => "win_elements",
            "desktop_action" => "win_action",
            _ => return Err(format!("沒有這種操作：{op}")),
        };
        let slot = self.0.get_mut(&id).ok_or_else(|| format!("找不到隱藏桌面：{id}"))?;
        let mut data = slot.ask(inner, req)?;
        if inner == "launch" {
            slot.pids.push(data["pid"].clone());
        }
        data["desktop"] = id.into();
        Ok(data)
    }
}

/// 只有自己連得上這個虛擬螢幕：X 的通行碼檔（格式固定：類型、位址、螢幕號、名稱、通行碼）
fn write_cookie(file: &Path) -> std::io::Result<()> {
    let mut code = [0u8; 16];
    fs::File::open("/dev/urandom")?.read_exact(&mut code)?;
    let name = b"MIT-MAGIC-COOKIE-1";
    let mut out = vec![0xFF, 0xFF, 0, 0, 0, 0];
    for part in [name.as_slice(), &code] {
        out.extend((part.len() as u16).to_be_bytes());
        out.extend(part);
    }
    fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(file)?.write_all(&out)
}

/// 進到看不見的桌面：開 Xvfb，之後這支程式與它開的程式都連過去。通行碼檔的位置由父程序給（`XAUTHORITY`）。
/// 螢幕好了才換到獨立的 session bus（換過去就不會回來，從 `hidden-bus` 接著跑）：bus 會記住它啟動時的環境，
/// 早一步開的話，由它代開的程式會跑到使用者的螢幕上，無障礙服務也會把使用者那一份擠掉
pub fn enter() -> Result<(), String> {
    let cookie = PathBuf::from(std::env::var_os("XAUTHORITY").ok_or("XAUTHORITY")?);
    write_cookie(&cookie).map_err(|error| error.to_string())?;
    let started = Command::new("Xvfb").args(["-displayfd", "1", "-screen", "0", SCREEN, "-nolisten", "tcp", "-noreset", "-auth"]).arg(&cookie).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
    let number = started.map_err(|_| NO_XVFB.to_string()).and_then(|mut server| {
        let mut line = String::new();
        BufReader::new(server.stdout.take().ok_or("stdout")?).read_line(&mut line).map_err(|error| error.to_string())?;
        line.trim().parse::<u32>().map_err(|_| "Xvfb 開不起來".to_string())
    });
    let env = [
        ("DISPLAY", format!(":{}", number?)),
        ("XDG_SESSION_TYPE", "x11".into()),
        ("GDK_BACKEND", "x11".into()),
        ("QT_QPA_PLATFORM", "xcb".into()),
        ("ELECTRON_OZONE_PLATFORM_HINT", "x11".into()),
        ("LIBGL_ALWAYS_SOFTWARE", "1".into()),
        // 只在這張桌面上請 Qt 程式提供元件清單，不動使用者的無障礙設定（GTK 本來就有，Chromium 系要加啟動參數）
        ("QT_LINUX_ACCESSIBILITY_ALWAYS_ON", "1".into()),
    ];
    // 這時候還沒有開別的執行緒
    unsafe {
        env.iter().for_each(|(name, value)| std::env::set_var(name, value));
        std::env::remove_var("WAYLAND_DISPLAY");
        // Electron 開著時會設這個，沿用下去 GTK 程式就不給元件清單
        std::env::remove_var("NO_AT_BRIDGE");
        std::env::remove_var("AT_SPI_BUS_ADDRESS");
    }
    let Some(bus) = in_path("dbus-run-session") else { return Ok(()) };
    let own = std::env::current_exe().map_err(|error| error.to_string())?;
    Err(Command::new(bus).arg("--").arg(own).args(["cua", "hidden-bus"]).exec().to_string())
}

/// 收掉整張桌面（包含自己），不會再回來
pub fn leave() -> ! {
    if let Some(cookie) = std::env::var_os("XAUTHORITY") {
        let _ = fs::remove_file(cookie);
    }
    unsafe {
        signal(SIGTERM, IGNORE);
        kill(0, SIGTERM);
        thread::sleep(GRACE / 2);
        kill(0, SIGKILL);
    }
    std::process::exit(0)
}

/// 照 shell 的引號規則拆參數，但不執行裡面的任何東西（網址裡的 `&` 不能被當成指令）
fn split_args(raw: &str) -> Vec<String> {
    let (mut args, mut now, mut quote) = (Vec::new(), None::<String>, None);
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        match (ch, quote) {
            ('\'' | '"', None) => {
                quote = Some(ch);
                now.get_or_insert_default();
            }
            (_, Some(open)) if ch == open => quote = None,
            ('\\', None) => now.get_or_insert_default().extend(chars.next()),
            ('\\', Some('"')) => {
                // 雙引號裡只有這幾個字前面的反斜線是跳脫，其他的要留著（`"\d+"`）
                let next = chars.next();
                let word = now.get_or_insert_default();
                if !matches!(next, Some('$' | '`' | '"' | '\\' | '\n')) {
                    word.push('\\');
                }
                word.extend(next);
            }
            (_, None) if ch.is_whitespace() => args.extend(now.take()),
            _ => now.get_or_insert_default().push(ch),
        }
    }
    args.extend(now);
    args.into_iter().map(|arg| at_home(&arg)).collect()
}

fn at_home(path: &str) -> String {
    match (path.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(home)) => format!("{home}/{rest}"),
        _ => path.into(),
    }
}

pub fn launch(req: &Value) -> Result<Value, String> {
    let command = req["command"].as_str().unwrap_or("").trim();
    if command.is_empty() {
        return Err("缺少要啟動的程式 command".into());
    }
    let args = split_args(req["args"].as_str().unwrap_or(""));
    let started = Command::new(at_home(command)).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    let mut child = started.map_err(|error| if error.kind() == ErrorKind::NotFound { format!("找不到程式：{command}") } else { format!("{command} 開不起來：{error}") })?;
    let pid = child.id();
    thread::sleep(Duration::from_millis(250));
    if let Ok(Some(status)) = child.try_wait()
        && !status.success()
    {
        return Err(format!("{command} 一開就結束了（{status}）"));
    }
    thread::spawn(move || child.wait());
    Ok(json!({ "pid": pid, "command": command }))
}
