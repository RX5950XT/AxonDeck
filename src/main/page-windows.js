'use strict'
const { isInternalBrowserUrl } = require('../shared/browser-url.mjs')
const { DEV_URL } = require('./dev-url')

const { BrowserWindow, WebContentsView, webContents } = require('electron')
const fs = require('fs')
const path = require('path')

const indexFile = path.join(__dirname, '../renderer/index.html')
const builtRendererDir = path.join(__dirname, '../../dist/renderer')
const navHtml = fs.readFileSync(indexFile, 'utf8')

/** 打包版優先載入 Vite 預切且壓縮的 `dist/renderer/page-<page>.html`，缺檔時退回單一 index.html */
function resolvePageFile(page) {
  const built = path.join(builtRendererDir, `page-${page}.html`)
  return fs.existsSync(built) ? built : indexFile
}
/** 沒有導覽鈕、只開成獨立視窗的頁：平常住在 AI 頁主區，右鍵才彈出來；關掉就整份收掉，回到主區重開 */
const POPUP_ONLY = new Set(['telegram', 'arena'])
/** 永遠保持在記憶體裡的功能頁（chat 承載終端機、工作區、網頁 AI、Telegram；browser 的分頁網頁不能被回收打斷） */
const KEEP_ALIVE = new Set(['chat', 'browser'])
/** 會放 <webview> 的功能頁 */
const WEBVIEW_PAGES = new Set(['chat', 'browser'])
/** 非活動功能頁隱藏超過這段時間（且無背景工作）就回收 renderer 省記憶體 */
const IDLE_RETIRE_MS = 10 * 60 * 1000
const IDLE_CHECK_MS = 2 * 60 * 1000
/** 藏起來超過這段時間就放掉畫面佔的 VRAM（頁面照常活著）；太短的話來回切頁會一直重畫 */
const RELEASE_FRAME_MS = 60 * 1000
const FRAME_TIMEOUT_MS = 3000
/** 切回放掉畫面的頁時，最多等它畫這麼久再換上來 */
const REPAINT_WAIT_MS = 300
const REPAINTED = 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** 只用 opacity：visibility／display 會讓輸入框失焦、讓終端機重量尺寸 */
const blankCss = (color) => `html{background:${color}!important}html::before,html::after{display:none!important}body{opacity:0!important;transition:none!important}`
const pageNames = [...navHtml.matchAll(/class="nav-tab[^"]*" data-page="(\w+)"/g)].map((m) => m[1]).concat([...POPUP_ONLY])
/** 彈出視窗的標題（工作列看的就是它）：沿用導覽列那顆的 aria-label */
const pageLabels = new Map([...navHtml.matchAll(/class="nav-tab[^"]*" data-page="(\w+)"[^>]*aria-label="([^"]+)"/g)].map((m) => [m[1], m[2]])
  .concat([['telegram', 'Telegram'], ['arena', 'Arena']]))

/** 同一頁在這段時間內又當掉就不再自動重開（重開也會再當，只會一直閃） */
const CRASH_LOOP_MS = 60 * 1000

/** 每頁只有一份 renderer；收回只搬 view，不重載、不複製草稿或工作。 */
/** @param {{ hidden: () => boolean }} options hidden＝App 是不是還縮在系統匣沒叫出來過（這時任何視窗都不要自己跳出來） */
function createPageWindows({ main, isDev, icon, background, secure, hidden, onShown = () => {}, canRetire = () => true, idleRetireMs = IDLE_RETIRE_MS, releaseFrameMs = RELEASE_FRAME_MS }) {
  const entries = new Map()
  /** 頁 → 上次當掉的時間 */
  const crashedAt = new Map()
  let current = null
  let disposed = false
  let revision = 0
  let history = []
  let historyIndex = -1
  let pendingPage = ''
  let sweeping = false

  function entryFor(sender) {
    return [...entries.values()].find((entry) => entry.view.webContents === sender)
  }

  function send(entry, channel, payload) {
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.send(channel, payload)
  }

  function resize(entry) {
    const host = entry.popup || main
    if (host.isDestroyed()) return
    const [width, height] = host.getContentSize()
    entry.view.setBounds({ x: 0, y: 0, width, height })
  }

  function publish() {
    const detached = [...entries.values()].filter((entry) => entry.popup).map((entry) => entry.page)
    for (const entry of entries.values()) send(entry, 'pages:state', { detached, floating: !!entry.popup })
    if (!main.isDestroyed()) main.webContents.send('pages:state', {
      detached, floating: false, current: current?.page || '', pending: pendingPage
    })
  }

  /**
   * 放掉藏起來那頁的畫面。Chromium 會替最近幾個藏起來的頁留著最後一張畫面（整個視窗大，一頁 30–60 MB VRAM），
   * 沒有 API 可以叫它丟，所以讓頁面用空白畫面把它換掉：`stayHidden` 擷取會逼它畫一格，
   * 但 `visibilityState` 全程是 hidden。一定要先掛回視窗（墊最底、不可見），沒掛著擷取永遠不會完成。
   */
  async function releaseFrame(entry) {
    const contents = entry.view.webContents
    const parked = () => !disposed && !main.isDestroyed() && !contents.isDestroyed()
      && entries.get(entry.page) === entry && current !== entry && !entry.popup && !entry.waking
    if (!parked() || entry.blankKey) return
    if (!main.isVisible() || main.isMinimized()) { scheduleRelease(entry); return }
    const key = await contents.insertCSS(blankCss(background()))
    if (!parked()) {
      if (!contents.isDestroyed()) await contents.removeInsertedCSS(key)
      return
    }
    entry.blankKey = key
    main.contentView.addChildView(entry.view, 0)
    try {
      await Promise.race([contents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true }), wait(FRAME_TIMEOUT_MS)])
    } finally {
      if (parked()) main.contentView.removeChildView(entry.view)
    }
  }

  function scheduleRelease(entry) {
    clearTimeout(entry.releaseTimer)
    entry.releaseTimer = setTimeout(() => { releaseFrame(entry).catch(() => {}) }, releaseFrameMs)
    entry.releaseTimer.unref?.()
  }

  /** 畫面放掉過的頁：先墊在目前這頁底下畫好再換上來，使用者看不到空白那一下 */
  async function wake(entry, underCurrent) {
    const key = entry.blankKey
    if (!key) return
    entry.blankKey = ''
    entry.waking = true
    const contents = entry.view.webContents
    try {
      if (underCurrent) {
        main.contentView.addChildView(entry.view, 0)
        resize(entry)
        entry.view.setVisible(true)
      }
      await contents.removeInsertedCSS(key)
      if (underCurrent) await Promise.race([contents.executeJavaScript(REPAINTED), wait(REPAINT_WAIT_MS)])
    } finally {
      entry.waking = false
    }
  }

  function visibility(entry, visible) {
    entry.lastHiddenAt = visible ? 0 : Date.now()
    clearTimeout(entry.releaseTimer)
    if (!visible) scheduleRelease(entry)
    entry.view.setVisible(visible)
    send(entry, 'pages:visibility', visible)
  }

  function park() {
    if (!current) return
    visibility(current, false)
    main.contentView.removeChildView(current.view)
    current = null
  }

  function mount(entry) {
    if (current !== entry) park()
    current = entry
    main.contentView.addChildView(entry.view)
    resize(entry)
    visibility(entry, true)
    send(entry, 'window:maximized', main.isMaximized())
    onShown(entry.page)
  }

  function ensure(page) {
    if (!pageNames.includes(page)) throw new Error('無效功能頁')
    if (entries.has(page)) return entries.get(page)
    const view = new WebContentsView({ webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      webviewTag: WEBVIEW_PAGES.has(page) || POPUP_ONLY.has(page), spellcheck: false,
      preload: path.join(__dirname, '../preload/preload.js')
    } })
    view.setBackgroundColor(background())
    const entry = { page, view, popup: null, ready: null, resolve: null, fail: () => {}, isReady: false, lastHiddenAt: Date.now(),
      releaseTimer: null, blankKey: '', waking: false }
    entry.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('功能頁載入逾時')), 30000)
      entry.fail = () => { clearTimeout(timer); reject(new Error('功能頁載入失敗')) }
      entry.resolve = () => { clearTimeout(timer); entry.isReady = true; resolve() }
      view.webContents.once('did-fail-load', () => entry.fail())
    })
    // 等事件結束再拆：在原生事件裡同步關掉 contents 會卡住主程序
    view.webContents.on('render-process-gone', () => setImmediate(() => recover(entry)))
    // 提早掛 rejection handler，避免 renderer 還未 ready 時變成 unhandled rejection。
    entry.ready.catch(() => {})
    entries.set(page, entry)
    secure({ webContents: view.webContents })
    const loading = isDev
      ? view.webContents.loadURL(`${DEV_URL}/?page=${page}`)
      : view.webContents.loadFile(resolvePageFile(page), { query: { page } })
    loading.catch(() => {}) // did-fail-load 統一回報給呼叫端。
    return entry
  }

  /** 頁面程序當掉：把死掉的那份拿掉，原本看得到的（或要一直活著的）馬上重開一份 */
  function recover(entry) {
    if (disposed || entries.get(entry.page) !== entry) return
    // 還在載入：等它的人（navigate／prewarm）會收拾並回報
    if (!entry.isReady) { entry.fail(); return }
    const { page, popup } = entry
    const shown = current === entry || Boolean(popup)
    entries.delete(page)
    clearTimeout(entry.releaseTimer)
    if (current === entry) {
      main.contentView.removeChildView(entry.view)
      current = null
    }
    if (popup) {
      popup.contentView.removeChildView(entry.view)
      entry.popup = null
      popup.destroy()
    }
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
    publish()
    const looping = Date.now() - (crashedAt.get(page) || 0) < CRASH_LOOP_MS
    crashedAt.set(page, Date.now())
    if (looping) return
    if (shown) navigate({ page }, Boolean(popup), false).catch(() => console.error('[pages] 當掉的頁面重開失敗：', page))
    else if (KEEP_ALIVE.has(page)) ensure(page)
  }

  function ready(sender) {
    const entry = entryFor(sender)
    if (!entry) return false
    entry.resolve()
    send(entry, 'pages:visibility', current === entry || !!entry.popup)
    publish()
    return true
  }

  function validateRequest(request) {
    if (!request || !pageNames.includes(request.page)) throw new Error('無效功能頁')
    const { page, subtab = '', action = '', full = '', kind = 'dir', project = '', target = '' } = request
    if (!['', 'recommend', 'runtime', 'cloud', 'hfmodels', 'hfmodels-recommend', 'hfmodels-runtime', 'hfmodels-discover', 'basic', 'appearance', 'cli', 'dictation', 'studio', 'hands', 'install'].includes(subtab)) throw new Error('無效子頁')
    if (!['', 'files', 'project', 'browser'].includes(action) || typeof full !== 'string' || full.length > 32768
      || !['', 'browser', 'tab'].includes(target)
      || !['dir', 'file'].includes(kind) || (action === 'files' && page !== 'explorer')
      || (action === 'project' && page !== 'chat')
      || (action === 'browser' && !WEBVIEW_PAGES.has(page))
      || (action === 'browser' && !/^https?:\/\//i.test(full) && !(target === 'tab' && isInternalBrowserUrl(full)))
      || typeof project !== 'string' || !/^[\w.-]{0,128}$/.test(project)) throw new Error('無效頁面操作')
    const sourceGuestId = request.sourceGuestId ?? 0
    if (!Number.isSafeInteger(sourceGuestId) || sourceGuestId < 0) throw new Error('無效來源分頁')
    return { page, subtab, action, full, kind, project, target, sourceGuestId }
  }

  async function navigate(request, detach = false, record = true) {
    const data = validateRequest(request)
    detach = detach || POPUP_ONLY.has(data.page)
    const sequence = ++revision
    const entry = ensure(data.page)
    if (!detach && !entry.popup) { pendingPage = data.page; publish() }
    try { await entry.ready } catch (error) {
      if (sequence === revision) { pendingPage = ''; publish() }
      entries.delete(data.page)
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
      throw error
    }
    if (disposed || sequence !== revision) return false
    const underCurrent = !detach && !entry.popup && current !== entry
    await wake(entry, underCurrent).catch(() => {})
    if (disposed) return false
    if (sequence !== revision) {
      // 等畫面時使用者又切去別頁：收回去，除非那一次切的就是它
      if (underCurrent && current !== entry && !entry.popup) {
        visibility(entry, false)
        main.contentView.removeChildView(entry.view)
      }
      return false
    }
    pendingPage = ''
    if (detach) pop(entry)
    else if (entry.popup) {
      if (!hidden()) { entry.popup.show(); entry.popup.focus() }
    } else mount(entry)
    if (!detach && record && history[historyIndex] !== data.page) {
      history = [...history.slice(0, historyIndex + 1), data.page].slice(-50)
      historyIndex = history.length - 1
    }
    send(entry, 'pages:navigate', data)
    publish()
    return true
  }

  /** 閒置時一頁一頁在背景載好（藏著不掛上視窗），第一次點進去就不用等 0.3–1 秒的冷啟動 */
  async function prewarm(pages) {
    for (const page of pages) {
      if (disposed) return
      if (entries.has(page) || !pageNames.includes(page) || POPUP_ONLY.has(page)) continue
      const entry = ensure(page)
      try {
        await entry.ready
      } catch {
        // 載不起來就丟掉，真的點進去時 navigate 會重開一份並回報錯誤
        if (entries.get(page) === entry) entries.delete(page)
        if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
      }
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
  }

  /** 裡面的網頁先導走再關：Web A 只在 beforeunload 交棒，直接關會讓之後開的格子卡在連線中 */
  function retire(entry) {
    entries.delete(entry.page)
    clearTimeout(entry.releaseTimer)
    const contents = entry.view.webContents
    const guests = webContents.getAllWebContents().filter((wc) => wc.hostWebContents === contents)
    const unloaded = Promise.allSettled(guests.map((guest) => guest.loadURL('about:blank')))
    const close = () => { if (!contents.isDestroyed()) contents.close() }
    Promise.race([unloaded, new Promise((resolve) => setTimeout(resolve, 1500))]).then(close, close)
  }

  function dock(entry) {
    if (!entry.popup || disposed) return
    ++revision
    const popup = entry.popup
    popup.contentView.removeChildView(entry.view)
    entry.popup = null
    if (POPUP_ONLY.has(entry.page)) {
      retire(entry)
      popup.destroy()
      if (!hidden()) { if (main.isMinimized()) main.restore(); main.show(); main.focus() }
      publish()
      return
    }
    // 主視窗正在顯示別頁就維持原畫面，收回的頁先藏著；主視窗沒頁可顯示才換過去
    if (current) visibility(entry, false)
    else {
      mount(entry)
      if (history[historyIndex] !== entry.page) {
        history = [...history.slice(0, historyIndex + 1), entry.page].slice(-50)
        historyIndex = history.length - 1
      }
    }
    popup.destroy()
    if (!hidden()) { if (main.isMinimized()) main.restore(); main.show(); main.focus() }
    publish()
  }

  function pop(entry) {
    if (entry.popup) {
      if (!hidden()) { entry.popup.show(); entry.popup.focus() }
      return
    }
    if (current === entry) {
      main.contentView.removeChildView(entry.view)
      current = null
    }
    const macChrome = process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 12 } }
      : { frame: false }
    const popup = new BrowserWindow({ width: 1100, height: 760, minWidth: 900, minHeight: 600,
      ...macChrome, icon, title: pageLabels.has(entry.page) ? `${pageLabels.get(entry.page)} — AxonDeck` : 'AxonDeck', backgroundColor: background(), show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    entry.popup = popup
    if (process.platform !== 'darwin') popup.setMenu(null)
    secure(popup)
    popup.contentView.addChildView(entry.view)
    resize(entry)
    visibility(entry, true)
    onShown(entry.page)
    send(entry, 'window:maximized', false)
    popup.on('resize', () => resize(entry))
    for (const event of ['maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) {
      popup.on(event, () => { resize(entry); send(entry, 'window:maximized', popup.isMaximized() || popup.isFullScreen()) })
    }
    // 在原生最小化事件內同步 destroy 會卡住主程序，等事件結束再收回。
    popup.on('minimize', () => setImmediate(() => dock(entry)))
    popup.on('close', (event) => { if (!disposed) { event.preventDefault(); dock(entry) } })
    if (!hidden()) popup.show()
  }

  /** 換主題：載入中與拉大小時露出的底色 */
  function repaint() {
    for (const { view, popup } of entries.values()) {
      if (!view.webContents.isDestroyed()) view.setBackgroundColor(background())
      if (popup && !popup.isDestroyed()) popup.setBackgroundColor(background())
    }
  }

  /** 閒置過久且沒有進行中工作的功能頁回收 renderer，釋放程序與 GPU 合成層 */
  async function sweepIdle() {
    if (disposed || sweeping || !(idleRetireMs > 0)) return
    sweeping = true
    try {
      const now = Date.now()
      for (const entry of [...entries.values()]) {
        if (disposed) return
        if (KEEP_ALIVE.has(entry.page) || POPUP_ONLY.has(entry.page)) continue
        if (current === entry || entry.popup || !entry.isReady || pendingPage === entry.page) continue
        if (!entry.lastHiddenAt || now - entry.lastHiddenAt < idleRetireMs) continue
        const contents = entry.view.webContents
        if (contents.isDestroyed()) { entries.delete(entry.page); continue }
        const ok = await Promise.resolve().then(() => canRetire(entry.page, contents)).catch(() => false)
        if (!ok || disposed) continue
        if (entries.get(entry.page) !== entry || current === entry || entry.popup || pendingPage === entry.page) continue
        if (!entry.lastHiddenAt || Date.now() - entry.lastHiddenAt < idleRetireMs) continue
        retire(entry)
        publish()
      }
    } finally {
      sweeping = false
    }
  }

  const idleTimer = idleRetireMs > 0
    ? setInterval(() => { void sweepIdle() }, Math.min(IDLE_CHECK_MS, Math.max(5000, Math.floor(idleRetireMs / 2))))
    : null
  idleTimer?.unref?.()

  main.on('resize', () => { if (current) resize(current) })
  // 無邊框視窗最大化／還原／全螢幕時不一定發 resize，沒跟著調會讓頁面停在舊尺寸、右側按鈕跑到視窗外
  for (const event of ['maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) main.on(event, () => {
    if (!current) return
    resize(current)
    send(current, 'window:maximized', main.isMaximized() || main.isFullScreen())
  })
  main.once('closed', () => {
    disposed = true
    if (idleTimer) clearInterval(idleTimer)
    for (const entry of entries.values()) {
      clearTimeout(entry.releaseTimer)
      if (entry.popup && !entry.popup.isDestroyed()) entry.popup.destroy()
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
    }
    entries.clear()
  })

  return {
    repaint,
    ready, navigate, prewarm, sweepIdle, publish,
    history: async (delta) => {
      const next = historyIndex + (delta === -1 ? -1 : 1)
      if (next < 0 || next >= history.length) return false
      historyIndex = next
      return navigate({ page: history[next] }, false, false)
    },
    owns: (sender) => !!entryFor(sender),
    contents: (page) => entries.get(page)?.view.webContents,
    host: (sender) => entryFor(sender)?.popup || main,
    dock: (sender) => { const entry = entryFor(sender); if (!entry?.popup) return false; dock(entry); return true },
    broadcast: (channel, payload) => { for (const entry of entries.values()) send(entry, channel, payload) }
  }
}

module.exports = {
  createPageWindows,
  pageLabels
}
