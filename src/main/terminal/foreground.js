'use strict'

/**
 * 讓終端機裡叫出來的 GUI 程式（Claude Code 按 Ctrl+G 開的記事本就是）跳到最前面並置頂。
 *
 * 為什麼不會自己跳：Windows 只准「現在在前景的那個程序」把視窗搶到前面。ConPTY 沒有
 * 視窗，而真正跑 shell 的是 App 外面那個獨立宿主（`terminal/host.js`），兩個都不是前景，
 * 所以記事本開起來只會在工作列閃一下，視窗留在 AxonDeck 後面。
 *
 * 作法：使用者按下 Ctrl+G（PTY 收到的是 `\x07`）時，先記下現在每個有視窗的程序長怎樣，
 * 接下來幾秒裡「多出來的視窗」就把它抬到前面並設成最上層。抬的手法是標準的
 * `AttachThreadInput` ＋ `SetForegroundWindow`——不接上前景執行緒的輸入佇列，
 * 連 PowerShell 自己也搶不到前景。
 *
 * **快照記的是「pid → 視窗代碼＋標題」不是「有哪些 pid」**：Windows 11 的記事本第二次
 * 開檔案時**沿用同一個程序、同一個視窗**，只是多開一個分頁（實測 pid 5380／HWND 394578
 * 兩次完全相同）。只比對 pid 的話，記事本只要開過一次，之後每一次 Ctrl+G 都抬不到——
 * 症狀就是「昨天還會跳，今天又不跳了」。
 *
 * 但「標題變了」對一般程式太寬鬆（瀏覽器切分頁、播影片都在改標題），所以標題這條路
 * 只認 `REUSE_WINDOW` 裡那幾支會重用視窗的編輯器。新程序開新視窗那條路照舊不設限。
 *
 * Windows 跑原生 `axondeck-probe raise-window`（native/axondeck-probe/src/raise.rs），幾毫秒就拍好快照；
 * 沒建置就不抬。macOS 用 JXA（osascript），Linux 見 foreground-linux.js。
 */
const { spawn } = require('child_process')

/** 同一時間只留一個等待中的抬窗器（連按 Ctrl+G 不要疊出一堆） */
let pending = null

/**
 * 會「重用既有視窗」的編輯器程序名（小寫、不含 `.exe`）。
 * 只有這幾支才准用「標題變了」當成新視窗，其餘一律要有新程序。
 */
const REUSE_WINDOW = ['notepad', 'code', 'code - insiders', 'cursor', 'windsurf', 'notepad++', 'sublime_text']

/**
 * 開始盯著「接下來出現的新視窗」，出現就抬到最前面並置頂。
 *
 * 重複呼叫時前一個還在等就直接沿用（不重開一支）。
 * 失敗一律吞掉：抬不動視窗只是不方便，不該讓終端機的輸入報錯。
 *
 * @returns {boolean} 有沒有真的起了一個等待器
 */
const MAC_RAISE_JXA = `
ObjC.import('AppKit');
var ws = $.NSWorkspace.sharedWorkspace;
var reuse = ${JSON.stringify(['TextEdit', 'Visual Studio Code', 'Code', 'Cursor', 'Windsurf', 'Sublime Text', 'Zed'])};
var known = {};
var apps = ws.runningApplications;
for (var i = 0; i < apps.count; i++) {
  var a = apps.objectAtIndex(i);
  known[a.processIdentifier] = true;
}
var end = Date.now() + 8000;
while (Date.now() < end) {
  var cur = ws.runningApplications;
  for (var j = 0; j < cur.count; j++) {
    var app = cur.objectAtIndex(j);
    var pid = app.processIdentifier;
    var name = ObjC.unwrap(app.localizedName) || '';
    if (!known[pid] && app.activationPolicy === $.NSApplicationActivationPolicyRegular) {
      app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
      $.exit(0);
    }
    if (reuse.indexOf(name) >= 0 && app.isActive) {
      app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
      $.exit(0);
    }
  }
  delay(0.15);
}
`

function raiseChildWindow() {
  if (process.platform === 'linux') return raiseChildWindowLinux()
  if (pending && !pending.killed && pending.exitCode === null) return true
  if (process.platform === 'darwin') {
    try {
      // raise-window 只有 Windows 版（probe 在 Mac 上不認得這個指令），Mac 一律走 JXA
      const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_RAISE_JXA], { stdio: 'ignore' })
      child.on('error', () => { pending = null })
      child.on('exit', () => { if (pending === child) pending = null })
      child.unref()
      pending = child
      return true
    } catch {
      pending = null
      return false
    }
  }
  if (process.platform !== 'win32') return false
  try {
    const probe = require('../native-probe').resolveProbeExe()
    if (!probe) return false
    const child = spawn(probe, ['raise-window', REUSE_WINDOW.join(',')], { stdio: 'ignore', windowsHide: true })
    child.on('error', () => { pending = null })
    child.on('exit', () => { if (pending === child) pending = null })
    child.unref()
    pending = child
    return true
  } catch {
    pending = null
    return false
  }
}

/** App 要關了：等在那裡的抬窗器沒必要留 */
function stop() {
  if (pending && pending.exitCode === null) {
    try { pending.kill() } catch { /* 已經結束了 */ }
  }
  pending = null
  linuxPending = null
}


/** @type {Promise<boolean> | null} */
let linuxPending = null

/**
 * Linux：非同步等新視窗再抬到前面。失敗吞掉，不擋終端機輸入。
 * @returns {boolean}
 */
function raiseChildWindowLinux() {
  if (linuxPending) return true
  try {
    const linux = require('./foreground-linux')
    linuxPending = linux.startWaiter({ reuse: REUSE_WINDOW })
      .catch(() => false)
      .finally(() => { linuxPending = null })
    return true
  } catch {
    linuxPending = null
    return false
  }
}

module.exports = { raiseChildWindow, stop, REUSE_WINDOW, raiseChildWindowLinux }
