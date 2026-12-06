'use strict'

/**
 * 應用程式內自動更新（electron-updater + GitHub Releases）。
 * 安裝檔下載會經 `update-mirrors.js` 先走代理（GitHub CDN 在 APAC 會限速到幾十 KB/s）。
 *
 * 為什麼不是 Electron 內建的 autoUpdater：內建那顆在 Windows 上只吃 Squirrel.Windows，
 * 我們打的是 NSIS。electron-updater 讀的是 electron-builder 產出的 `latest.yml`
 * （sha512 在裡面，下載完會自己驗），所以**發行時 latest.yml 一定要跟 .exe 一起上傳**。
 *
 * 另一個坑：`autoInstallOnAppQuit` 在這個 App 上**沒有作用**——它掛的是 `app.once('quit')`，
 * 而我們的 `before-quit` 收完子程序是走 `app.exit(0)`（不發 quit 事件）。
 * 所以「結束時順便裝好」改由 main.js 在 exit 前呼叫 `installOnQuit()`。
 */

const { app } = require('electron')
const { downloadWithFallback } = require('./update-mirrors')

/** @typedef {'idle'|'checking'|'available'|'downloading'|'downloaded'|'none'|'error'|'unsupported'} UpdateState */

/** @type {import('electron-updater').AppUpdater | null} */
let updater = null
/** @type {(status: object) => void} */
let notify = () => {}
/** 自動下載開關（設定頁的「自動更新」） */
let autoEnabled = true

const state = {
  /** @type {UpdateState} */ state: app.isPackaged ? 'idle' : 'unsupported',
  version: '',
  percent: 0,
  message: app.isPackaged ? '' : '開發模式不檢查更新（只有安裝版才會自動更新）。'
}

function emit(patch) {
  Object.assign(state, patch)
  notify(status())
}

/**
 * macOS 沒有 Apple Developer ID 簽章（ad-hoc 或沒簽）時不能自動安裝：Squirrel.Mac 要新版簽章符合舊版的
 * designated requirement，ad-hoc 的要求綁死這一版的 cdhash，下載完一定驗證失敗。
 * 這種版本改成「發現新版 → 按鈕直接在瀏覽器下載對應架構的 DMG」。
 */
let macManual = null
function isMacManualUpdate() {
  if (macManual !== null) return macManual
  macManual = false
  if (process.platform !== 'darwin' || !app.isPackaged) return macManual
  const bundle = require('path').resolve(process.execPath, '..', '..', '..')
  const r = require('child_process').spawnSync('/usr/bin/codesign', ['-dv', bundle], { encoding: 'utf8', timeout: 10000 })
  macManual = !/Authority=Developer ID Application/.test(`${r.stderr || ''}${r.stdout || ''}`)
  return macManual
}

function macDmgUrl(version) {
  return `https://github.com/RX5950XT/AxonDeck/releases/download/v${version}/AxonDeck-${version}-${process.arch}.dmg`
}

/** @returns {{state: UpdateState, version: string, percent: number, message: string, currentVersion: string, autoUpdate: boolean}} */
function status() {
  return { ...state, currentVersion: app.getVersion(), autoUpdate: autoEnabled }
}

function get() {
  if (updater) return updater
  // 改名前的下載快取（裡面躺著一份 400MB 的舊安裝檔），新名字的快取不會再用到它
  if (app.isPackaged && process.env.LOCALAPPDATA) {
    require('fs').rm(require('path').join(process.env.LOCALAPPDATA, 'voiceink-updater'), { recursive: true, force: true }, () => {})
  }
  if (app.isPackaged && process.platform === 'darwin') {
    const cacheDir = require('path').join(require('os').homedir(), 'Library', 'Caches', 'voiceink-updater')
    require('fs').rm(cacheDir, { recursive: true, force: true }, () => {})
  }
  const { autoUpdater } = require('electron-updater')
  autoUpdater.autoDownload = autoEnabled && !isMacManualUpdate()
  // 差分下載在這個 App 上是**反向優化**，一定要關（實測 v1.22.0 → v1.23.0）：
  // blockmap 把 406MB 的安裝檔切成 2 萬塊，比對後仍有 1963 段要下載（220MB），
  // 而 electron-updater 在 GitHub 上走的是「一段一個 HTTP request、完全序列」那條
  // （GitHub 不支援 multipart range，`providerFactory` 寫死 isUseMultipleRangeRequest: false），
  // 還每 100 段強制 sleep 1 秒。實測每段 115KB 的 range 請求 506ms ＝ 約 17 分鐘，
  // 而整包 406MB 單連線 14MB/s 只要 28 秒。省下的 185MB 流量換來 36 倍的時間，
  // 這就是「設定頁更新很慢」的根因。
  autoUpdater.disableDifferentialDownload = true
  // 交給 main.js 的 before-quit 處理（見檔頭）
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.on('checking-for-update', () => emit({ state: 'checking', message: '正在檢查更新…', percent: 0 }))
  autoUpdater.on('update-available', (info) => emit(isMacManualUpdate() ? {
    state: 'available',
    version: info?.version || '',
    percent: 0,
    message: `發現新版本 v${info?.version}，按「下載更新」用瀏覽器下載 DMG，打開後把 AxonDeck 拖進「應用程式」覆蓋舊版。`
  } : {
    state: autoEnabled ? 'downloading' : 'available',
    version: info?.version || '',
    percent: 0,
    message: autoEnabled ? `發現新版本 v${info?.version}，開始下載…` : `發現新版本 v${info?.version}，按「下載更新」開始下載。`
  }))
  autoUpdater.on('update-not-available', () => emit({ state: 'none', percent: 0, message: '已經是最新版本。' }))
  autoUpdater.on('download-progress', (p) => emit({
    state: 'downloading',
    percent: Math.round(p?.percent || 0),
    message: `下載中 ${Math.round(p?.percent || 0)}%`
  }))
  autoUpdater.on('update-downloaded', (info) => emit({
    state: 'downloaded',
    version: info?.version || state.version,
    percent: 100,
    message: `v${info?.version || state.version} 已下載完成，重新啟動即可完成安裝。`
  }))
  autoUpdater.on('error', (err) => {
    console.error('[updater] update failed')
    const wasDownloading = state.state === 'downloading'
    emit({
      state: 'error',
      percent: 0,
      message: wasDownloading
        ? '下載更新失敗，請稍後再按「檢查更新」重試。'
        : '檢查更新失敗（無法連線到 GitHub，或這個版本沒有附帶更新資訊）。'
    })
  })
  downloadWithFallback(autoUpdater.httpExecutor)
  updater = autoUpdater
  return updater
}

