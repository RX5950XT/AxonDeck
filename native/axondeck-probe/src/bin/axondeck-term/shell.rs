//! shell／啟動指令的固定表、工作目錄收斂、子程序環境：對照 `store.js` 與 `pty.js`。

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

pub const MAX_SESSIONS: usize = 20;
pub const MAX_COLS: i64 = 1000;
pub const MAX_ROWS: i64 = 500;

/// pty.js 的 PS_INTEGRATION：刻意不含雙引號（會變成單一 argv）
pub const PS_INTEGRATION: &str = concat!(
    "$global:__viPrompt = $function:prompt; ",
    "function global:prompt {; ",
    "$ok = $?; ",
    "$h = (Get-History -Count 1).Id; ",
    "if ($null -eq $h) { $h = 0 }; ",
    "$c = 0; ",
    "if (-not $ok) { $c = 1 }; ",
    "$e = [char]27; ",
    "$b = [char]7; ",
    "($e + ']133;D;' + $c + ';' + $h + $b) + (& $global:__viPrompt); ",
    "}"
);

const SHELLS: [(&str, &str); 4] =
    [("pwsh", "pwsh.exe"), ("powershell", "powershell.exe"), ("cmd", "cmd.exe"), ("wsl", "wsl.exe")];
// ponytail: Codex 的 Windows 背景 daemon 會彈出工具視窗；上游修好後可恢復共用 daemon。
const PRESETS: [(&str, &str); 6] =
    [("shell", ""), ("claude", "claude"), ("codex", "codex --no-daemon --no-alt-screen"), ("opencode", "opencode"), ("agy", "agy"), ("grok", "grok --minimal --no-alt-screen")];

static EXE_CACHE: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// store.js 的 `resolveExe`：在 PATH 上找，找不到回空字串（結果快取）
pub fn resolve_exe(name: &str) -> String {
    let mut cache = EXE_CACHE.lock().unwrap();
    let cache = cache.get_or_insert_with(HashMap::new);
    if let Some(hit) = cache.get(name) {
        return hit.clone();
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let found = std::env::split_paths(&path)
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    cache.insert(name.to_string(), found.clone());
    found
}

fn shell_exe(key: &str) -> Option<&'static str> {
    SHELLS.iter().find(|(k, _)| *k == key).map(|(_, exe)| *exe)
}

pub fn normalize_shell(key: Option<&str>) -> String {
    if let Some(key) = key {
        if shell_exe(key).is_some_and(|exe| !resolve_exe(exe).is_empty()) {
            return key.to_string();
        }
    }
    for candidate in ["pwsh", "powershell", "cmd"] {
        if !resolve_exe(shell_exe(candidate).unwrap()).is_empty() {
            return candidate.to_string();
        }
    }
    "cmd".into()
}

/// 未知的 key 退回純 shell（沒有啟動指令）
pub fn preset_command(key: Option<&str>) -> &'static str {
    PRESETS.iter().find(|(k, _)| Some(*k) == key).map_or("", |(_, cmd)| *cmd)
}

/// `store.js` 的 `isClaudeSessionId`：8-4-4-4-12 的十六進位，大小寫都收。
pub fn is_claude_session_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    let groups = [8usize, 4, 4, 4, 12];
    let mut index = 0;
    for (nth, len) in groups.iter().enumerate() {
        if nth > 0 {
            if bytes.get(index) != Some(&b'-') {
                return false;
            }
            index += 1;
        }
        for _ in 0..*len {
            if !bytes.get(index).is_some_and(|b| b.is_ascii_hexdigit()) {
                return false;
            }
            index += 1;
        }
    }
    index == bytes.len()
}

