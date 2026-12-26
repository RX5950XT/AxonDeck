'use strict'

/**
 * 跟 App 主題一致的小彈窗：取代系統的 `dialog.showMessageBox`（它在 Windows 永遠是白底、吃不到主題）。
 *
 * 彈窗是 data: 頁、沙箱、沒有 preload；按鈕把結果寫進 document.title，main 在 page-title-updated 讀（並擋掉不顯示），
 * 不必另開 IPC。（自訂協定會被當外部連結丟給系統；data: 頁也不准改 #hash，兩條都攔不到。）
 */

const fs = require('fs')
const path = require('path')
const { BrowserWindow, screen } = require('electron')
const appTheme = require('./app-theme')

const TITLE_PREFIX = 'axon-prompt:'
const WIDTH = 440
/** 內容的自然高度：先放開 100vh 的限制再量，不然會量到視窗高度 */
const MEASURE = `(() => { const { style } = document.body; style.minHeight = '0'; style.maxHeight = 'none'
  const height = document.body.offsetHeight; style.minHeight = style.maxHeight = ''; return height })()`
const THEMES_CSS = path.join(__dirname, '../renderer/styles/themes.css')

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const CSS = `
* { box-sizing: border-box; margin: 0; }
html { background: var(--surface-solid); }
body { min-height: 100vh; max-height: 100vh; display: flex; flex-direction: column; padding: 18px 22px 20px; border: 1px solid var(--glass-border-strong);
  color: var(--text-primary); font: 14px/1.6 var(--font-sans); user-select: none; }
h1 { flex: none; margin: -18px -22px 0; padding: 18px 22px 8px; font-size: 17px; font-weight: 600; -webkit-app-region: drag; }
p { overflow-wrap: anywhere; }
.detail { min-height: 0; margin-top: 8px; overflow-y: auto; color: var(--text-secondary); font-size: 13px; white-space: pre-wrap; user-select: text; }
label { display: grid; grid-template-columns: 84px 1fr; align-items: center; margin-top: 12px; }
input { height: 34px; padding: 0 10px; border: 1px solid var(--glass-border-strong); border-radius: var(--radius-sm);
  background: var(--surface-subtle); color: var(--text-primary); font: inherit; }
:focus-visible { outline: 2px solid var(--focus-ring-color); outline-offset: 1px; }
.row { flex: none; display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }
button { min-width: 84px; height: 34px; padding: 0 16px; border: 1px solid var(--glass-border-strong); border-radius: var(--radius-control);
  background: var(--surface-subtle); color: var(--text-primary); font: inherit; font-weight: 600; cursor: pointer; }
button:hover { background: var(--surface-hover); }
button.primary { border-color: transparent; background: var(--select-option-selected); color: var(--select-option-selected-text); }
button.primary:hover { filter: brightness(1.06); }
`

/**
 * @param {string} body 已跳脫的 HTML；`<form>` 送出時把每個 `name` 欄位交回來
 * @param {string} theme
 */
function pageHtml(body, theme) {
  return `<!doctype html><html lang="zh-TW" data-theme="${theme}" data-platform="${process.platform}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>AxonDeck</title><style>${fs.readFileSync(THEMES_CSS, 'utf8')}${CSS}</style></head><body>${body}<script>
const go = (msg) => { document.title = ${JSON.stringify(TITLE_PREFIX)} + JSON.stringify(msg) }
document.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); go(Object.fromEntries(new FormData(e.target))) })
document.getElementById('cancel')?.addEventListener('click', () => go(null))
addEventListener('keydown', (e) => { if (e.key === 'Escape') go(null) })
</script></body></html>`
}

/**
 * 開彈窗，等使用者送出或取消
 * @param {Electron.BrowserWindow | null | undefined} parent
 * @param {{ title: string, body: string, icon?: string }} options
 * @returns {Promise<Record<string, string> | null>} 取消或關掉回 null
 */
function openPrompt(parent, { title, body, icon }) {
  const owner = parent && !parent.isDestroyed() ? parent : null
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: WIDTH, height: 200, useContentSize: true, frame: false, resizable: false,
      minimizable: false, maximizable: false, fullscreenable: false, show: false,
      title, icon, parent: owner || undefined, modal: Boolean(owner),
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false }
    })
    appTheme.follow(win)
    let result = null
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    win.on('page-title-updated', (event, next) => {
      event.preventDefault() // 使用者輸入的東西不可以跑到視窗標題上
      if (!next.startsWith(TITLE_PREFIX)) return
      try { result = JSON.parse(next.slice(TITLE_PREFIX.length)) } catch { /* 格式不對當取消 */ }
      win.close()
    })
    // 晚一拍再回報：在 closed 當下動 nativeTheme.themeSource，Electron 會整個崩潰
    win.once('closed', () => setImmediate(resolve, result))
    const html = pageHtml(body, appTheme.current())
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .then(() => win.webContents.executeJavaScript(MEASURE))
      .then((height) => {
        if (win.isDestroyed()) return
        const { workArea } = screen.getDisplayMatching((owner || win).getBounds())
        win.setContentSize(WIDTH, Math.min(Math.ceil(height), Math.round(workArea.height * 0.8)))
        if (!owner) win.center()
        win.show()
      })
      .catch((error) => {
        console.warn('[prompt] 彈窗載入失敗:', error?.message)
        if (!win.isDestroyed()) win.close()
      })
  })
}

/**
 * 告知（只有一顆鈕）或確認（給 cancel 就有兩顆）
 * @param {Electron.BrowserWindow | null | undefined} parent
 * @param {{ title: string, message: string, detail?: string, ok?: string, cancel?: string, safe?: boolean }} options
 *   safe＝一開始停在取消鈕，直接按 Enter 不會答應
 * @returns {Promise<boolean>} 按了 ok 才是 true
 */
async function showMessage(parent, { title, message, detail = '', ok = '知道了', cancel = '', safe = false }) {
  const body = `<form style="display:contents"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
${detail ? `<p class="detail">${escapeHtml(detail)}</p>` : ''}
<div class="row">${cancel ? `<button type="button" id="cancel"${safe ? ' autofocus' : ''}>${escapeHtml(cancel)}</button>` : ''}
<button type="submit" class="primary"${safe ? '' : ' autofocus'}>${escapeHtml(ok)}</button></div></form>`
  return Boolean(await openPrompt(parent, { title, body }))
}

module.exports = { openPrompt, showMessage, pageHtml, escapeHtml }
