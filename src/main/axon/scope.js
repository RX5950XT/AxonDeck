'use strict'

/** 這台電腦有哪些頁與能力（工具說明、提示詞、切頁檢查共用），以及模型給的路徑怎麼讀。 */

const os = require('os')
const path = require('path')
const { fileURLToPath } = require('url')
const { isDarwin, isLinux, isWindows } = require('../platform')

/** 這個平台沒有的頁或區（跟 app.js 的 `initSettingsNav` 一致） */
const HIDDEN_PAGES = isDarwin ? ['studio'] : []

/** 住在設定頁裡、但可以直接切過去的區 */
const SETTINGS_SECTIONS = Object.freeze(['dictation', 'studio', 'hands'])

const NAV_PAGES = Object.freeze([
  'chat', 'axon', 'browser', 'explorer', 'stt', 'translate',
  'speech', 'imagegen', 'sysmon', 'hfmodels', 'settings', ...SETTINGS_SECTIONS
].filter((page) => !HIDDEN_PAGES.includes(page)))

/** 本機生圖（Miroxen）在 macOS 不開放；PDF 翻譯看有沒有能用的 Paddle */
const HAS_MIROXEN = !isDarwin
const HAS_PDF_TRANSLATE = require('../pdf-translate/runtime').SUPPORTED

/** Computer Use 的隱藏桌面：Windows 用 CreateDesktop、Linux 用 Xvfb，macOS 沒有這種東西 */
const HAS_HIDDEN_DESKTOP = !isDarwin
const HIDDEN_DESKTOP = isWindows ? 'Windows CreateDesktop 隱藏桌面' : 'Xvfb 隱藏桌面'
/** 在隱藏桌面開程式時，Linux 才有的眉角：瀏覽器這類程式會把工作丟給已經開著的那一份，Chromium 系沒加參數就不給元件清單 */
const HIDDEN_DESKTOP_TIP = isLinux ? '瀏覽器、編輯器這類已經開著就不會再開一份的程式，args 要加 --user-data-dir 指到暫存資料夾，不然會開到使用者的桌面上；Chrome 與 Electron 做的程式再加 --force-renderer-accessibility 才讀得到元件' : ''
const SHELL = isWindows ? 'PowerShell' : 'bash'

/** 模型給的路徑：認得 `~` 與 `file://`（Pi 內建的 read／write 也認），相對路徑接在 base 後面 */
function resolvePath(base, raw) {
  const clean = String(raw || '').trim()
  if (/^~(?=$|[\\/])/.test(clean)) return path.join(os.homedir(), clean.slice(1))
  if (/^file:\/\//i.test(clean)) return fileURLToPath(clean)
  return path.resolve(base, clean)
}

module.exports = { NAV_PAGES, SETTINGS_SECTIONS, HAS_MIROXEN, HAS_PDF_TRANSLATE, HAS_HIDDEN_DESKTOP, HIDDEN_DESKTOP, HIDDEN_DESKTOP_TIP, SHELL, resolvePath }