/// 沒有活著的 pty、要新開 shell 時的第一行。Claude 且 meta 有合法對話 id 才接回。
pub fn startup_command(key: Option<&str>, session_id: &str, agent_session_id: &str) -> String {
    let valid = if key == Some("claude") { is_claude_session_id(agent_session_id) }
        else { (6..=64).contains(&agent_session_id.len())
            && agent_session_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') };
    if valid {
        let command = match key {
            Some("claude") => "claude --resume",
            Some("codex") => "codex resume --no-daemon --no-alt-screen",
            Some("agy") => "agy --conversation",
            Some("grok") => "grok --minimal --no-alt-screen --resume",
            Some("opencode") => "opencode --session",
            _ => "",
        };
        if !command.is_empty() { return format!("{command} {agent_session_id}"); }
    }
    if key == Some("claude") && is_claude_session_id(session_id) {
        return format!("claude --resume {session_id}");
    }
    preset_command(key).to_string()
}

/// npm 版 codex 原生檔所在資料夾與套件根目錄（同 codex.js 給的環境）。PATH 把它排最前，
/// `codex` 就直接跑原生檔：npm 的 node 外殼會被別處「殺光 node.exe」連帶收掉整個 Codex。
fn codex_native(shim: &str) -> Option<(String, String)> {
    let root = Path::new(shim).parent()?.join("node_modules").join("@openai").join("codex");
    let (package, triple) = if cfg!(target_arch = "aarch64") { ("codex-win32-arm64", "aarch64-pc-windows-msvc") }
        else { ("codex-win32-x64", "x86_64-pc-windows-msvc") };
    let bin = root.join("node_modules").join("@openai").join(package).join("vendor").join(triple).join("bin");
    bin.join("codex.exe").is_file().then(|| (bin.to_string_lossy().into_owned(), root.to_string_lossy().into_owned()))
}

/// home 由 main 按對話記錄查得，只覆寫兩家 CLI 官方支援的環境鍵。
pub fn agent_environment(mut env: Vec<(String, String)>, agent: &str, home: &str) -> Vec<(String, String)> {
    if agent == "opencode" { set_opencode_plugins(&mut env); }
    if agent == "codex" {
        if let Some((bin, root)) = codex_native(&resolve_exe("codex.cmd")) {
            prepend_path(&mut env, &bin);
            set_var(&mut env, "CODEX_MANAGED_PACKAGE_ROOT", &root);
            set_var(&mut env, "CODEX_MANAGED_BY_NPM", "1");
        }
    }
    if agent == "claude" {
        env.retain(|(name, _)| !name.eq_ignore_ascii_case("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"));
        env.push(("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN".into(), "1".into()));
    }
    let key = match agent { "claude" => "CLAUDE_CONFIG_DIR", "codex" => "CODEX_HOME", _ => "" };
    let bytes = home.as_bytes();
    if key.is_empty() || !(3..=1024).contains(&bytes.len()) || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':' || !matches!(bytes[2], b'\\' | b'/') || home.chars().any(|c| c < ' ')
        || home.replace('\\', "/").split('/').any(|p| p == "..") { return env; }
    env.retain(|(name, _)| !name.eq_ignore_ascii_case(key));
    let default_claude = agent == "claude"
        && home.replace('/', "\\").trim_end_matches('\\').eq_ignore_ascii_case(&format!("{}\\.claude", home_dir()));
    if !default_claude { env.push((key.to_string(), home.to_string())); }
    env
}

/// `host.rs` 的 `valid_id`。環境變數只放這一種，免得把路徑送進子程序。
pub fn valid_terminal_id(id: &str) -> bool {
    (1..=80).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn home_dir() -> String {
    std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\".into())
}

/// store.js 的 `normalizeCwd`：真的是目錄才收（`path.resolve`），否則家目錄
pub fn normalize_cwd(value: Option<&str>) -> String {
    let Some(v) = value.filter(|v| !v.is_empty()) else { return home_dir() };
    if !Path::new(v).is_dir() {
        return home_dir();
    }
    let Ok(abs) = std::path::absolute(v) else { return home_dir() };
    let mut s = abs.to_string_lossy().into_owned();
    // path.resolve 會去掉結尾的分隔符（根目錄 `C:\` 除外）
    while (s.ends_with('\\') || s.ends_with('/')) && s.len() > 3 {
        s.pop();
    }
    s
}

/// pty.js 的 `shellCommand`：執行檔、參數、有沒有 shell integration
pub fn shell_command(key: &str) -> (String, Vec<String>) {
    let exe_name = shell_exe(key).unwrap_or("cmd.exe");
    let resolved = resolve_exe(exe_name);
    let exe = if resolved.is_empty() { exe_name.to_string() } else { resolved };
    let args = if key == "pwsh" || key == "powershell" {
        vec!["-NoLogo".into(), "-NoExit".into(), "-Command".into(), PS_INTEGRATION.into()]
    } else {
        vec![]
    };
    (exe, args)
}

/// pty.js 的 `shellEnvironment`：宿主自己的環境＋TERM；Ctrl+G 的編輯器橋接要接手時才動 EDITOR／VISUAL／PATH。
///
/// `terminal_id` 寫進 `AXONDECK_TERMINAL_ID`，Claude 的 hook 才知道事件屬於哪個分頁。
/// 這支 exe 的內容雜湊就是宿主版本（`host-runtime.js` 的 `runtimeName`）：舊宿主不會帶這個
/// 變數，App 連上時認得出來，不用為此改協定版號。
pub fn shell_environment(editor: &str, editor_dir: &str, terminal_id: &str) -> Vec<(String, String)> {
    let base = user_environment().unwrap_or_else(|| {
        std::env::vars_os().map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned())).collect()
    });
    let mut env: Vec<(String, String)> = base
        .into_iter()
        // `=C:` 這種每個磁碟機的工作目錄變數 Node 的 process.env 也不給
        .filter(|(k, _)| !k.is_empty() && !k.starts_with('='))
        .filter(|(k, _)| !k.eq_ignore_ascii_case("ELECTRON_RUN_AS_NODE") && !k.eq_ignore_ascii_case("ELECTRON_NO_ASAR"))
        .filter(|(k, v)| !is_claude_session_var(k, v))
        .collect();
    set_var(&mut env, "TERM", "xterm-256color");
    if !editor.is_empty() {
        set_var(&mut env, "EDITOR", editor);
        set_var(&mut env, "VISUAL", editor);
        let folder = safe_editor_dir(editor_dir);
        if !folder.is_empty() {
            prepend_path(&mut env, &folder);
        }
    }
    if valid_terminal_id(terminal_id) {
        set_var(&mut env, "AXONDECK_TERMINAL_ID", terminal_id);
    } else {
        env.retain(|(k, _)| !k.eq_ignore_ascii_case("AXONDECK_TERMINAL_ID"));
    }
    let jump = nav_jump_file(terminal_id);
    if jump.is_empty() {
        env.retain(|(key, _)| !key.eq_ignore_ascii_case("AXONDECK_NAV_JUMP"));
    } else {
        set_var(&mut env, "AXONDECK_NAV_JUMP", &jump);
    }
    set_opencode_plugins(&mut env);
    // agy 的背景更新器會跳出黑視窗，更新改由 App 藏著跑（agy/credential.js 的 `updateCli`）；使用者自己設了就不動。同 pty.js
    if !env.iter().any(|(key, value)| key.eq_ignore_ascii_case("AGY_CLI_DISABLE_AUTO_UPDATE") && !value.is_empty()) {
        set_var(&mut env, "AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    }
    // agy 自己報狀態（OSC 7501）：ConPTY 的 DA 回答會搶在我們前面，它問了等不到，所以直接叫它報。同 pty.js
    if !env.iter().any(|(key, value)| key.eq_ignore_ascii_case("AGY_CLI_OSC7501") && !value.is_empty()) {
        set_var(&mut env, "AGY_CLI_OSC7501", "on");
    }
    env
}

/// `{userData}/terminal-host/runtime-…/AxonDeckTerminalHost.exe` 才對得回 userData。
fn nav_jump_file(terminal_id: &str) -> String {
    if !valid_terminal_id(terminal_id) {
        return String::new();
    }
    let Ok(exe) = std::env::current_exe() else { return String::new() };
    let Some(runtime) = exe.parent() else { return String::new() };
    let Some(host) = runtime.parent() else { return String::new() };
    if host.file_name().and_then(|name| name.to_str()) != Some("terminal-host") {
        return String::new();
    }
    let Some(name) = runtime.file_name().and_then(|name| name.to_str()) else { return String::new() };
    if !name.starts_with("runtime-") {
        return String::new();
    }
    let Some(user_data) = host.parent() else { return String::new() };
    user_data.join("terminal-nav").join(format!("{terminal_id}.json")).to_string_lossy().into_owned()
}

fn opencode_config() -> String {
    let Ok(exe) = std::env::current_exe() else { return String::new() };
    let Some(dir) = exe.parent() else { return String::new() };
    let config = dir.join("opencode/tui.json");
    if config.is_file() { config.to_string_lossy().into_owned() } else { String::new() }
}

/// 兩代 OpenCode 的導覽外掛都掛上：1.x 讀 `OPENCODE_TUI_CONFIG`，2.x 讀 `OPENCODE_CLI_CONFIG_CONTENT`。
/// 使用者自己設了就不動。
fn set_opencode_plugins(env: &mut Vec<(String, String)>) {
    let config = opencode_config();
    if !config.is_empty() && !env.iter().any(|(key, value)| key.eq_ignore_ascii_case("OPENCODE_TUI_CONFIG") && !value.is_empty()) {
        set_var(env, "OPENCODE_TUI_CONFIG", &config);
    }
    let content = opencode_cli_config(env);
    if !content.is_empty() { set_var(env, "OPENCODE_CLI_CONFIG_CONTENT", &content); }
}

/// 2.x 的 `plugins` 會整份取代使用者 cli.json 的那份（2.3.0 實測），所以把原本的清單接在前面；
/// cli.json 讀不懂（例：含註解）就不帶，保住使用者自己的外掛。
fn opencode_cli_config(env: &[(String, String)]) -> String {
    if env.iter().any(|(key, value)| key.eq_ignore_ascii_case("OPENCODE_CLI_CONFIG_CONTENT") && !value.is_empty()) {
        return String::new();
    }
    let Ok(exe) = std::env::current_exe() else { return String::new() };
    let Some(dir) = exe.parent() else { return String::new() };
    let plugin = dir.join("opencode");
    if !plugin.join("package.json").is_file() { return String::new() }
    let plugin = plugin.to_string_lossy().into_owned();
    let config_home = env.iter().find(|(key, value)| key.eq_ignore_ascii_case("XDG_CONFIG_HOME") && !value.is_empty())
        .map(|(_, value)| std::path::PathBuf::from(value))
        .unwrap_or_else(|| Path::new(&home_dir()).join(".config"));
    match std::fs::read_to_string(config_home.join("opencode").join("cli.json")) {
        Ok(text) => merge_opencode_plugins(Some(&text), &plugin),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => merge_opencode_plugins(None, &plugin),
        Err(_) => String::new(),
    }
}

/// 使用者 cli.json 的 `plugins` 後面接上 AxonDeck 的外掛；cli.json 解析失敗回空字串（不帶變數）。
fn merge_opencode_plugins(cli_json: Option<&str>, plugin: &str) -> String {
    let mut plugins = match cli_json.map(|text| serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}'))) {
        None => Vec::new(),
        Some(Ok(value)) => value.get("plugins").and_then(|list| list.as_array()).cloned().unwrap_or_default(),
        Some(Err(_)) => return String::new(),
    };
    if !plugins.iter().any(|item| item.as_str() == Some(plugin)) {
        plugins.push(serde_json::Value::String(plugin.to_string()));
    }
    serde_json::json!({ "plugins": plugins }).to_string()
}

/// 使用者「現在」的環境：跟從檔案總管開的一樣（登錄檔裡的系統＋使用者變數，Windows Terminal 也這樣做）。
///
/// **不可以改回沿用宿主自己的環境**：宿主繼承的是「開 App 的那個程序」的環境。App 被
/// Claude Code 或 Windows Terminal 開起來時，終端機會一路帶著 `NO_COLOR=1`（Claude 整片白色）、
/// `CLAUDE_CODE_CHILD_SESSION`（不存對話）、`WT_SESSION`、`GIT_TERMINAL_PROMPT=0`……黑名單擋不完；
/// App 自己塞進 PATH 的 CUDA DLL 路徑也不該漏給使用者的 shell。順帶：安裝新工具後 PATH 不用重開 App 就生效。
fn user_environment() -> Option<Vec<(String, String)>> {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{TOKEN_DUPLICATE, TOKEN_QUERY};
    use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &mut token).ok()?;
        let mut block: *mut core::ffi::c_void = std::ptr::null_mut();
        let made = CreateEnvironmentBlock(&mut block, Some(token), false);
        let _ = CloseHandle(token);
        made.ok()?;
        // 格式：`K=V\0K=V\0\0`（UTF-16）
        let mut env = Vec::new();
        let mut p = block as *const u16;
        loop {
            let len = (0..).take_while(|&i| *p.add(i) != 0).count();
            if len == 0 {
                break;
            }
            let entry = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
            // 從第 2 個字元找 `=`：`=C:=C:\x` 這種鍵本身就以 `=` 開頭
            if let Some(i) = entry.char_indices().skip(1).find(|(_, c)| *c == '=').map(|(i, _)| i) {
                env.push((entry[..i].to_string(), entry[i + 1..].to_string()));
            }
            p = p.add(len + 1);
        }
        let _ = DestroyEnvironmentBlock(block);
        Some(env)
    }
}