/**
 * @param {{autoUpdate: boolean, onStatus: (s: object) => void}} opts
 */
function configure({ autoUpdate, onStatus }) {
  autoEnabled = autoUpdate !== false
  if (typeof onStatus === 'function') notify = onStatus
  if (updater) updater.autoDownload = autoEnabled && !isMacManualUpdate()
}

/** 預覽可能不附更新設定；明確回報不支援，避免按鈕毫無反應。 */
function hasUpdateConfig() {
  try {
    const fs = require('fs')
    const path = require('path')
    return fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))
  } catch {
    return false
  }
}

/** 手動按「檢查更新」；autoDownload 開著的話會直接接著下載；手動模式已發現新版時這顆鈕就是「下載更新」 */
async function check() {
  if (!app.isPackaged) return status()
  // 連點：第二下進來時已在下載／檢查，再檢查一次失敗會把進行中的下載蓋成 error
  if (state.state === 'downloading' || state.state === 'checking') return status()
  if (state.state === 'available' && updater && isMacManualUpdate()) {
    await require('electron').shell.openExternal(macDmgUrl(state.version))
    return status()
  }
  if (state.state === 'available' && updater) {
    emit({ state: 'downloading', percent: 0, message: `開始下載 v${state.version}…` })
    updater.downloadUpdate().catch(() => {}) // 失敗由 'error' 事件回報
    return status()
  }
  if (!hasUpdateConfig()) {
    emit({ state: 'unsupported', percent: 0, message: '此預覽版未附更新資訊。' })
    return status()
  }
  try {
    await get().checkForUpdates()
  } catch (err) {
    console.error('[updater] check failed')
    emit({ state: 'error', percent: 0, message: '檢查更新失敗（無法連線到 GitHub，或這個版本沒有附帶更新資訊）。' })
  }
  return status()
}

/** 開機後靜靜看一次（失敗不吵使用者） */
function checkQuietly() {
  if (!app.isPackaged || !autoEnabled || !hasUpdateConfig()) return
  check().catch(() => {})
}

/**
 * 「重新啟動並安裝」：**顯示安裝進度**，裝完自己開起來（`build/installer.nsh` 的 customFinishPage）。
 *
 * 不可以改回靜默（`/S`）：App 一關就兩三分鐘什麼都看不到，實測使用者以為壞了去重開機，
 * 安裝被打斷在「舊版已刪、新版只解一半」，App 整個消失。
 */
function quitAndInstall() {
  if (!app.isPackaged || state.state !== 'downloaded') return false
  get().quitAndInstall(false, true)
  return true
}

/**
 * 結束前順手把已下載的更新裝起來（同步，只能在 before-quit 的最後一步呼叫）。
 * 已經走過 quitAndInstall 的話 electron-updater 自己會擋掉重複安裝。
 *
 * `sessionEnding`＝Windows 正在關機／重新開機／登出：這時開安裝程式一定會被砍在半路
 * （舊版刪光、新版沒裝完），留到下次正常結束或按「重新啟動並安裝」再裝。
 * @param {boolean} [sessionEnding]
 */
function installOnQuit(sessionEnding = false) {
  if (sessionEnding) return false
  if (!app.isPackaged || !autoEnabled || state.state !== 'downloaded' || !updater) return false
  try {
    return updater.install(true, false)
  } catch (err) {
    console.error('[updater] install on quit failed')
    return false
  }
}

module.exports = { configure, check, checkQuietly, quitAndInstall, installOnQuit, status, isMacManualUpdate }
