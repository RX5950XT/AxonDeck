//! 開啟方式與有備份的靜默預設切換；不開 Windows 設定視窗。
use crate::{engine, migration, thumbs, ui::wide};
use std::{path::{Path, PathBuf}, process::Command, os::windows::process::CommandExt};
use serde_json::{Value, json};
use windows::core::{PCWSTR, PWSTR, w};
use windows::Win32::System::Registry::*;
use windows::Win32::Foundation::{WIN32_ERROR, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_ABANDONED_0};
use windows::Win32::System::Threading::{CreateMutexW, WaitForSingleObject, ReleaseMutex};
use windows::Win32::UI::Shell::*;

const INITIALIZED_VALUE: &str = "DefaultsInitialized";

/// 一組由 AxonDeck 接管的格式：媒體交給本播放器，文字／程式碼交給 AxonDeck 主程式的編輯器。
pub struct Suite {
    key: &'static str,
    name: &'static str,
    description: &'static str,
    /// `Software\Classes\Applications\<app>`：開啟方式清單裡的那一筆
    app: &'static str,
    // Windows UserChoice 的 Hash 綁定 ProgID；改這個字串會使使用者已選的預設程式失效。
    prefix: &'static str,
    backups: &'static str,
    formats: fn() -> &'static Value,
    /// 只登記在「開啟方式」、不搶預設的格式（HTML 留給瀏覽器、CSV 留給 Excel）：不進備份、不設 UserChoice
    open_with: fn() -> &'static Value,
    command: fn() -> String,
    icon: fn() -> String,
    label: fn(&str) -> &'static str,
    /// 只有媒體有改名前（VoiceInk）的狀態要搬
    legacy: bool,
    /// 舊版接管、現在已移交別組的格式：舊備份裡出現時略過，不還原也不算不合法
    retired: &'static [&'static str],
}
pub static MEDIA: Suite = Suite {
    key: "Software\\AxonDeck\\Media", name: "AxonDeck Media",
    description: "AxonDeck 原生圖片、動畫、影片與音樂播放器",
    app: "axondeck-media.exe", prefix: "VoiceInk.Media.", backups: "association-backups",
    formats: engine::formats,
    open_with: no_formats,
    command: || format!("\"{}\" -- \"%1\"", engine::runtime().join("axondeck-media.exe").display()),
    icon: || format!("{},0", engine::runtime().join("icon.ico").display()),
    label: |kind| match kind { "image" => "AxonDeck Media 圖片", "video" => "AxonDeck Media 影片", "audio" => "AxonDeck Media 音樂", _ => "AxonDeck Media 播放清單" },
    legacy: true,
    retired: &[".ts"],
};
/// resources\media\axondeck-media.exe → 安裝目錄的 AxonDeck.exe
fn app_exe() -> PathBuf { engine::runtime().parent().and_then(Path::parent).map(|dir| dir.join("AxonDeck.exe")).unwrap_or_default() }
/// 「在檔案頁顯示」交給 AxonDeck（main 的 `--reveal=`，App 沒開會順便叫起來）；旁邊沒有主程式（開發版）才開系統檔案總管
pub fn reveal(file: &Path) {
    let app = app_exe();
    let mut arg = std::ffi::OsString::from("--reveal=");
    arg.push(file);
    if app.is_file() && Command::new(&app).arg(arg).spawn().is_ok() { return; }
    let mut select = std::ffi::OsString::from("/select,");
    select.push(file);
    let _ = Command::new("explorer.exe").arg(select).spawn();
}
fn no_formats() -> &'static Value {
    static NONE: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    NONE.get_or_init(|| json!({}))
}
fn editor_open_with() -> &'static Value {
    static FORMATS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    FORMATS.get_or_init(|| serde_json::from_str(include_str!("../../../../../src/main/editor-open-with.json")).expect("embedded editor open-with list"))
}
fn editor_formats() -> &'static Value {
    static FORMATS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    FORMATS.get_or_init(|| serde_json::from_str(include_str!("../../../../../src/main/editor-formats.json")).expect("embedded editor format list"))
}
pub static EDITOR: Suite = Suite {
    key: "Software\\AxonDeck\\Editor", name: "AxonDeck Editor",
    description: "AxonDeck 文字、Markdown 與程式碼預覽編輯器",
    app: "AxonDeck.exe", prefix: "AxonDeck.Editor.", backups: "editor-association-backups",
    formats: editor_formats,
    open_with: editor_open_with,
    command: || format!("\"{}\" \"--open-file=%1\"", app_exe().display()),
    icon: || format!("{},0", app_exe().display()),
    label: |kind| match kind { "markdown" => "Markdown 文件", "json" => "JSON 檔案", "config" => "設定檔", "code" => "程式碼檔案",
        "web" => "HTML 文件", "table" => "CSV／TSV 表格", _ => "文字檔" },
    legacy: false,
    retired: &[],
};
impl Suite {
    /// 登記／解除登記要走的全部格式（預設＋只進開啟方式的）；設預設、備份、還原只看 `formats`
    fn all_kinds(&self) -> impl Iterator<Item = (&'static String, &'static Value)> {
        (self.formats)().as_object().unwrap().iter().chain((self.open_with)().as_object().unwrap().iter())
    }
    fn capabilities(&self) -> String { format!("{}\\Capabilities", self.key) }
    fn application(&self) -> String { format!("Software\\Classes\\Applications\\{}", self.app) }
}
// 舊版與新版可能同時在設定關聯，必須共用同一把鎖。
const DEFAULTS_MUTEX: &str = "Local\\VoiceInkMediaDefaults-";
struct DefaultsLock(HANDLE);
impl DefaultsLock {
    fn acquire() -> Result<Self, String> {
        let user = std::env::var_os("LOCALAPPDATA").ok_or("找不到使用者資料夾")?;
        let mut hash = 0xcbf29ce484222325u64;
        for byte in user.to_string_lossy().to_lowercase().as_bytes() {
            hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
        }
        Self::named(&wide(&format!("{DEFAULTS_MUTEX}{hash:016x}")))
    }
    fn named(name: &[u16]) -> Result<Self, String> {
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) }.map_err(|_| "無法鎖定預設關聯")?;
        let result = unsafe { WaitForSingleObject(handle, 5000) };
        if result != WAIT_OBJECT_0 && result != WAIT_ABANDONED_0 {
            unsafe { let _ = CloseHandle(handle); }
            return Err("預設關聯忙碌，請稍後重試".into());
        }
        Ok(Self(handle))
    }
}
impl Drop for DefaultsLock {
    fn drop(&mut self) { unsafe { let _ = ReleaseMutex(self.0); let _ = CloseHandle(self.0); } }
}
fn registered(s: &Suite, root: HKEY) -> Option<String> {
    let mut text = [0u16; 32768]; let mut bytes = size_of_val(&text) as u32;
    let result = unsafe { RegGetValueW(root, PCWSTR(wide(&format!("{}\\shell\\open\\command", s.application())).as_ptr()),
        None, RRF_RT_REG_SZ, None, Some(text.as_mut_ptr().cast()), Some(&mut bytes)) };
    result.is_ok().then(|| String::from_utf16_lossy(&text[..text.iter().position(|&v| v == 0).unwrap_or(text.len())]))
}
pub(super) fn put(root: HKEY, path: &str, name: &str, value: &str) -> windows::core::Result<()> {
    unsafe {
        let mut key = HKEY::default();
        RegCreateKeyExW(root, PCWSTR(wide(path).as_ptr()), None, None, REG_OPTION_NON_VOLATILE,
            KEY_WRITE, None, &mut key, None).ok()?;
        let bytes: Vec<_> = wide(value).into_iter().flat_map(u16::to_le_bytes).collect();
        let result = RegSetValueExW(key, PCWSTR(wide(name).as_ptr()), None, REG_SZ, Some(&bytes)).ok();
        let _ = RegCloseKey(key); result
    }
}
/// 檔案本身的圖示用各類型自己的（icons.rs 建置時產生）；沒有才退回 App logo
fn kind_icon(fallback: &str, kind: &str) -> String {
    let file = engine::runtime().join("icons").join(format!("{kind}.ico"));
    if file.is_file() { format!("{},0", file.display()) } else { fallback.to_owned() }
}
pub fn register(s: &Suite, machine: bool) -> windows::core::Result<()> {
    let _lock = DefaultsLock::acquire().map_err(|_| windows::core::Error::new(windows::core::HRESULT(0x80004005u32 as i32), "預設關聯忙碌"))?;
    let root = if machine { HKEY_LOCAL_MACHINE } else { HKEY_CURRENT_USER };
    if s.legacy { migration::state(root)?; }
    let _ = migration::data_dir();
    let command = (s.command)();
    let icon = (s.icon)();
    let (capabilities, application) = (s.capabilities(), s.application());
    put(root, &capabilities, "ApplicationName", s.name)?;
    put(root, &capabilities, "ApplicationDescription", s.description)?;
    put(root, &capabilities, "ApplicationIcon", &icon)?;
    put(root, "Software\\RegisteredApplications", s.name, &capabilities)?;
    put(root, &application, "FriendlyAppName", s.name)?;
    put(root, &format!("{application}\\DefaultIcon"), "", &icon)?;
    put(root, &format!("{application}\\shell\\open\\command"), "", &command)?;
    let thumbnails = thumbs::register(root, machine)?;
    for (kind, formats) in s.all_kinds() {
        let prog = format!("{}{kind}", s.prefix);
        put(root, &format!("Software\\Classes\\{prog}"), "", (s.label)(kind))?;
        put(root, &format!("Software\\Classes\\{prog}\\DefaultIcon"), "", &kind_icon(&icon, kind))?;
        // 沒有 TypeOverlay 時，檔案總管會把預設圖示（我們的 logo）疊在縮圖右下角；空字串＝不疊
        put(root, &format!("Software\\Classes\\{prog}"), "TypeOverlay", "")?;
        // 檔案總管縮圖：沒掛的話 Windows 做不出縮圖的格式（文字檔、PSD、FLV、沒封面的音樂…）只會顯示上面那個 logo
        if thumbnails { thumbs::attach(root, &prog)?; }
        put(root, &format!("Software\\Classes\\{prog}\\shell\\open\\command"), "", &command)?;
        for ext in formats.as_array().unwrap() {
            let ext = format!(".{}", ext.as_str().unwrap());
            put(root, &format!("{capabilities}\\FileAssociations"), &ext, &prog)?;
            put(root, &format!("Software\\Classes\\{ext}\\OpenWithProgids"), &prog, "")?;
            put(root, &format!("{application}\\SupportedTypes"), &ext, "")?;
        }
    }
    if s.legacy { migration::cleanup(root)?; }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST | SHCNF_FLUSH, None, None); }
    Ok(())
}
pub fn unregister(s: &Suite, machine: bool) -> windows::core::Result<()> {
    let _lock = DefaultsLock::acquire().map_err(|_| windows::core::Error::new(windows::core::HRESULT(0x80004005u32 as i32), "預設關聯忙碌"))?;
    let root = if machine { HKEY_LOCAL_MACHINE } else { HKEY_CURRENT_USER };
    // 舊安裝／預覽版不可刪掉另一份播放器後來登記的開啟方式。
    if registered(s, root).is_some_and(|value| !value.eq_ignore_ascii_case(&(s.command)())) { return Ok(()); }
    if s.legacy { migration::state(root)?; }
    let _ = migration::data_dir();
    if !machine {
        let file = backup_path(s);
        if let Some(file) = file { restore_defaults(s, Path::new(&file)).map_err(|_| windows::core::Error::new(windows::core::HRESULT(0x80004005u32 as i32), "無法還原預設關聯"))?; }
        for (ext, prog) in extensions(s) {
            if association(&ext) == prog { clear_choice(&ext).map_err(|_| windows::core::Error::new(windows::core::HRESULT(0x80004005u32 as i32), "無法還原預設關聯"))?; }
            if legacy_default(&ext).ok().flatten().as_deref() == Some(&prog) { delete_legacy(&ext).map_err(|_| windows::core::Error::new(windows::core::HRESULT(0x80004005u32 as i32), "無法還原預設關聯"))?; }
        }
    }
    let mut failure = None;
    let mut check = |result: WIN32_ERROR| {
        if result != ERROR_FILE_NOT_FOUND && result != ERROR_PATH_NOT_FOUND {
            if let Err(error) = result.ok() { failure.get_or_insert(error); }
        }
    };
    unsafe {
        for (kind, formats) in s.all_kinds() {
            let prog = format!("{}{kind}", s.prefix);
            check(RegDeleteTreeW(root, PCWSTR(wide(&format!("Software\\Classes\\{prog}")).as_ptr())));
            for ext in formats.as_array().unwrap() {
                let mut key = HKEY::default();
                let path = wide(&format!("Software\\Classes\\.{}\\OpenWithProgids", ext.as_str().unwrap()));
                let opened = RegOpenKeyExW(root, PCWSTR(path.as_ptr()), None, KEY_SET_VALUE, &mut key);
                check(opened);
                if opened.is_ok() {
                    check(RegDeleteValueW(key, PCWSTR(wide(&prog).as_ptr()))); let _ = RegCloseKey(key);
                }
            }
        }
        for path in [s.key.to_owned(), s.application()] {
            check(RegDeleteTreeW(root, PCWSTR(wide(&path).as_ptr())));
        }
        let mut key = HKEY::default();
        let opened = RegOpenKeyExW(root, w!("Software\\RegisteredApplications"), None, KEY_SET_VALUE, &mut key);
        check(opened);
        if opened.is_ok() {
            check(RegDeleteValueW(key, PCWSTR(wide(s.name).as_ptr()))); let _ = RegCloseKey(key);
        }
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST | SHCNF_FLUSH, None, None);
    }
    // 縮圖類別兩組共用：另一組也已經不在才拆
    let other = if std::ptr::eq(s, &MEDIA) { &EDITOR } else { &MEDIA };
    if registered(other, root).is_none() {
        if let Err(error) = thumbs::unregister(root, machine) { failure.get_or_insert(error); }
    }
    if s.legacy { migration::cleanup(root)?; }
    if let Some(error) = failure { Err(error) } else { Ok(()) }
}
fn association(ext: &str) -> String {
    let mut buffer = [0u16; 32768]; let mut count = buffer.len() as u32;
    let result = unsafe { AssocQueryStringW(ASSOCF_NONE, ASSOCSTR_PROGID, PCWSTR(wide(ext).as_ptr()),
        None, Some(PWSTR(buffer.as_mut_ptr())), &mut count) };
    if result.is_err() { return String::new(); }
    String::from_utf16_lossy(&buffer[..buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len())])
}
fn legacy_default(ext: &str) -> Result<Option<String>, String> {
    let mut buffer = [0u16; 32768]; let mut bytes = size_of_val(&buffer) as u32;
    let result = unsafe { RegGetValueW(HKEY_CURRENT_USER, PCWSTR(wide(&format!("Software\\Classes\\{ext}")).as_ptr()),
        None, RRF_RT_REG_SZ, None, Some(buffer.as_mut_ptr().cast()), Some(&mut bytes)) };
    if result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND { return Ok(None); }
    result.ok().map_err(|_| "無法備份原預設關聯")?;
    Ok(Some(String::from_utf16_lossy(&buffer[..buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len())])))
}
fn backup_path(s: &Suite) -> Option<String> {
    let mut buffer = [0u16; 32768]; let mut bytes = size_of_val(&buffer) as u32;
    let result = unsafe { RegGetValueW(HKEY_CURRENT_USER, PCWSTR(wide(s.key).as_ptr()), w!("DefaultsBackup"),
        RRF_RT_REG_SZ, None, Some(buffer.as_mut_ptr().cast()), Some(&mut bytes)) };
    result.is_ok().then(|| {
        let file = String::from_utf16_lossy(&buffer[..buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len())]);
        migration::backup_file(Path::new(&file)).to_string_lossy().into_owned()
    })
}
fn defaults_initialized(s: &Suite) -> windows::core::Result<bool> {
    let mut text = [0u16; 16]; let mut bytes = size_of_val(&text) as u32;
    let result = unsafe { RegGetValueW(HKEY_CURRENT_USER, PCWSTR(wide(s.key).as_ptr()),
        PCWSTR(wide(INITIALIZED_VALUE).as_ptr()), RRF_RT_REG_SZ, None, Some(text.as_mut_ptr().cast()), Some(&mut bytes)) };
    if result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND { return Ok(false); }
    result.ok()?;
    Ok(String::from_utf16_lossy(&text[..text.iter().position(|&v| v == 0).unwrap_or(text.len())]) == "1")
}
fn extensions(s: &Suite) -> Vec<(String, String)> {
    (s.formats)().as_object().unwrap().iter().flat_map(|(kind, formats)| {
        formats.as_array().unwrap().iter().map(move |ext| (format!(".{}", ext.as_str().unwrap()), format!("{}{kind}", s.prefix)))
    }).collect()
}
fn initialize_with(
    initialized: bool,
    defaults: impl FnOnce() -> Result<(), String>,
    register: impl FnOnce() -> Result<(), String>,
    mark_initialized: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if initialized { return register(); }
    defaults()?;
    mark_initialized()
}
fn clear_choice(ext: &str) -> Result<(), String> {
    let base = format!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{ext}");
    // 從父鍵刪除，只要求 DELETE；不改 ACL、不停系統服務。
    // Windows 11 25H2 另有 UserChoiceLatest/ProgId；不能只清舊 UserChoice。
    for child in ["UserChoiceLatest\\ProgId", "UserChoiceLatest", "UserChoice"] {
        let result = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, PCWSTR(wide(&format!("{base}\\{child}")).as_ptr())) };
        if result != ERROR_FILE_NOT_FOUND && result != ERROR_PATH_NOT_FOUND {
            result.ok().map_err(|_| "Windows 拒絕變更預設關聯；原設定備份已保留")?;
        }
    }
    Ok(())
}
fn choice_hash(ext: &str, mode: &str, prog: Option<&str>) -> Result<String, String> {
    let mut command = Command::new(engine::runtime().join("axondeck-association.exe"));
    command.args([mode, ext]).creation_flags(0x08000000);
    if let Some(prog) = prog { command.arg(prog); }
    let output = command.output().map_err(|_| "原生關聯工具無法執行")?;
    let hash = String::from_utf8(output.stdout).map_err(|_| "原生關聯工具回應不正確")?;
    let hash = hash.trim();
    if !output.status.success() || hash.len() != 12 || !hash.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)) {
        return Err("此 Windows 版本無法靜默設定預設關聯".into());
    }
    Ok(hash.to_owned())
}
fn set_choice(ext: &str, prog: &str) -> Result<(), String> {
    let classic_hash = choice_hash(ext, "--classic-for", Some(prog))?;
    clear_choice(ext)?;
    let prefix = format!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{ext}");
    let classic = format!("{prefix}\\UserChoice");
    let mut key = HKEY::default();
    unsafe { RegCreateKeyExW(HKEY_CURRENT_USER, PCWSTR(wide(&classic).as_ptr()), None, None, REG_OPTION_NON_VOLATILE,
        KEY_SET_VALUE, None, &mut key, None).ok().map_err(|_| "無法寫入相容關聯")?; }
    // 同一 handle 完成兩個值：Windows 中途套用 ACL 也不需重新開啟鍵。
    let result = (|| {
        let bytes: Vec<_> = wide(prog).into_iter().flat_map(u16::to_le_bytes).collect();
        unsafe { RegSetValueExW(key, w!("ProgId"), None, REG_SZ, Some(&bytes)).ok().map_err(|_| "無法寫入相容關聯")?; }
        let bytes: Vec<_> = wide(&classic_hash).into_iter().flat_map(u16::to_le_bytes).collect();
        unsafe { RegSetValueExW(key, w!("Hash"), None, REG_SZ, Some(&bytes)).ok().map_err(|_| "無法儲存相容關聯")?; }
        let latest = format!("{prefix}\\UserChoiceLatest");
        put(HKEY_CURRENT_USER, &format!("{latest}\\ProgId"), "ProgId", prog).map_err(|_| "無法寫入預設選擇")?;
        put(HKEY_CURRENT_USER, &latest, "Hash", "pending").map_err(|_| "無法寫入預設選擇")?;
        put(HKEY_CURRENT_USER, &latest, "Hash", &choice_hash(ext, "--hash", None)?).map_err(|_| "無法儲存預設選擇")?;
        Ok(())
    })();
    unsafe { let _ = RegCloseKey(key); }
    result
}
fn save_report(folder: &Path, report: &Value) -> Result<(), String> {
    std::fs::write(folder.join("report.json"), serde_json::to_vec_pretty(report).unwrap()).map_err(|_| "無法寫入關聯備份".into())
}
fn backup(s: &Suite) -> Result<(PathBuf, Value), String> {
    let root = migration::data_dir().ok_or("找不到使用者資料夾")?.join(s.backups);
    std::fs::create_dir_all(&root).map_err(|_| "無法建立關聯備份")?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| "系統時間不正確")?.as_millis();
    let folder = root.join(format!("{stamp}-{}", std::process::id()));
    std::fs::create_dir(&folder).map_err(|_| "無法建立關聯備份")?;
    let mut entries = Vec::new();
    for (ext, expected) in extensions(s) {
        entries.push(json!({"extension":ext,"expected":expected,"before":association(&ext),"legacyBefore":legacy_default(&ext)?}));
    }
    let report = json!({"version":1,"player":(s.command)(),"backup":folder,"entries":entries});
    save_report(&folder, &report)?;
    // 指名 System32：裸檔名會先搜應用程式目錄
    let reg = format!("{}\\System32\\reg.exe", std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()));
    let output = Command::new(reg).args(["export", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts"])
        .arg(folder.join("file-exts.reg")).arg("/y").creation_flags(0x08000000).output().map_err(|_| "無法備份 Windows 關聯")?;
    if !output.status.success() { return Err("Windows 關聯備份失敗，未切換預設".into()); }
    Ok((folder, report))
}
pub fn defaults(s: &Suite) -> Result<usize, String> {
    let _lock = DefaultsLock::acquire()?;
    if s.legacy { migration::state(HKEY_CURRENT_USER).map_err(|_| "無法搬移播放器狀態")?; }
    let formats = extensions(s);
    if formats.iter().all(|(ext, prog)| association(ext) == *prog) {
        register(s, false).map_err(|_| "無法登記播放器")?;
        return Ok(formats.len());
    }
    let (folder, mut report) = backup(s)?;
    register(s, false).map_err(|_| "無法登記播放器")?;
    put(HKEY_CURRENT_USER, s.key, "DefaultsBackup", &folder.join("report.json").to_string_lossy())
        .map_err(|_| "無法登記關聯備份")?;
    let entries = report["entries"].as_array_mut().unwrap();
    for entry in entries.iter_mut() {
        let ext = entry["extension"].as_str().unwrap(); let prog = entry["expected"].as_str().unwrap();
        let result = put(HKEY_CURRENT_USER, &format!("Software\\Classes\\{ext}"), "", prog)
            .map_err(|_| "無法寫入預設關聯".to_owned()).and_then(|_| set_choice(ext, prog));
        if let Err(error) = result { entry["error"] = json!(error); }
    }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST | SHCNF_FLUSH, None, None); }
    // 跨分鐘或系統同時刷新可使一次寫入失效；只補一次，仍失敗就完整還原。
    for entry in entries.iter_mut() {
        let ext = entry["extension"].as_str().unwrap(); let prog = entry["expected"].as_str().unwrap();
        if association(ext) != prog {
            let result = set_choice(ext, prog);
            entry["retried"] = json!(true);
            if let Err(error) = result { entry["error"] = json!(error); }
            else { entry.as_object_mut().unwrap().remove("error"); }
        }
    }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST | SHCNF_FLUSH, None, None); }
    let mut matched = 0;
    for entry in entries.iter_mut() {
        entry["after"] = json!(association(entry["extension"].as_str().unwrap()));
        if entry["after"] == entry["expected"] { matched += 1; }
    }
    let total = entries.len(); report["matched"] = json!(matched); save_report(&folder, &report)?;
    if matched != total {
        let restored = restore_report(s, &folder.join("report.json"), true);
        return Err(if restored.is_ok() { "預設切換未完全生效，已還原並保留備份" } else { "預設切換未完全生效，還原失敗；原設定備份已保留" }.into());
    }
    Ok(matched)
}
/// 首次安裝替使用者套用有備份的預設；成功後只重新登記，不再覆蓋後來的選擇。
pub fn initialize(s: &Suite) -> Result<(), String> {
    let _lock = DefaultsLock::acquire()?;
    if s.legacy { migration::state(HKEY_CURRENT_USER).map_err(|_| "無法搬移播放器狀態")?; }
    let initialized = defaults_initialized(s).map_err(|_| "無法讀取初始化狀態")?;
    initialize_with(
        initialized,
        || defaults(s).map(|_| ()),
        || register(s, false).map_err(|_| "無法登記播放器".into()),
        || put(HKEY_CURRENT_USER, s.key, INITIALIZED_VALUE, "1")
            .map_err(|_| "無法儲存初始化狀態".into()),
    )?;
    adopt_from_media(s)
}
/// 從媒體移交給編輯器的格式（.ts）：還是我們當初設的媒體預設才改，使用者自己選了別的程式就不碰。
fn adopt_from_media(s: &Suite) -> Result<(), String> {
    if s.legacy { return Ok(()); }
    let mut changed = false;
    for (ext, prog) in extensions(s) {
        if !MEDIA.retired.contains(&ext.as_str()) || !association(&ext).starts_with(MEDIA.prefix) { continue; }
        put(HKEY_CURRENT_USER, &format!("Software\\Classes\\{ext}"), "", &prog).map_err(|_| "無法寫入預設關聯")?;
        set_choice(&ext, &prog)?;
        changed = true;
    }
    if changed { unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST | SHCNF_FLUSH, None, None); } }
    Ok(())
}
pub fn restore_defaults(s: &Suite, file: &Path) -> Result<usize, String> {
    let _lock = DefaultsLock::acquire()?;
    restore_report(s, &migration::backup_file(file), false)
}
fn restore_report(s: &Suite, file: &Path, rollback: bool) -> Result<usize, String> {
    if std::fs::metadata(file).map_err(|_| "找不到關聯備份")?.len() > 2 * 1024 * 1024 { return Err("關聯備份過大".into()); }
    let bytes = std::fs::read(file).map_err(|_| "無法讀取關聯備份")?;
    let report: Value = serde_json::from_slice(&bytes).map_err(|_| "關聯備份格式不正確")?;
    let entries = report["entries"].as_array().ok_or("關聯備份格式不正確")?;
    let allowed = extensions(s);
    let mut seen = std::collections::HashSet::new();
    if report["version"] != 1 { return Err("關聯備份版本不正確".into()); }
    // 格式清單會增減（例如 .ts 從媒體移給編輯器）：舊備份少了新格式照常還原，已移交的略過
    let entries: Vec<&Value> = entries.iter()
        .filter(|entry| !entry["extension"].as_str().is_some_and(|ext| s.retired.contains(&ext))).collect();
    for entry in entries.iter() {
        let ext = entry["extension"].as_str().ok_or("關聯備份格式不正確")?;
        let before = entry["before"].as_str().ok_or("關聯備份格式不正確")?;
        let legacy = &entry["legacyBefore"];
        if !allowed.iter().any(|(e,p)| e == ext && entry["expected"] == *p) || !seen.insert(ext)
            || before.len() > 255 || !before.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || (!legacy.is_null() && !legacy.as_str().is_some_and(|v| v.len() <= 32767 && !v.contains('\0'))) { return Err("關聯備份內容不合法".into()); }
    }
    let mut restored = Vec::new();
    let mut failed = false;
    for entry in entries {
        let ext = entry["extension"].as_str().unwrap(); let before = entry["before"].as_str().unwrap();
        // 使用者後來自己選了別的程式就保留，不蓋掉新選擇。
        if association(ext) != entry["expected"].as_str().unwrap() && (!rollback || legacy_default(ext)?.as_deref() != entry["expected"].as_str()) { continue; }
        let result = (|| {
            if let Some(prog) = entry["legacyBefore"].as_str() {
                put(HKEY_CURRENT_USER, &format!("Software\\Classes\\{ext}"), "", prog).map_err(|_| "無法還原預設關聯")?;
            } else { delete_legacy(ext)?; }
            set_choice(ext, if before.is_empty() { "Unknown" } else { before })
        })();
        if result.is_err() { failed = true; } else { restored.push((ext, before)); }
    }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST | SHCNF_FLUSH, None, None); }
    for (ext, before) in &restored {
        let current = association(ext);
        if current != *before && !((current.is_empty() || current == "Unknown") && (before.is_empty() || *before == "Unknown")) {
            return Err("部分預設關聯未還原，原設定備份已保留".into());
        }
    }
    if failed { return Err("部分預設關聯未還原，原設定備份已保留".into()); }
    Ok(restored.len())
}
fn delete_legacy(ext: &str) -> Result<(), String> {
    let mut key = HKEY::default();
    unsafe {
        let opened = RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(wide(&format!("Software\\Classes\\{ext}")).as_ptr()), None, KEY_SET_VALUE, &mut key);
        if opened == ERROR_FILE_NOT_FOUND { return Ok(()); }
        opened.ok().map_err(|_| "無法還原預設關聯")?;
        let result = RegDeleteValueW(key, w!("")); let _ = RegCloseKey(key);
        if result == ERROR_FILE_NOT_FOUND { return Ok(()); }
        result.ok().map_err(|_| "無法還原預設關聯".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn defaults_lock_serializes_threads_and_is_reentrant() {
        let name=wide(&format!("Local\\AxonDeckMediaDefaults-Test-{}",std::process::id()));
        let first=DefaultsLock::named(&name).unwrap();
        drop(DefaultsLock::named(&name).unwrap());
        let (send,receive)=std::sync::mpsc::channel();
        let thread=std::thread::spawn(move || {
            send.send(false).unwrap();
            let _lock=DefaultsLock::named(&name).unwrap(); send.send(true).unwrap();
        });
        assert!(!receive.recv().unwrap());
        assert!(receive.recv_timeout(std::time::Duration::from_millis(50)).is_err());
        drop(first);
        assert!(receive.recv_timeout(std::time::Duration::from_secs(2)).unwrap());
        thread.join().unwrap();
    }
    #[test]
    fn initialization_failure_can_retry_without_setting_marker() {
        let mut initialized = false;
        let mut default_calls = 0;
        let mut mark_calls = 0;
        let first = initialize_with(
            initialized,
            || { default_calls += 1; Err("mock failure".into()) },
            || panic!("first initialization must apply defaults"),
            || { mark_calls += 1; initialized = true; Ok(()) },
        );
        assert!(first.is_err());
        assert!(!initialized);
        assert_eq!((default_calls, mark_calls), (1, 0));

        initialize_with(
            initialized,
            || { default_calls += 1; Ok(()) },
            || panic!("uninitialized retry must apply defaults"),
            || { mark_calls += 1; initialized = true; Ok(()) },
        ).unwrap();
        assert!(initialized);
        assert_eq!((default_calls, mark_calls), (2, 1));
    }

    #[test]
    fn initialized_choice_only_registers_without_reapplying_defaults() {
        let mut register_calls = 0;
        let mut mark_calls = 0;
        initialize_with(
            true,
            || panic!("a later install must preserve the user's choice"),
            || { register_calls += 1; Ok(()) },
            || { mark_calls += 1; Ok(()) },
        ).unwrap();
        assert_eq!((register_calls, mark_calls), (1, 0));
    }

    #[test]
    fn media_and_editor_never_claim_the_same_extension() {
        let media: std::collections::HashSet<_> = extensions(&MEDIA).into_iter().map(|(ext, _)| ext).collect();
        let editor = extensions(&EDITOR);
        assert!(!editor.is_empty());
        for (ext, _) in editor { assert!(!media.contains(&ext), "{ext} 同時被媒體與編輯器接管"); }
    }
    #[test]
    fn open_with_only_formats_never_become_defaults() {
        let defaults: std::collections::HashSet<_> = extensions(&MEDIA).into_iter().chain(extensions(&EDITOR)).map(|(ext, _)| ext).collect();
        let only: Vec<_> = EDITOR.all_kinds().filter(|(kind, _)| !editor_formats().as_object().unwrap().contains_key(*kind))
            .flat_map(|(_, list)| list.as_array().unwrap().iter().map(|ext| format!(".{}", ext.as_str().unwrap()))).collect();
        assert!(only.contains(&".html".to_owned()) && only.contains(&".csv".to_owned()));
        for ext in only { assert!(!defaults.contains(&ext), "{ext} 只該出現在開啟方式，不可被設成預設"); }
    }
    #[test]
    fn retired_media_extensions_moved_to_editor() {
        for ext in MEDIA.retired {
            assert!(!extensions(&MEDIA).iter().any(|(e, _)| e == ext), "{ext} 已移交，媒體不可再接管");
            assert!(extensions(&EDITOR).iter().any(|(e, _)| e == ext), "{ext} 移交後要由編輯器接管");
        }
    }
    #[test]
    fn invalid_backup_cannot_change_associations() {
        let formats = extensions(&MEDIA);
        let before: Vec<_> = formats.iter().map(|(ext, _)| association(ext)).collect();
        let mut entries: Vec<_> = formats.iter().map(|(ext, prog)| json!({"extension":ext,"expected":prog,"before":"Unknown","legacyBefore":null})).collect();
        entries.last_mut().unwrap()["extension"] = json!(".txt");
        let file = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("target/invalid-media-backup-{}.json", std::process::id()));
        std::fs::write(&file, serde_json::to_vec(&json!({"version":1,"entries":entries})).unwrap()).unwrap();
        let result = restore_defaults(&MEDIA, &file);
        std::fs::remove_file(file).unwrap();
        assert!(result.is_err());
        let after: Vec<_> = formats.iter().map(|(ext, _)| association(ext)).collect();
        assert_eq!(before, after);
    }
}