/// pty.js 的 `CLAUDE_SESSION_VARS`（`user_environment` 拿不到時的退路才用得上）：App 從 Claude 工作階段裡開起來時繼承到的標記，
/// 留著的話終端機裡的 Claude 會當自己是子工作階段、不存對話紀錄。`GIT_EDITOR=true` 也是 Claude 塞的。
const CLAUDE_SESSION_VARS: &[&str] = &[
    "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT", "CLAUDE_PID",
    "CLAUDE_EFFORT", "AI_AGENT",
];

fn is_claude_session_var(key: &str, value: &str) -> bool {
    CLAUDE_SESSION_VARS.iter().any(|name| key.eq_ignore_ascii_case(name))
        || (key.eq_ignore_ascii_case("GIT_EDITOR") && value == "true")
}

fn set_var(env: &mut Vec<(String, String)>, key: &str, value: &str) {
    env.retain(|(k, _)| !k.eq_ignore_ascii_case(key));
    env.push((key.to_string(), value.to_string()));
}

/// pty.js 的 `prependPath`：同名不同大小寫的 PATH 收成一個（基底取第一個非空的），再接到最前面
pub fn prepend_path(env: &mut Vec<(String, String)>, folder: &str) {
    let key = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("path")).map_or("PATH".to_string(), |(k, _)| k.clone());
    let current = env.iter().filter(|(k, _)| k.eq_ignore_ascii_case("path")).map(|(_, v)| v.clone()).find(|v| !v.is_empty());
    env.retain(|(k, _)| !k.eq_ignore_ascii_case("path"));
    env.push((key, current.map_or(folder.to_string(), |c| format!("{folder};{c}"))));
}

