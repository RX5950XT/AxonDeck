'use strict'

/**
 * 使用時長服務：導入 Tai 資料、前景計時、瀏覽器外掛 WebSocket。
 * 關視窗縮到系統匣時仍繼續記。
 */

const { createObserver } = require('./observer')
const { createWebServer } = require('./webserver')
const fs = require('fs')
const path = require('path')
const dbMod = require('./db')
const write = require('./write')
const stats = require('./stats')
const insight = require('./insight')
const { createAppIcons } = require('./app-icons')
const csv = require('./csv')
const {
  isIgnoredName, isSystemPath, IDLE_SLEEP_MS, sanitizeWebNotify, friendlyName
} = require('./util')

const FLUSH_EVERY = 60
const RETRY_MS = 15_000
const MAX_PENDING_WEB = 500

/**
 * @param {{ userDataPath: string, Database?: Function, sourceDir?: string, now?: () => Date, port?: number }} deps
 */
function createScreentimeService(deps = {}) {
  const userDataPath = deps.userDataPath
  /** 測試 vm 沙盒沒有 process 時維持原本 Windows 行為 */
  const hostPlatform = deps.platform || ((typeof process === 'object' && process) ? process.platform : 'win32')
  const nowFn = deps.now || (() => new Date())
  let db = null
  const appIcons = createAppIcons({ getFileIcon: deps.getFileIcon })
  let importInfo = { imported: false, reason: 'idle', dest: '', source: '' }
  let webEnabled = true
  let sleepWatch = true

  let activeName = ''
  let activePath = ''
  let activeSeconds = 0
  let activeStarted = null
  let sleeping = false
  // ponytail: 暫時鎖檔只在本次執行期間重試；跨重啟恢復需持久化待寫紀錄。
  let pendingApps = []
  // 網頁時長同理；外掛每幾秒就送一筆，鎖檔久了要有上限（丟最舊的）
  let pendingWeb = []

  const observer = createObserver({ onTick: handleTick, spawnFn: deps.spawnFn })
  // Linux：X11 xprop／Wayland 各家合成器的前景 PID（observer-linux.js）；Windows 不載入
  // Windows 與 macOS 用 observer.js（macOS 內部分流到 observer-darwin.js）；Linux 用自己的 observer
  const nativeObserver = hostPlatform === 'win32' || hostPlatform === 'darwin'
  const linuxObserver = hostPlatform === 'linux'
    ? (deps.linuxObserver || require('./observer-linux').createLinuxObserver)({ onTick: handleTick })
    : null
  const web = createWebServer({
    onNotify: handleWeb,
    port: deps.port,
    host: deps.host
  })
  let retryTimer = null
  let running = false
  let generation = 0

  function handleTick(info) {
    if (!db) return
    if (sleepWatch && info.idleMs >= IDLE_SLEEP_MS) {
      if (!sleeping) flushApp()
      sleeping = true
      return
    }
    sleeping = false
    const name = String(info.name || '')
    if (isIgnoredName(name) || isSystemPath(info.path)) {
      if (activeName) flushApp()
      return
    }
    if (name !== activeName) {
      flushApp()
      activeName = name
      activePath = info.path || ''
      activeSeconds = 0
      activeStarted = nowFn()
    }
    activeSeconds += info.seconds || 1 // Mac 不是每秒一次，會帶實際隔了幾秒
    if (activeSeconds >= FLUSH_EVERY) flushApp(true)
  }

  function flushApp(keep) {
    if (db && activeName && activeSeconds > 0 && activeStarted) {
      pendingApps.push([activeName, Math.round(activeSeconds), activeStarted, activePath])
    }
    if (keep && activeName) {
      activeSeconds = 0
      activeStarted = nowFn()
    } else {
      activeName = ''
      activePath = ''
      activeSeconds = 0
      activeStarted = null
    }
    let saved = 0
    try {
      for (const record of pendingApps) {
        write.updateAppDuration(db, ...record)
        saved++
      }
    } catch {
      console.warn('[screentime] 應用時長尚未寫入，保留並稍後重試')
    } finally {
      if (saved) pendingApps = pendingApps.slice(saved)
    }
    // 沒有新的網頁事件進來時，網頁那份也跟著應用時長的節奏重試
    flushWeb()
  }

  function handleWeb(rec) {
    if (!db || !webEnabled || !rec) return
    pendingWeb.push(rec)
    if (pendingWeb.length > MAX_PENDING_WEB) pendingWeb = pendingWeb.slice(-MAX_PENDING_WEB)
    flushWeb()
  }

  function flushWeb() {
    if (!db || !pendingWeb.length) return
    let saved = 0
    try {
      for (const record of pendingWeb) {
        write.addUrlBrowseTime(db, record)
        saved++
      }
    } catch (error) {
      // 只有鎖檔值得重試；其他錯誤重試也一樣，丟掉那一筆免得整條佇列卡死
      const locked = error?.errcode === 5 || error?.errcode === 6 || /locked|busy/i.test(String(error?.message))
      if (locked) console.warn('[screentime] 網頁時長尚未寫入，保留並稍後重試')
      else saved++
    } finally {
      if (saved) pendingWeb = pendingWeb.slice(saved)
    }
  }

  function applyConfig() {
    const cfg = dbMod.readAppConfig(dbMod.destDir(userDataPath))
    webEnabled = cfg?.General?.IsWebEnabled !== false
    sleepWatch = cfg?.Behavior?.IsSleepWatch !== false
  }

  function startWeb() {
    if (!running || !webEnabled) return
    const requestGeneration = generation
    web.start().then((res) => {
      if (res.ok || !running || requestGeneration !== generation) return
      retryTimer = setTimeout(() => {
        retryTimer = null
        startWeb()
      }, RETRY_MS)
    })
  }

  function start() {
    if (!userDataPath || running) return status()
    importInfo = dbMod.ensureImported(userDataPath, {
      sourceDir: deps.sourceDir,
      Database: deps.Database,
      import: deps.import
    })
    if (!db) db = dbMod.openDb(userDataPath, { Database: deps.Database })
    try { require('./categories').backfill(db) } catch { /* 舊庫缺欄位就下次再說 */ }
    try {
      const dest = dbMod.destDir(userDataPath)
      require('./categories').lookupUnclassified(db, {
        cacheFile: path.join(dest, 'lookup-cache.json')
      }).catch(() => {})
    } catch { /* 沒網路就下次再說 */ }
    applyConfig()
    running = true
    generation++
    if (nativeObserver) observer.start()
    else if (linuxObserver) linuxObserver.start()
    startWeb()
    watchPower()
    return status()
  }

  function watchPower() {
    try {
      const { powerMonitor } = require('electron')
      if (!powerMonitor || powerMonitor._screentimeBound) return
      powerMonitor._screentimeBound = true
      powerMonitor.on('suspend', () => flushApp())
      powerMonitor.on('lock-screen', () => flushApp())
      powerMonitor.on('resume', () => { sleeping = false })
      powerMonitor.on('unlock-screen', () => { sleeping = false })
    } catch { /* 單元測試沒有 electron */ }
  }

  function stop() {
    running = false
    generation++
    flushApp()
    observer.stop()
    if (linuxObserver) linuxObserver.stop()
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    return web.stop()
  }

  async function shutdown() {
    await stop()
    dbMod.closeDb(db)
    db = null
  }

  function status() {
    // Linux：偵測完才知道支不支援（偵測中先當支援、recording=false）
    const linuxSupport = linuxObserver ? linuxObserver.support : null
    const supported = nativeObserver || Boolean(linuxSupport && linuxSupport.supported !== false)
    const watching = nativeObserver ? observer.running : Boolean(linuxObserver && linuxObserver.running)
    return {
      supported,
      note: supported ? '' : (linuxSupport?.note || '此平台尚未支援前景視窗時長觀測（使用時長圖表不會自動累積）。'),
      observerBackend: linuxSupport?.backend || '',
      webEnabled,
      recording: supported && watching,
      observer: supported && watching,
      webListening: web.listening,
      webClients: web.clients,
      webError: web.lastError,
      imported: importInfo.imported,
      importReason: importInfo.reason,
      source: importInfo.source || '',
      dest: importInfo.dest || dbMod.destDir(userDataPath || ''),
      active: activeName || '',
      activeLabel: activeName ? friendlyName({ name: activeName }) : '',
      sleeping
    }
  }

  function getStats(q) {
    if (!db) return { kind: 'app', list: [], series: [], cards: emptyCards(), labels: [] }
    return stats.queryStats(db, q || {})
  }

  /** 使用時長頁整頁的資料（任意一段日期） @param {{ kind: 'app'|'web', from: string, to: string }} q */
  function getInsight(q) {
    if (!db) return null
    return insight.queryInsight(db, q)
  }

  /** 應用圖示。只收資料庫裡的編號，執行檔路徑不出 main @param {number[]} ids @returns {Promise<Record<number, string>>} */
  async function getIcons(ids) {
    if (!db || !ids.length) return {}
    const rows = db.prepare(`SELECT ID AS id, File AS file, IconFile AS icon FROM AppModels WHERE ID IN (${ids.map(() => '?').join(',')})`).all(...ids)
    const found = await Promise.all(rows.map((row) => appIcons.read(row, dbMod.destDir(userDataPath))))
    return Object.fromEntries(rows.map((row, i) => [row.id, found[i]]))
  }

  function getDrill(q) {
    if (!db) return []
    return stats.queryDrill(db, q || {})
  }

  /**
   * 匯出目前範圍的 CSV。路徑由系統存檔對話框決定，測試可傳 writeTo。
   * @param {{ kind: string, from: string, to: string }} q
   * @param {{ writeTo?: string }} [opts]
   */
  async function exportCsv(q, opts = {}) {
    if (!db) db = dbMod.openDb(userDataPath, { Database: deps.Database })
    const table = stats.queryExport(db, q)
    const body = `\uFEFF${csv.toCsv(table.headers, table.rows)}`
    const days = q.from === q.to ? q.from : `${q.from}～${q.to}`
    const suggested = `使用時長-${table.kind === 'web' ? '網站' : '應用'}-${days}.csv`
    let out = typeof opts.writeTo === 'string' ? opts.writeTo : ''
    if (!out) {
      const { dialog, BrowserWindow } = require('electron')
      const win = BrowserWindow.getFocusedWindow()
      const result = await dialog.showSaveDialog(win || undefined, {
        title: '匯出使用時長',
        defaultPath: suggested,
        filters: [{ name: 'CSV', extensions: ['csv'] }]
      })
      if (result.canceled || !result.filePath) return { saved: false }
      out = result.filePath
    }
    if (!/\.csv$/i.test(out)) {
      const err = new Error('not csv')
      err.code = 'SCREENTIME_EXPORT'
      err.userMessage = '請存成 .csv 檔'
      throw err
    }
    fs.writeFileSync(out, body, 'utf8')
    return { saved: true, fileName: path.basename(out), rows: table.rows.length }
  }

  /** 資料夾路徑；renderer 用 App 的「檔案」頁開，不叫系統檔案總管 */
  function openFolder() {
    const dir = dbMod.destDir(userDataPath)
    fs.mkdirSync(dir, { recursive: true })
    return { dir }
  }

  function emptyCards() {
    return {
      totalTime: 0, totalLabel: '0 秒', count: 0,
      longestName: '—', longestTime: 0, longestLabel: '—'
    }
  }

  /** 測試用：直接寫一筆，不經前景／外掛 */
  function recordApp(name, duration, startTime, filePath) {
    if (!db) db = dbMod.openDb(userDataPath, { Database: deps.Database })
    return write.updateAppDuration(db, name, duration, startTime, filePath)
  }

  function recordWeb(raw) {
    if (!db) db = dbMod.openDb(userDataPath, { Database: deps.Database })
    const rec = sanitizeWebNotify(raw) || raw
    return write.addUrlBrowseTime(db, rec)
  }

  function currentForeground() {
    return { name: activeName || '', path: activePath || '' }
  }

  return {
    start, stop, shutdown, status,
    stats: getStats, insight: getInsight, icons: getIcons, drill: getDrill, exportCsv, openFolder,
    recordApp, recordWeb, handleWeb, handleTick, currentForeground
  }
}

module.exports = { createScreentimeService }