/// 只放行絕對路徑、名叫 `editor-bridge` 的資料夾，且不能含 PATH 分隔符
fn safe_editor_dir(value: &str) -> String {
    let p = Path::new(value);
    if value.is_empty() || !p.is_absolute() || value.contains(';') {
        return String::new();
    }
    if p.file_name().and_then(|n| n.to_str()) == Some("editor-bridge") { value.to_string() } else { String::new() }
}

/// pty.js 的 `clampDim`：`Math.trunc(Number(v))`，不合法回 fallback
pub fn clamp_dim(value: Option<&serde_json::Value>, max: i64, fallback: i64) -> i64 {
    let n = match value {
        Some(serde_json::Value::Number(n)) => n.as_f64(),
        Some(serde_json::Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    match n.map(f64::trunc) {
        Some(n) if n.is_finite() && n >= 1.0 => (n as i64).min(max),
        _ => fallback,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;

    type Env = Vec<(String, String)>;
    fn get<'a>(env: &'a Env, key: &str) -> Vec<&'a str> {
        env.iter().filter(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.as_str()).collect()
    }
    const AGENTS: [&str; 5] = ["claude", "codex", "opencode", "agy", "grok"];

    proptest! {
        /// PATH 收成一個、我們的排最前面、原本的還在；別的變數不動
        #[test]
        fn path_is_merged_once(env in prop::collection::vec((prop::sample::select(vec!["PATH", "Path", "path", "X", "Y"]), "[a-z;]{0,8}"), 0..6), folder in "C:\\\\[a-z]{1,8}") {
            let before: Env = env.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
            let mut after = before.clone();
            prepend_path(&mut after, &folder);
            let old = get(&before, "path").into_iter().find(|v| !v.is_empty());
            prop_assert_eq!(get(&after, "path"), vec![old.map_or(folder.clone(), |old| format!("{folder};{old}"))]);
            for key in ["X", "Y"] {
                prop_assert_eq!(get(&after, key), get(&before, key));
            }
        }

        /// 使用者自己設定的 OpenCode 外掛全部留著，我們的剛好一個；設定檔看不懂就不插手
        #[test]
        fn opencode_keeps_the_users_plugins(mine in prop::collection::vec("[a-z@/]{1,10}", 0..4), already: bool, junk in "[a-z{ ]{1,10}") {
            let ours = "C:\\rt\\opencode";
            let mut list: Vec<_> = mine.iter().map(|name| json!(name)).collect();
            list.push(json!({ "package": "b", "options": { "v": 1 } }));
            let mut wanted = list.clone();
            wanted.push(json!(ours));
            if already { list.push(json!(ours)); }
            let merged = merge_opencode_plugins(Some(&format!("\u{feff}{}", json!({ "theme": "x", "plugins": list }))), ours);
            prop_assert_eq!(serde_json::from_str::<serde_json::Value>(&merged).unwrap(), json!({ "plugins": wanted }));
            prop_assert!(serde_json::from_str::<serde_json::Value>(&junk).is_ok() || merge_opencode_plugins(Some(&junk), ours).is_empty());
        }

        #[test]
        fn sizes_are_always_usable(number: f64, text in ".{0,8}", max in 2i64..1_000) {
            for value in [json!(number), json!(format!("{number}")), json!(text), json!(null)] {
                let size = clamp_dim(Some(&value), max, 1);
                prop_assert!((1..=max).contains(&size));
            }
            prop_assert!(number < 1.0 || clamp_dim(Some(&json!(number)), max, 1) == (number.min(max as f64) as i64));
        }

        /// 送進終端機的第一行：接得回對話就接，編號夾帶別的字就當沒有，絕不把它送出去
        #[test]
        fn a_bad_id_never_reaches_the_shell(agent in prop::sample::select(AGENTS.to_vec()), id in "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", bad in "[;&| $`\"']{1,3}[a-z]{0,4}") {
            let plain = preset_command(Some(agent));
            let resumed = startup_command(Some(agent), "", &id);
            prop_assert!(resumed.starts_with(agent) && resumed.ends_with(&format!(" {id}")), "{resumed}");
            prop_assert_eq!(startup_command(Some(agent), "", &format!("{id}{bad}")), plain);
            prop_assert_eq!(startup_command(Some(agent), &format!("{id}{bad}"), ""), plain);
            prop_assert_eq!(startup_command(Some("nope"), &id, &id), "");
        }

        /// 只有絕對路徑、名字對的資料夾能進 PATH
        #[test]
        fn only_the_editor_bridge_enters_path(dir in "[a-z ]{1,10}", bad in prop::sample::select(vec!["C:\\{}\\other", "{}\\editor-bridge", "C:\\{};x\\editor-bridge", ""])) {
            let good = format!("C:\\{dir}\\editor-bridge");
            prop_assert_eq!(safe_editor_dir(&good), good);
            prop_assert_eq!(safe_editor_dir(&bad.replace("{}", &dir)), "");
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(16))]
        /// 新終端機的環境：該有的都有，App 與別的對話留下的都沒有
        #[test]
        fn a_new_shell_starts_clean(junk in "[A-Z]{4,10}", id in "t_[a-z0-9]{1,10}") {
            // 宿主自己的環境被污染了，shell 拿到的仍是登錄檔裡那份
            let junk = format!("AXONDECK_JUNK_{junk}");
            unsafe { std::env::set_var(&junk, "1") }
            let env = shell_environment("", "", &id);
            for key in ["SystemRoot", "Path", "USERPROFILE", "TERM"] {
                prop_assert_eq!(get(&env, key).len(), 1);
            }
            prop_assert!(get(&env, &junk).is_empty());
            prop_assert!(CLAUDE_SESSION_VARS.iter().all(|name| get(&env, name).is_empty()));
            prop_assert_eq!(get(&env, "AXONDECK_TERMINAL_ID"), vec![id.as_str()]);
            prop_assert!(get(&shell_environment("", "", &format!("../{id}")), "AXONDECK_TERMINAL_ID").is_empty(), "壞編號不該進環境");
        }

        /// 每個帳號用自己的資料夾；預設帳號不設（設了反而換成另一份登入）
        #[test]
        fn each_account_has_its_own_home(home in "[a-z]{1,8}", old in "[a-z]{1,8}") {
            let ask = |home: &str| get(&agent_environment(vec![("claude_config_dir".into(), old.clone())], "claude", home), "CLAUDE_CONFIG_DIR").join("|");
            let home = format!("C:\\{home}");
            prop_assert_eq!(ask(&home), home);
            prop_assert_eq!(ask(&format!("{}\\.claude", home_dir())), "");
            prop_assert_eq!(ask("C:\\a\\..\\b"), old);
        }

        /// 找 codex 本體：回的資料夾裡一定真的有它，沒有就說沒有
        #[test]
        fn codex_is_found_only_when_it_exists(name in "[a-z ]{1,10}x") {
            let dir = std::env::temp_dir().join(format!("axondeck-codex-{}-{name}", std::process::id()));
            let shim = dir.join("codex.cmd").to_string_lossy().into_owned();
            prop_assert_eq!(codex_native(&shim), None);
            let (package, triple) = if cfg!(target_arch = "aarch64") { ("arm64", "aarch64") } else { ("x64", "x86_64") };
            let bin = dir.join(format!("node_modules/@openai/codex/node_modules/@openai/codex-win32-{package}/vendor/{triple}-pc-windows-msvc/bin"));
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::write(bin.join("codex.exe"), b"").unwrap();
            let found = codex_native(&shim);
            let real = found.as_ref().is_some_and(|(bin, root)| Path::new(bin).join("codex.exe").is_file() && Path::new(root).is_dir());
            std::fs::remove_dir_all(&dir).unwrap();
            prop_assert!(real, "{:?}", found);
        }
    }
}
