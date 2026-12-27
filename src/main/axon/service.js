'use strict'

const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { fail } = require('../user-error')
const { isDarwin, isWindows } = require('../platform')
const { removeTreeSync } = require('../safe-rm')
const { listModels, pickModel, pickImageModel, pickVoiceModel, listMcp } = require('./config')
const { createAppBridge } = require('./app-bridge')
const { createBridge } = require('./bridge')
const { readImage, saveImage } = require('./gallery')
const { readConsent } = require('./guard')
const { createHostLink } = require('./host-link')
const { mergeItem, packUserText } = require('./items')
const { DAILY, MAIN_TITLE, createLibrary } = require('./library')
const { createMemory } = require('./memory')
const { buildPrompt } = require('./persona')
const { createRemindVoice } = require('./remind-voice')
const { clock, createSchedule, describe } = require('./schedule')
const { createScreenWatch } = require('./screen-watch')
const { readPage, appendMessage } = require('./transcript')
const { createVoiceLive } = require('./voice-live')
const { createWakeWord } = require('./wake-word')
const { createGazeTracker } = require('./gaze')

/** Axon 的總管：主對話與頻道在哪、誰在忙、要問使用者什麼。真正做事的在代理程序（host.mjs）。 */

const MAX_TEXT = 200 * 1000
const MAX_FILES = 20
const MAX_IMAGES = 8
const MAX_QUOTES = 12
const MAX_QUOTE_CHARS = 4000
const MAX_IMAGE_CHARS = 6 * 1024 * 1024
const IMAGE_RE = /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/

/** 把舊版中文路徑安全遷移成英文（只在舊存在且新不存在時搬移，失敗不擋啟動） */
function migrateLegacyPath(from, to) {
  try {
    if (fs.existsSync(from) && !fs.existsSync(to)) {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.renameSync(from, to)
    }
  } catch (error) {
    console.warn('[axon] migrate path:', error?.code || error)
  }
}

/** 畫面送來的訊息逐欄檢查 */
function checkMessage({ text, files, images, quotes }) {
  const clean = String(text || '').trim()
  const paths = (Array.isArray(files) ? files : []).filter((file) => typeof file === 'string' && path.isAbsolute(file) && !/[\r\n]/.test(file) && fs.existsSync(file))
  const pictures = (Array.isArray(images) ? images : []).filter((url) => typeof url === 'string' && url.length <= MAX_IMAGE_CHARS && IMAGE_RE.test(url))
  const refs = (Array.isArray(quotes) ? quotes : [])
    .map((quote) => String(quote || '').trim().slice(0, MAX_QUOTE_CHARS))
    .filter(Boolean)
    .slice(0, MAX_QUOTES)
  if (!clean && !paths.length && !pictures.length && !refs.length) throw fail('EMPTY', '還沒有寫內容')
  if (clean.length > MAX_TEXT) throw fail('TOO_LONG', '太長了，改存成檔案再拖進來')
  if (paths.length > MAX_FILES || pictures.length > MAX_IMAGES) throw fail('TOO_MANY', `一次最多 ${MAX_FILES} 個檔案、${MAX_IMAGES} 張圖`)
  return { text: clean, files: paths, pictures, quotes: refs }
}

const nowText = () => new Date().toLocaleString('zh-TW', { dateStyle: 'full', timeStyle: 'short', hour12: false })

/**
 * @param {{
 *   userDataPath: string, documentsPath: string,
 *   providers: () => Promise<Array<any>>, mcp: { homes: () => any[], list: (home: string) => any }, skills: () => any,
 *   look: (wanted: string) => Promise<{ text: string, data: string }>, pickFolder: () => Promise<string>, openPath: (file: string) => Promise<string>,
 *   convert: (file: string) => Promise<string>,
 *   notify: (title: string, body: string, threadId: string, stay?: boolean) => void, focused: () => boolean
 * }} deps
 */
function createAxonService(deps) {
  const root = path.join(deps.userDataPath, 'axon')
  const tmpRoot = path.join(root, 'tmp')
  const docsRoot = path.join(deps.documentsPath, 'Axon')
  const mainDir = path.join(docsRoot, 'main')
  const channelsDir = path.join(docsRoot, 'channels')
  const memoryFile = path.join(docsRoot, 'memory.md')
  migrateLegacyPath(path.join(docsRoot, '日常'), mainDir)
  migrateLegacyPath(path.join(docsRoot, '記憶.md'), memoryFile)

  const library = createLibrary({ root, mainDir, channelsDir })
  const memory = createMemory(memoryFile)
  let pageEmit = () => {}
  let pageVoiceEmit = () => {}
  let voiceOwner = '' // 'main' | 'overlay'
  let voiceThreadId = DAILY
  /** 語音端最近一次看螢幕的脈絡，交辦給背景助手時自動帶上，避免跨螢幕找錯地方 */
  let lastVoiceLook = null
  let viewing = ''
  let overlayVisible = false
  let snipping = false
  let activeHotkey = ''
  /** @type {ReturnType<typeof import('./screen-glow').createScreenGlow> | null} */
  let glow = null
  /** @type {ReturnType<typeof import('./cua').createCua> | null} */
  let cua = null
  /** @type {ReturnType<typeof import('./overlay').createOverlay> | null} */
  let overlay = null
  const getGlow = () => (glow ||= require('./screen-glow').createScreenGlow())
  const getPreferredDisplay = () => {
    try {
      const { screen } = require('electron')
      const displays = screen.getAllDisplays()
      const wantId = gaze.getLookingDisplayId() ?? (overlayVisible ? overlay?.getCurrentDisplayId() : null)
      if (wantId != null) {
        const hit = displays.find((d) => d.id === wantId)
        if (hit) return hit
      }
      return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    } catch { return null }
  }
  /** 這一輪用過 Computer Use 的對話 @type {Set<string>} */
  const cuaUsers = new Set()
  /**
   * 「停止」鈕連背景的一起收，所以用到的對話都要真的停，不然模型下一步又會把滑鼠搶回去；
   * 動滑鼠或鍵盤只收前景，由 cua 回 USER_ABORTED 讓模型自己停手；使用者再開口（`allow`）之前不能再動前景。
   */
  function onCuaAbort(reason, owner = '') {
    if (reason === 'hud') {
      for (const id of new Set([owner, ...cuaUsers])) stopThread(id).catch((error) => console.error('[axon] stop:', error?.code || error))
    }
    if (owner && owner !== voiceThreadId) return
    voice.notifyAborted(`使用者${require('./cua').ABORT_WHY[reason] || '喊停'}，Computer Use 已經停手。`)
  }
  const getCua = () => (cua ||= require('./cua').createCua({ getGlow, getPreferredDisplay, aroundCapture, onAbort: onCuaAbort }))
  function getOverlay() {
    if (overlay) return overlay
    overlay = require('./overlay').createOverlay({
      onVisibility: (visible) => {
        overlayVisible = visible
        gaze.setOverlayVisible(visible)
      },
      onManualMove: () => gaze.notifyManualMove(),
      onHide: () => { if (!snipping && voiceOwner === 'overlay' && voice.isActive()) voice.stop('overlay_hidden') }
    })
    void loadGaze()
    return overlay
  }
  const getDisplays = () => {
    try { return require('electron').screen.getAllDisplays() } catch { return [] }
  }
  const getPrimaryDisplayId = () => {
    try { return require('electron').screen.getPrimaryDisplay()?.id ?? null } catch { return null }
  }
  const describeCurrentScreens = () => {
    try {
      const g = gaze.status()
      return require('./screen').describeDisplays({
        lookingDisplayId: gaze.getLookingDisplayId(),
        overlayDisplayId: overlay?.isVisible() ? overlay.getCurrentDisplayId() : null,
        gazeEnabled: g.enabled
      })
    } catch { return '' }
  }
  const gaze = createGazeTracker({
    userDataPath: deps.userDataPath,
    getDisplays,
    getPrimaryDisplayId,
    getCurrentDisplayId: () => overlay?.getCurrentDisplayId() ?? null,
    onMoveDisplay: (display) => overlay?.moveToDisplay(display),
    onStatus: (info) => {
      if (!info.enabled) overlay?.forgetFollowed()
      pageEmit({ type: 'gaze', gaze: info })
      overlay?.sendGaze(info)
    },
    getGlow,
    onCalibrationSaved: async (cal) => {
      await library.configure({ gazeCalibration: cal })
    }
  })
  async function applyGaze() {
    const { settings } = await library.read()
    await gaze.applyConfig({
      // 元件還沒下載就先當沒開，不要因為讀設定就開始下載
      enabled: Boolean(settings.gazeEnabled && gaze.status().installed),
      camera: settings.gazeCamera || '',
      calibration: settings.gazeCalibration || null
    })
  }
  let gazeLoaded = null
  /** 開機背景工作不一定會跑（沒設快捷鍵也沒開喚醒詞時），所以開懸浮視窗前也要把存檔的設定交給追蹤器，只交一次 */
  const loadGaze = () => (gazeLoaded ||= applyGaze().catch((error) => {
    gazeLoaded = null
    console.warn('[axon] gaze:', error?.code || error)
  }))
  let displayWatchOff = null
  function ensureDisplayWatch() {
    if (displayWatchOff) return
    try {
      const { screen } = require('electron')
      const cleanups = []
      if (screen?.on) {
        const refresh = () => {
          overlay?.relocate()
          gaze.refreshDisplays()
        }
        screen.on('display-added', refresh)
        screen.on('display-removed', refresh)
        screen.on('display-metrics-changed', refresh)
        cleanups.push(() => {
          screen.removeListener('display-added', refresh)
          screen.removeListener('display-removed', refresh)
          screen.removeListener('display-metrics-changed', refresh)
        })
      }
      cleanups.push(require('../platform/away').watchAway((away) => gaze.setSuspended(away)))
      if (cleanups.length) displayWatchOff = () => cleanups.forEach((fn) => fn())
    } catch { /* 非完整 Electron 測試環境略過 */ }
  }
  /** Mac／Linux 的截圖會拍到自己的標記與懸浮視窗，拍之前先收起來；回傳「放回來」（叫幾次都只放一次） */
  async function tuckOwnWindows() {
    if (isWindows) return () => {}
    const shows = [overlay?.hideForCapture(), glow?.hideForCapture(), cua?.hideForCapture()].filter(Boolean)
    glow?.clearMarks()
    if (shows.length) await new Promise((resolve) => setTimeout(resolve, 80))
    return () => shows.splice(0).forEach((show) => show())
  }
  let lookQueue = Promise.resolve()
  /**
   * 拍螢幕前先收起自家視窗，拍完放回；`fn` 拿到「放回來」，拍到了就能先叫。Windows 有內容保護，直接拍。
   * Mac／Linux 一次拍一張：同時拍的話，後一張會拍到前一張剛放回來的視窗。Wayland 要等使用者選畫面，排隊會卡住後面的。
   */
  async function aroundCapture(fn) {
    if (isWindows) return fn(() => {})
    const shoot = async () => {
      const restore = await tuckOwnWindows()
      try { return await fn(restore) } finally { restore() }
    }
    if (require('./capture').isWayland()) return shoot()
    const turn = lookQueue.then(shoot)
    lookQueue = turn.catch(() => {})
    return turn
  }
  const takeLook = (target, opts) => aroundCapture(async (restore) => {
    const preferredDisplayId = gaze.getLookingDisplayId() ?? (overlayVisible ? overlay?.getCurrentDisplayId() : null)
    try {
      return await deps.look(target, { preferredDisplayId, ...opts, onCaptured: restore })
    } catch (error) {
      // 失敗時不要留著亮邊，除非別的事還在用它
      if (!screenWatch.isWatching() && !cua?.isForegroundActive()) glow?.stop()
      throw error
    }
  })
  const emit = (payload) => {
    pageEmit(payload)
    deps.toPhones(payload)
    overlay?.sendEvent(payload)
  }
  const wakeWord = createWakeWord({
    kwsDir: path.join(root, 'kws'),
    onWake: () => {
      if (voice.isActive()) return
      getOverlay().show('voice', null, { wake: true })
    },
    onStatus: (wake) => pageEmit({ type: 'wake', wake })
  })
  const screenWatch = createScreenWatch({
    isVoiceActive: () => voice.isActive(),
    sendFrame: (b64) => voice.sendFrame(b64),
    captureFrame: (id) => require('./screen').captureFrame(id),
    frameChanged: (prev, next) => require('./screen').frameChanged(prev, next),
    holdGlow: (target) => getGlow().hold(target),
    stopGlow: () => glow?.stop(),
    onChange: (info) => {
      const payload = { type: 'watch', ...info, threadId: voiceThreadId, owner: voiceOwner }
      pageVoiceEmit(payload)
      overlay?.sendVoice(payload)
    }
  })
  const emitVoice = (payload) => {
    const withMeta = { ...payload, owner: voiceOwner, threadId: voiceThreadId, ...screenWatch.state() }
    // 音訊封包與插話中斷只送給發起通話的那一端，避免主視窗與懸浮視窗重複播放
    if (payload.type === 'audio' || payload.type === 'interrupt') {
      if (voiceOwner === 'main') pageVoiceEmit(withMeta)
      else if (voiceOwner === 'overlay') overlay?.sendVoice(withMeta)
      return
    }
    let hideOverlayAfter = false
    if (payload.type === 'status' && payload.status === 'idle') {
      const wasOverlay = voiceOwner === 'overlay'
      hideOverlayAfter = wasOverlay && payload.reason === 'user_voice'
      voiceOwner = ''
      screenWatch.stop({ silent: true })
      wakeWord.setPaused(false)
    }
    pageVoiceEmit(withMeta)
    overlay?.sendVoice(withMeta)
    if (hideOverlayAfter) overlay?.hide()
  }
  /** 點通知要打開的對話；頁面拿走就清掉 */
  let wanted = ''
  let tmpCleared = false
  /** 正在忙的對話：這一輪出現過的項目（頁面重開時補上還沒寫進檔案的） @type {Map<string, Map<string, any>>} */
  const live = new Map()
  /** 在等使用者回答的問題 @type {Map<string, any>} */
  const asks = new Map()

  const bridge = createBridge({
    library,
    mainDir,
    live,
    asks,
    dispatchToChannel: async (targetId, message, { from }) => {
      const queued = live.has(targetId)
      await start(targetId, { text: message, files: [], pictures: [], quotes: [], from: from || MAIN_TITLE })
      if (targetId !== DAILY) await library.touch(targetId)
      return { queued }
    }
  })

  const host = createHostLink({
    agentDir: path.join(root, 'pi'),
    isBusy: () => live.size > 0,
    onEvent: (event) => HOST_EVENTS[event.event](event),
    onRpc: (request) => RPC[request.method](request),
    onCrash: () => { saveQueuedVoice(); for (const id of [...live.keys()]) finish(id, { failed: true, items: [{ key: `e${Date.now()}`, type: 'error', text: '助手程式突然關掉了，再送一次就會接著做。' }] }) }
  })

  async function titleOf(id) {
    if (id === DAILY) return MAIN_TITLE
    return (await library.read()).channels.find((row) => row.id === id)?.name || 'Axon'
  }

  /** 使用者正看著那段對話就不用吵他 */
  function tell(id, title) {
    if ((viewing === id && deps.focused()) || (id === DAILY && overlayVisible)) return
    titleOf(id).then((name) => deps.notify(title, name, id)).catch(() => {})
  }

  /* ── 代理程序送來的事 ── */

  /** 紀錄檔的內容加上正在進行的那一輪 */
  function withLive(id, items) {
    const map = new Map(items.map((item) => [item.key, item]))
    for (const item of live.get(id)?.values() || []) mergeItem(map, item)
    return [...map.values()]
  }

  /** 使用者剛送出、助手程式還沒收下的那幾句：送不出去時由送出的那個視窗放回輸入框 */
  const handing = new Set()

  function pushItems(id, items) {
    const map = live.get(id)
    if (!map) return
    for (const item of items) {
      if (item.replaces) map.delete(item.replaces)
      mergeItem(map, item)
    }
    emit({ type: 'items', id, items })
  }

  /** 收掉一個問題並回覆等著的那邊；不回覆的話，還在等的子代理會一直卡在執行中 */
  function closeAsk(ask, value) {
    asks.delete(ask.id)
    ask.resolve(value)
    emit({ type: 'answered', id: ask.threadId, askId: ask.id })
    speakAsk(ask.threadId)
  }

  function dropAsks(match) {
    const gone = [...asks.values()].filter(match)
    // 先全部拿掉再逐一回覆，語音才不會接著問下一個其實也要收掉的
    for (const { id } of gone) asks.delete(id)
    for (const ask of gone) closeAsk(ask, ask.kind === 'approve' ? false : '')
  }

  const firstAsk = (threadId) => [...asks.values()].find((ask) => ask.threadId === threadId)
  let spokenAsk = ''
  /** 語音一次只問一個：同時問兩個的話，一句「同意」會不知道是對哪一個說的 */
  function speakAsk(threadId) {
    const ask = firstAsk(threadId)
    if (!ask || ask.id === spokenAsk || threadId !== voiceThreadId || !voice.isActive()) return
    spokenAsk = ask.id
    voice.notifyAgentAsk({ kind: ask.kind, title: ask.title, options: ask.options })
  }

  function finish(id, { failed = false, stopped = false, items = [] }) {
    if (!live.has(id)) return
    if (items.length) pushItems(id, items)
    dropAsks((ask) => ask.threadId === id)
    // 還排著隊、模型沒看到的話（按了停止）：從哪邊送的就還到哪邊的輸入框
    const doneItems = [...live.get(id).values()]
    const unsent = doneItems.filter((item) => item.waiting && !handing.has(item.key)).map(({ key, text, quotes, files, images, fromOverlay }) => ({ key, text, quotes: quotes || [], files, images, toOverlay: Boolean(fromOverlay && overlayVisible) }))
    live.delete(id)
    cuaUsers.delete(id)
    cua?.releaseThread(id, cuaUsers.size > 0)
    emit({ type: 'settled', id, unsent })
    if (stopped && id === voiceThreadId) voice.forgetAgentTask()
    if (!stopped && id === voiceThreadId && voice.isActive()) {
      const rawText = doneItems.filter((item) => item.type === 'text' && item.text && !item.voice).map((item) => item.text).join('\n\n')
      const spokenText = rawText
        .replace(/```(?:visual|mermaid)[\s\S]*?```/g, '（已把圖表放進對話紀錄）')
        .replace(/<x-marks\b[^>]*>[\s\S]*?<\/x-marks>/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
      const ranHighlight = doneItems.some((item) => item.type === 'tool' && item.name === 'highlight_screen' && item.state === 'ok')
      const note = spokenText || (ranHighlight ? '已直接在螢幕上畫出發光框標示給使用者看。' : '')
      const lastErr = doneItems.findLast((item) => item.type === 'error')?.text || ''
      voice.notifyAgentDone(failed ? (lastErr || note) : note, failed)
    }
    // 使用者自己按停的，不用再跟他說做完了
    if (!stopped) tell(id, failed ? 'Axon 沒做完' : 'Axon 做完了')
    void runHeld(id)
  }

  const HOST_EVENTS = {
    voiceSaved: ({ threadId }) => queuedVoice.delete(threadId),
    items: ({ threadId, items }) => pushItems(threadId, items),
    settled: ({ threadId, failed, stopped }) => finish(threadId, { failed, stopped }),
    cancel: ({ rpc }) => dropAsks((ask) => ask.rpc === rpc)
  }

  const RPC = {
    ask: ({ threadId, rpc, args }) => new Promise((resolve) => {
      // 使用者要動滑鼠鍵盤才能回答，先還給他，不然一動就被當成打斷
      void cua?.releaseForeground(threadId)
      const ask = { id: crypto.randomUUID(), threadId, rpc, resolve, kind: args.kind, title: String(args.title), detail: args.detail || '', options: args.options || [] }
      asks.set(ask.id, ask)
      emit({ type: 'ask', id: threadId, ask: publicAsk(ask) })
      speakAsk(threadId)
      tell(threadId, ask.kind === 'approve' ? `Axon 要你同意：${ask.title}` : 'Axon 要問你')
    }),
    look: async ({ args }) => {
      const { settings } = await library.read()
      const onLook = settings.screenGlow === false ? undefined : (display) => getGlow().flash(display)
      return takeLook(args.window, { onLook })
    },
    highlightScreen: async ({ args }) => {
      const ms = Math.max(3000, Math.min(20000, (Number(args?.seconds) || 8) * 1000))
      if (getGlow().available === false) throw fail('NO_GLOW', 'Wayland 桌面不能在螢幕上畫框，請改在對話的截圖上圈給使用者看')
      return getGlow().mark(args?.rect, args?.marks, ms)
    },
    convert: ({ args }) => deps.convert(args.path),
    phone: ({ args }) => deps.phone(args.device, args.tool, args.args, args.tool === 'act' ? 90000 : 45000),
    schedule: ({ threadId, args }) => schedule.apply(threadId, args),
    remember: async ({ args }) => {
      const reply = await memory.apply(args)
      const text = await memory.read()
      emit({ type: 'memory', text })
      return `${reply}\n現在記著：\n${text || '（空的）'}`
    },
    channelNote: ({ threadId, args }) => bridge.applyNote(threadId, args),
    listChannels: ({ threadId }) => bridge.listChannels(threadId),
    readChannel: ({ threadId, args }) => bridge.readChannel(threadId, args),
    sendToChannel: ({ threadId, args }) => bridge.sendToChannel(threadId, args),
    appSettings: ({ args }) => appBridge.settings(args),
    appLocalSi: ({ args }) => appBridge.localSi(args),
    appTranscribe: ({ threadId, args }) => appBridge.transcribe(args, path.join(tmpRoot, threadId)),
    appTts: ({ args }) => appBridge.tts(args),
    appTranslate: ({ args }) => appBridge.translate(args),
    appSystem: ({ args }) => appBridge.system(args),
    appTerminals: ({ args }) => deps.terminals(args),
    appUsage: ({ args }) => appBridge.usage(args),
    appImagegen: ({ args }) => appBridge.imagegen(args),
    appNavigate: ({ args }) => appBridge.navigate(args),
    // 子代理做完一輪，它自己的瀏覽器分頁就關掉；名額有限，留著別人會開不了
    releaseBrowser: ({ threadId, args }) => { cua?.browsers.closeOwned(`${threadId}:${args.id}`); return true },
    cuaBrowser: async ({ threadId, args }) => {
      cuaUsers.add(threadId)
      const pool = getCua().browsers
      const sid = String(args?.session_id || threadId || 'default')
      const action = String(args?.action || 'observe')
      if (action === 'list') return { sessions: pool.list() }
      if (action === 'close') return { ok: true, closed: pool.close(sid) }
      if (action === 'open') {
        pool.open(sid, sid)
        if (args?.url) return pool.act(sid, [{ op: 'goto', url: args.url }], { withImage: Boolean(args?.with_image) })
        return pool.observe(sid, { withImage: Boolean(args?.with_image) })
      }
      if (action === 'extract') return pool.extract(sid)
      if (action === 'act') return pool.act(sid, args?.actions || [], { withImage: Boolean(args?.with_image) })
      return pool.observe(sid, { withImage: Boolean(args?.with_image) })
    },
    cuaDesktop: async ({ threadId, args }) => {
      cuaUsers.add(threadId)
      const eng = getCua()
      const action = String(args?.action || '')
      if (action.startsWith('desktop_')) {
        return eng.hiddenDesktop({
          action,
          desktop: String(args?.desktop || threadId || 'desk1'),
          command: String(args?.command || ''),
          args: String(args?.args || ''),
          hwnd: args?.hwnd,
          actions: args?.actions || [],
          withImage: args?.with_image !== false,
          observeAfter: args?.observe_after !== false
        })
      }
      if (action === 'list_windows') return { windows: await eng.listWindows() }
      if (action === 'bg_observe') return eng.observeWindow(args?.hwnd, { withImage: args?.with_image !== false })
      if (action === 'bg_act') {
        return eng.actWindow(args?.hwnd, args?.actions || [], { withImage: args?.with_image !== false, observeAfter: args?.observe_after !== false })
      }
      if (action === 'fg_stop') { await eng.releaseForeground(threadId); return { ok: true, stopped: true } }
      if (action === 'fg_observe') {
        const { settings } = await library.read()
        const preferredDisplayId = gaze.getLookingDisplayId() ?? (overlayVisible ? overlay?.getCurrentDisplayId() : null)
        return eng.observeForeground({
          displayName: args?.screen || '',
          preferredDisplayId,
          withElements: args?.with_elements !== false,
          glow: settings.screenGlow !== false
        })
      }
      if (action === 'fg_act') {
        const preferredDisplayId = gaze.getLookingDisplayId() ?? (overlayVisible ? overlay?.getCurrentDisplayId() : null)
        return eng.runForeground({
          owner: threadId,
          actions: args?.actions || [],
          rect: args?.rect || null,
          displayName: args?.screen || '',
          preferredDisplayId,
          summary: args?.summary || '',
          keepArmed: Boolean(args?.keep_open),
          url: String(args?.url || '').trim(),
          observeAfter: args?.observe_after !== false
        })
      }
      throw fail('BAD_ACTION', `不支援的 cua_desktop 動作：${action}`)
    }
  }

  const publicAsk = ({ id, kind, title, detail, options }) => ({ id, kind, title, detail, options })

  /* ── 端到端語音（懸浮視窗固定主對話，主程式可在主對話或任一頻道內直接開啟） ── */

  let recordChain = Promise.resolve()

  /** 做事途中講的語音，助手程式說先排著、還沒寫進紀錄檔的 @type {Map<string, any[]>} */
  const queuedVoice = new Map()

  async function writeVoiceTurn(threadId, entry) {
    const thread = await library.find(threadId).catch(() => ({ cwd: mainDir }))
    await appendMessage(library.sessionDir(threadId), thread.cwd, entry)
  }

  /** 助手程式沒了：排著的由這裡補寫，逐字稿才不會不見 */
  function saveQueuedVoice() {
    const rows = [...queuedVoice].flatMap(([threadId, entries]) => entries.map((entry) => [threadId, entry]))
    queuedVoice.clear()
    recordChain = recordChain.then(async () => {
      for (const [threadId, entry] of rows) await writeVoiceTurn(threadId, entry)
    }).catch((err) => console.warn('[axon-voice] persist:', err?.code || 'ERR'))
    return recordChain
  }

  function recordVoiceTurn(entry) {
    const targetId = voiceThreadId || DAILY
    recordChain = recordChain.then(async () => {
      if (host.running()) {
        const done = await host.request('record', { threadId: targetId, ...entry }).catch(() => false)
        if (done === 'queued') queuedVoice.set(targetId, [...queuedVoice.get(targetId) || [], entry])
        if (done) return
      }
      await writeVoiceTurn(targetId, entry)
    }).catch((err) => console.warn('[axon-voice] persist:', err?.code || 'ERR'))
    return recordChain
  }

  const voice = createVoiceLive({
    onVoice: emitVoice,
    onItems: (items) => {
      const targetId = voiceThreadId || DAILY
      // 標成語音講的：做完要口頭回報時，才不會把它自己剛講過的閒聊當成果再講一次
      if (live.has(targetId)) pushItems(targetId, items.map((item) => ({ ...item, voice: true })))
      else emit({ type: 'items', id: targetId, items, voice: true })
    },
    onRecord: recordVoiceTurn,
    getContext: async () => {
      const targetId = voiceThreadId || DAILY
      const [{ settings, categories, channels }, globalMemory, threadMemory, recent] = await Promise.all([
        library.read(),
        memory.forPrompt(),
        bridge.noteOf(targetId).forPrompt(),
        readPage(library.sessionDir(targetId), 0)
      ])
      const isMain = targetId === DAILY
      const threadLabel = isMain ? MAIN_TITLE : (channels.find((c) => c.id === targetId)?.name || '頻道')
      const catMap = new Map(categories.map((cat) => [cat.id, cat.name]))
      const channelsSummary = [
        `- ${MAIN_TITLE}（實際路徑：${mainDir}${isMain ? '，目前位置' : ''}）`,
        ...channels.map((c) => `- # ${c.name}${catMap.get(c.categoryId) ? ` [${catMap.get(c.categoryId)}]` : ''}（實際路徑：${c.dir}${c.id === targetId ? '，目前位置' : ''}）`)
      ].join('\n')
      // 助手還在做事時講的話還沒寫進紀錄檔，要從正在進行的那一輪補；兩邊都有的只留後面那份
      const recentSummary = withLive(targetId, recent.items || [])
        .filter((it) => (it.type === 'user' || it.type === 'text') && it.text)
        .filter((it, index, all) => all.findLastIndex((other) => other.type === it.type && other.text === it.text) === index)
        .slice(-6)
        .map((it) => `${it.type === 'user' ? '使用者' : 'Axon'}：${String(it.text).replace(/\s+/g, ' ').slice(0, 260)}`)
        .join('\n')
      const screensSummary = describeCurrentScreens()
      return { threadLabel, isMain, globalMemory, threadMemory, channelsSummary, recentSummary, screensSummary, searchKeys: settings.searchKeys || {} }
    },
    askAgent: async (task) => {
      if (!task) return '缺少任務內容'
      const targetId = voiceThreadId || DAILY
      const recentLook = lastVoiceLook && lastVoiceLook.threadId === targetId && (Date.now() - lastVoiceLook.at) < 180_000
        ? `語音端剛剛在看：${lastVoiceLook.screenText}${lastVoiceLook.image ? `（最新截圖 ${lastVoiceLook.image}，已含螢幕座標）` : ''}。`
        : ''
      const voiceContext = `由即時語音前端交辦，完成後回覆會唸給使用者聽請精簡口語。${recentLook}`
      bridge.resetHop(targetId)
      await start(targetId, { text: task, files: [], pictures: [], quotes: [], voiceContext })
      if (targetId !== DAILY) await library.touch(targetId)
      return '已交給助手在背景開始處理，完成後系統會把結果回傳給你。'
    },
    agentStatus: () => {
      const targetId = voiceThreadId || DAILY
      if (!live.has(targetId)) return '背景助手目前閒置，沒有正在執行的工作。'
      const items = [...live.get(targetId).values()]
      const running = items.filter((it) => it.type === 'tool' && it.state === 'running').map((it) => it.name)
      const waitAsk = firstAsk(targetId)
      if (waitAsk) return `助手正在等待使用者確認：${waitAsk.title}${waitAsk.options?.length ? `（選項：${waitAsk.options.join('、')}）` : ''}`
      return running.length ? `助手正在執行：${running.join('、')}` : '助手正在思考與整理結果中。'
    },
    steerAgent: async (instruction) => {
      if (!instruction) return '缺少指示內容'
      const targetId = voiceThreadId || DAILY
      await start(targetId, { text: instruction, files: [], pictures: [], quotes: [], voiceContext: '由即時語音前端插話補充，回覆請精簡口語。' })
      return live.has(targetId) ? '已把補充指示插話送給背景助手。' : '已送出新指令給背景助手。'
    },
    answerAgent: async (reply) => {
      const pending = firstAsk(voiceThreadId || DAILY)
      if (!pending) return '目前背景助手沒有在等回答。'
      const clean = String(reply || '').trim()
      if (pending.kind !== 'approve') {
        if (!clean) return `沒有聽到答案，請再問一次：${pending.title}`
        answer(pending.id, clean)
        return `已把使用者的決定「${clean}」轉達給背景助手繼續執行。`
      }
      const consent = readConsent(clean)
      if (!consent) return `還不能算同意，動作先停著。請再問一次「${pending.title}，同意還是取消？」，並把使用者的原話一字不改傳回來，不要自己改寫成同意。`
      answer(pending.id, consent === 'yes')
      return consent === 'yes' ? '已轉達同意，背景助手繼續執行。' : '已轉達取消，背景助手會略過該動作。'
    },
    stopAgent: async () => {
      const targetId = voiceThreadId || DAILY
      if (!live.has(targetId)) return '目前沒有正在執行的背景工作。'
      await stopThread(targetId)
      return '已停止背景助手的工作。'
    },
    lookAtScreen: async (req) => {
      const target = typeof req === 'string' ? req : String(req?.target || '')
      const rawDur = typeof req === 'object' ? Number(req?.durationSeconds) || 0 : 0
      const targetId = voiceThreadId || DAILY
      const { settings } = await library.read()
      const glowOn = settings.screenGlow !== false
      const wayland = require('./capture').isWayland()
      const watchSecs = wayland ? 0 : screenWatch.resolveDuration(rawDur)
      const onLook = !glowOn
        ? undefined
        : (box) => {
            if (watchSecs !== 0) getGlow().hold(box)
            else getGlow().flash(box)
          }
      // 語音通道限制在 1280px JPEG 78，畫面清晰又不會撐爆 WebSocket 幀導致 1011
      const shot = await takeLook(target, { onLook, maxSide: 1280, quality: 78, skipScreenProbe: true })
      if (watchSecs !== 0) {
        // 指定看某個視窗時沒有螢幕：看那個視窗所在的那塊，不要跟著滑鼠跑
        const display = shot.display || (shot.rect ? require('electron').screen.getDisplayMatching(shot.rect) : null)
        screenWatch.start(display, watchSecs, { glowTarget: shot.glowTarget, glow: glowOn, initialSample: shot.sample || null })
      }
      let savedName = ''
      try {
        const sessionDir = library.sessionDir(targetId)
        fs.mkdirSync(sessionDir, { recursive: true })
        savedName = await saveImage(sessionDir, Buffer.from(shot.data, 'base64'), { kind: 'screen', items: shot.items, ...(shot.rect ? { rect: shot.rect } : {}) })
      } catch { /* 截圖留存失敗不擋語音看圖 */ }
      lastVoiceLook = { threadId: targetId, screenText: shot.text, image: savedName, at: Date.now() }
      const notes = [
        wayland && rawDur ? 'Wayland 桌面每看一次都要使用者在系統視窗同意，所以不能持續看，只看了這一次。' : '',
        !isWindows && watchSecs !== 0 && overlayVisible ? '接下來畫面底部中央那張卡是 Axon 自己的視窗，不用理它。' : ''
      ].join('')
      return { text: shot.text + notes, data: shot.data, watchingSeconds: watchSecs }
    },
    stopWatchingScreen: () => {
      const was = screenWatch.stop({ reason: 'voice' })
      return was ? '已停止持續看畫面並關閉螢幕亮邊。' : '目前沒有在持續看畫面。'
    },
    onActivity: () => screenWatch.touchActivity(),
    onSessionRotated: () => screenWatch.syncAfterReconnect()
  })

  const remindVoice = createRemindVoice({
    getStore: () => (deps.getStore ? deps.getStore() : Promise.resolve(null)),
    isVoiceActive: () => voice.isActive(),
    speakInLive: (text) => voice.injectReminder(text),
    playAudio: (payload) => deps.playAudio?.(payload)
  })

  const appBridge = createAppBridge({
    ...(deps.appBridge || {}),
    getAxonSettings: async () => (await library.read()).settings,
    setAxonSettings: (patch) => configure(patch),
    playAudio: (payload) => deps.playAudio?.(payload)
  })

  /* ── 排程 ── */

  /** 到時間、還沒開始做的；同一個排程只留一份 @type {Map<string, { row: any, when: string }>} */
  const held = new Map()
  /** 正要開始做排程的對話 */
  const starting = new Set()

  const schedule = createSchedule({
    read: async () => (await library.read()).schedules,
    write: library.setSchedules,
    onChange: () => { schedule.list().then((rows) => emit({ type: 'schedules', rows })).catch(() => {}) },
    fire: (row, late) => {
      const when = `${describe(row)}${late ? `（原定 ${clock(late)}，那時 AxonDeck 沒開）` : ''}`
      if (row.kind === 'remind') {
        deps.notify(row.text, `提醒 · ${when}`, row.threadId, true)
        void library.read()
          .then(({ settings }) => (settings.remindVoice !== false ? remindVoice.speak(row.text) : false))
          .catch((err) => console.warn('[axon] remind voice:', err?.code || err?.message || 'ERR'))
        return
      }
      held.set(row.id, { row, when })
      void runHeld(row.threadId)
    }
  })

  /** 一段對話一次做一件；它在忙就先放著，做完時會再來 */
  async function runHeld(threadId) {
    const job = [...held.values()].find(({ row }) => row.threadId === threadId)
    if (!job || live.has(threadId) || starting.has(threadId)) return
    held.delete(job.row.id)
    starting.add(threadId)
    // 排程是全新的一輪，不是頻道互傳；不歸零的話每天的工作跑個兩天就會撞上轉交次數上限
    bridge.resetHop(threadId)
    try {
      await start(threadId, { text: job.row.text, files: [], pictures: [], quotes: [], schedule: job.when })
      if (threadId !== DAILY) await library.touch(threadId)
    } catch (error) {
      if (!error?.userMessage) console.error('[axon] schedule:', error?.message || error)
      deps.notify('排程沒做成', `${error?.userMessage || '出錯了'}：${job.row.text}`, threadId)
    }
    starting.delete(threadId)
    await runHeld(threadId)
  }

  const dropHeld = (match) => { for (const [id, { row }] of held) if (match(row)) held.delete(id) }

  /* ── 開一輪 ── */

  async function buildConfig(thread) {
    const { settings, categories, channels } = await library.read()
    const [providers, mcp, globalMem, channelMem] = await Promise.all([
      deps.providers(),
      listMcp(deps.mcp),
      memory.forPrompt(),
      bridge.noteOf(thread.id).forPrompt()
    ])
    const allowed = mcp.filter((row) => !settings.offMcp.includes(row.name))
    if (!tmpCleared) {
      tmpCleared = true
      try { removeTreeSync(tmpRoot) } catch (error) { console.error('[axon] clear tmp:', error?.code || error) }
    }
    const tmpDir = path.join(tmpRoot, thread.id)
    fs.mkdirSync(tmpDir, { recursive: true })
    const { value: _value, ...model } = pickModel(providers, settings.model)
    const imageModel = pickImageModel(providers, settings.imageModel)
    const catMap = new Map(categories.map((cat) => [cat.id, cat.name]))
    const isMain = thread.id === DAILY
    return {
      daily: isMain,
      model,
      imageModel,
      thinking: settings.thinking,
      tmpDir,
      mcp: allowed,
      offSkills: settings.offSkills,
      searchKeys: settings.searchKeys,
      prompt: buildPrompt({
        cwd: thread.cwd,
        tmpDir,
        home: os.homedir(),
        daily: isMain,
        threadId: thread.id,
        canMakeImage: Boolean(imageModel),
        memory: { file: memory.file, text: globalMem },
        channelMemory: channelMem,
        channelInfo: isMain ? null : { name: thread.name, category: catMap.get(thread.categoryId) || '' },
        channels: channels.map((row) => ({ id: row.id, name: row.name, category: catMap.get(row.categoryId) || '', dir: row.dir })),
        mainDir,
        screensSummary: describeCurrentScreens(),
        mcp: allowed.map((row) => row.name)
      })
    }
  }

  /** 送一句話；忙的時候送就是插話 */
  async function send({ id = DAILY, ...raw } = {}, fromOverlay = false, phone = '') {
    const threadId = String(id || DAILY)
    const message = { ...checkMessage(raw), fromOverlay, phone, byHand: true }
    bridge.resetHop(threadId)
    await start(threadId, message)
    if (threadId !== DAILY) await library.touch(threadId)
    return threadId
  }

  async function start(threadId, message) {
    const thread = await library.find(threadId)
    const config = await buildConfig(thread)
    // 別的頻道或排程送來的不是使用者開口
    if (!message.from && !message.schedule) cua?.allow(threadId)
    const fresh = !live.has(threadId)
    if (fresh) live.set(threadId, new Map())
    const round = live.get(threadId)
    const pendingKey = `p${crypto.randomUUID()}`
    if (message.byHand) handing.add(pendingKey)
    pushItems(threadId, [{ key: pendingKey, type: 'user', at: Date.now(), text: message.text, quotes: message.quotes, from: message.from || '', files: message.files, images: message.pictures, schedule: message.schedule, fromOverlay: message.fromOverlay, waiting: true, queued: !fresh }])
    const sessionDir = library.sessionDir(threadId)
    try {
      fs.mkdirSync(sessionDir, { recursive: true })
      const names = await Promise.all(message.pictures.map((url) => saveImage(sessionDir, Buffer.from(url.split(',')[1], 'base64'), { kind: 'user' })))
      await host.request('prompt', {
        threadId,
        cwd: thread.cwd,
        sessionDir,
        config,
        pendingKey,
        pictures: message.pictures,
        message: packUserText({ text: message.text, quotes: message.quotes, from: message.from || '', files: message.files, images: names, schedule: message.schedule, voiceContext: message.voiceContext || '', phone: message.phone, now: nowText() })
      })
    } catch (error) {
      // 沒送出去：送出的視窗會把話放回輸入框，這裡不能再留一份等收工時又還一次
      round.delete(pendingKey)
      emit({ type: 'dropped', id: threadId, key: pendingKey })
      // 助手程式當掉時已經收過工了，不要動到後來新開的那一輪
      if (fresh && live.get(threadId) === round) {
        live.delete(threadId)
        cua?.releaseThread(threadId, cuaUsers.size > 0)
        emit({ type: 'settled', id: threadId, unsent: [] })
      }
      throw error
    } finally {
      handing.delete(pendingKey)
    }
  }

  /* ── 畫面要的 ── */

  async function state() {
    const [{ settings, categories, channels, bookmarks }, providers, schedules] = await Promise.all([library.read(), deps.providers(), schedule.list()])
    if (settings.overlayHotkey && !activeHotkey) {
      try { applyHotkey(settings.overlayHotkey) } catch { /* 衝突不擋讀取狀態 */ }
    }
    const models = listModels(providers)
    const imageModels = listModels(providers, 'image')
    const voiceModels = listModels(providers, 'realtime')
    const chosen = (rows, value) => (rows.some((row) => row.value === value) ? value : rows[0]?.value || '')
    const { searchKeys, ...rest } = settings
    const reveal = wanted
    wanted = ''
    return {
      reveal,
      settings: {
        ...rest,
        model: chosen(models, settings.model),
        imageModel: chosen(imageModels, settings.imageModel),
        voiceModel: chosen(voiceModels, settings.voiceModel),
        keys: { exa: Boolean(searchKeys.exa), tavily: Boolean(searchKeys.tavily), firecrawl: Boolean(searchKeys.firecrawl) }
      },
      models,
      imageModels,
      voiceModels,
      voice: { ...voice.getState(), owner: voiceOwner, threadId: voiceThreadId, ...screenWatch.state() },
      wake: wakeWord.status(),
      gaze: gaze.status(),
      wayland: require('./capture').isWayland(),
      home: os.homedir(),
      mainDir,
      channelsDir,
      schedules,
      categories,
      channels,
      bookmarks,
      busy: [...live.keys()],
      asking: [...new Set([...asks.values()].map((ask) => ask.threadId))]
    }
  }

  async function checkThread(id) {
    if (id !== DAILY && !(await library.read()).channels.some((row) => row.id === id)) throw fail('NO_THREAD', '找不到這個頻道')
  }

  async function open(id, before = 0) {
    await checkThread(id)
    const page = await readPage(library.sessionDir(id), Number.isSafeInteger(before) && before > 0 ? before : 0)
    if (before) return page
    return {
      items: withLive(id, page.items), before: page.before, busy: live.has(id),
      asks: [...asks.values()].filter((ask) => ask.threadId === id).map(publicAsk)
    }
  }

  function answer(askId, value) {
    const ask = asks.get(askId)
    if (!ask) return false
    cua?.allow(ask.threadId)
    closeAsk(ask, ask.kind === 'approve' ? value === true : String(value || '').slice(0, 4000))
    return true
  }

  async function stopThread(id) {
    cua?.releaseForeground(id)
    if (live.has(id) && host.running()) await host.request('stop', { threadId: id })
  }

  async function close(id) {
    if (live.has(id)) throw fail('BUSY', '還在做事，先按停止')
    dropHeld((row) => row.threadId === id)
    if (host.running()) await host.request('close', { threadId: id })
  }

  async function resources() {
    const [{ settings }, mcp, wakeDevices, gazeCameras] = await Promise.all([library.read(), listMcp(deps.mcp), wakeWord.listDevices(), gaze.listCameras()])
    return {
      memory: await memory.read(),
      memoryFile: memory.file,
      wakeDevices,
      gazeCameras,
      mcp: mcp.map(({ name }) => ({ name, on: !settings.offMcp.includes(name) })),
      skills: deps.skills().skills.filter((row) => row.enabled)
        .map(({ name, description }) => ({ name, description, on: !settings.offSkills.includes(name) }))
    }
  }

  function applyHotkey(nextAcc) {
    const clean = String(nextAcc || '').trim()
    if (clean === activeHotkey) return
    const prev = activeHotkey
    if (prev && deps.unregisterHotkey) {
      deps.unregisterHotkey(prev)
      activeHotkey = ''
    }
    if (!clean || !deps.registerHotkey) return
    const ok = deps.registerHotkey(clean, () => getOverlay().toggle('type'))
    if (!ok) {
      if (prev) {
        if (deps.registerHotkey(prev, () => getOverlay().toggle('type'))) activeHotkey = prev
      }
      // macOS 15 起，只用 Option／Shift 的組合系統可能不給
      if (isDarwin && !/Command|Control/.test(clean)) throw fail('HOTKEY_CONFLICT', '這組快捷鍵設不起來：macOS 可能不允許只用 Option 或 Shift，請加上 Command 或 Control')
      throw fail('HOTKEY_CONFLICT', `快捷鍵「${isDarwin ? clean.replace('CommandOrControl', 'Command').replace('Alt', 'Option') : clean}」已被其他程式佔用，請換一組`)
    }
    activeHotkey = clean
  }

  async function initBackground() {
    ensureDisplayWatch()
    const { settings } = await library.read()
    if (settings.overlayHotkey) {
      try { applyHotkey(settings.overlayHotkey) } catch (error) { console.warn('[axon] overlay hotkey:', error?.userMessage || error?.message || error) }
    }
    if (settings.wakeWordEnabled && wakeWord.isInstalled()) {
      wakeWord.applyConfig({ on: true, keyword: settings.wakeWordPhrase, device: settings.wakeWordDevice })
    }
    await loadGaze()
  }

  async function overlayState() {
    ensureDisplayWatch()
    await loadGaze()
    const [{ settings }, providers, page] = await Promise.all([library.read(), deps.providers(), open(DAILY)])
    const models = listModels(providers)
    const picked = models.find((row) => row.value === settings.model) || models[0] || null
    const voicePicked = pickVoiceModel(providers, settings.voiceModel)
    return {
      wayland: require('./capture').isWayland(),
      hasModel: Boolean(picked),
      hasVoiceModel: Boolean(voicePicked),
      voice: { ...voice.getState(), owner: voiceOwner, threadId: voiceThreadId, ...screenWatch.state() },
      gaze: gaze.status(),
      busy: page.busy,
      before: page.before,
      items: page.items,
      asks: page.asks
    }
  }

  async function startVoice(owner = 'overlay', threadId = DAILY) {
    const targetId = owner === 'overlay' ? DAILY : String(threadId || DAILY)
    await checkThread(targetId)
    const [{ settings }, providers] = await Promise.all([library.read(), deps.providers()])
    const model = pickVoiceModel(providers, settings.voiceModel)
    if (!model) {
      throw fail('NO_VOICE_MODEL', '尚未在設定 → 模型設定加入即時語音模型（例如 OpenRouter 的 google/gemini-4-live）')
    }
    // 等使用者答應用麥克風的時候，懸浮視窗可能已經收掉了；不擋的話會在背景接通並開始計費
    if (owner === 'overlay' && !overlayVisible && !snipping) return { status: 'idle', cancelled: true }
    if (voice.isActive() && (voiceOwner !== owner || voiceThreadId !== targetId)) voice.stop('switch_owner')
    voiceOwner = owner
    voiceThreadId = targetId
    wakeWord.setPaused(true)
    try {
      const res = await voice.start(model, { voice: settings.voiceName || '' })
      return { ...res, owner: voiceOwner, threadId: voiceThreadId, ...screenWatch.state() }
    } catch (error) {
      voiceOwner = ''
      wakeWord.setPaused(false)
      throw error
    }
  }

  function sendVoiceAudio(owner, b64) {
    if (voiceOwner !== owner) return false
    return voice.sendAudio(b64)
  }

  async function overlaySnip() {
    const wasOpen = Boolean(overlay?.isVisible())
    snipping = true
    if (wasOpen) overlay.hide()
    const restore = await tuckOwnWindows()
    await new Promise((resolve) => setTimeout(resolve, 70))
    let result = null
    try {
      result = await require('./region-snip').snipScreen()
    } finally {
      snipping = false
      restore()
      if (wasOpen) getOverlay().show('type')
    }
    return result
  }

  function openExternalUrl(raw) {
    const url = String(raw || '').trim()
    if (!/^https?:\/\//i.test(url)) return false
    deps.openExternal?.(url)
    return true
  }

  async function configure(patch) {
    ensureDisplayWatch()
    if (patch && Object.hasOwn(patch, 'overlayHotkey')) applyHotkey(patch.overlayHotkey)
    if (patch?.gazeEnabled) await gaze.ensureAssets()
    await library.configure(patch)
    if (patch && (Object.hasOwn(patch, 'wakeWordEnabled') || Object.hasOwn(patch, 'wakeWordPhrase') || Object.hasOwn(patch, 'wakeWordDevice'))) {
      const { settings } = await library.read()
      wakeWord.applyConfig({ on: settings.wakeWordEnabled, keyword: settings.wakeWordPhrase, device: settings.wakeWordDevice })
    }
    if (patch && (Object.hasOwn(patch, 'gazeEnabled') || Object.hasOwn(patch, 'gazeCamera') || Object.hasOwn(patch, 'gazeCalibration'))) {
      await applyGaze()
    }
    return state()
  }

  async function toggleGaze() {
    const { settings } = await library.read()
    // 出錯時按一下是再試一次，不是關掉
    const next = !settings.gazeEnabled || gaze.status().state === 'error'
    if (next && getDisplays().length < 2) {
      throw fail('SINGLE_DISPLAY', '目前只有單一螢幕，接上多螢幕時才會用到扭頭跟隨')
    }
    await configure({ gazeEnabled: next })
    return gaze.status()
  }

  return {
    state,
    open,
    send,
    stop: stopThread,
    answer,
    createChannel: async (input) => {
      const channelId = await library.createChannel(input)
      return { channelId, ...await state() }
    },
    updateChannel: async (id, patch) => {
      await library.updateChannel(id, patch)
      return state()
    },
    removeChannel: async (id) => {
      await close(id)
      bridge.dropNote(id)
      await library.removeChannel(id)
      return state()
    },
    createCategory: async (name) => {
      await library.createCategory(name)
      return state()
    },
    renameCategory: async (id, name) => {
      await library.renameCategory(id, name)
      return state()
    },
    removeCategory: async (id) => {
      await library.removeCategory(id)
      return state()
    },
    toggleBookmark: async (payload) => library.toggleBookmark(payload),
    removeBookmark: async (id) => library.removeBookmark(id),
    openOverlay: (mode = 'type') => { getOverlay().show(mode); return true },
    closeOverlay: () => { overlay?.hide(); return true },
    testGlow: () => {
      if (!getGlow().available) throw fail('NO_GLOW', 'Wayland 桌面不能在螢幕上畫亮邊')
      getGlow().flash(null)
      return true
    },
    overlayState,
    overlaySnip,
    openExternalUrl,
    voiceStart: (owner = 'overlay', threadId = DAILY) => startVoice(owner, threadId),
    voiceStop: () => { screenWatch.stop({ silent: true }); voiceOwner = ''; wakeWord.setPaused(false); return voice.stop('user') },
    voiceAudio: (owner, b64) => sendVoiceAudio(owner, b64),
    wakeInstall: async () => { await wakeWord.install(); return state() },
    wakeRemove: async () => { wakeWord.remove(); await library.configure({ wakeWordEnabled: false }); return state() },
    gazeCalibrate: async () => { await gaze.startCalibration(); return state() },
    gazeCancelCalibration: () => { gaze.cancelCalibration(); return gaze.status() },
    gazeClearCalibration: async () => configure({ gazeCalibration: null }),
    toggleGaze,
    openModelSettingsFromOverlay: () => {
      overlay?.hide()
      deps.focusModelSettings?.()
    },
    overlayOwns: (event) => Boolean(overlay?.owns(event)),
    overlayInteractive: (on) => { overlay?.setInteractive(on) },
    overlayCard: (rect) => { overlay?.setCard(rect) },
    overlayDragDisplay: (on) => { overlay?.dragDisplay(Boolean(on)) },
    openMainFromOverlay: () => {
      overlay?.hide()
      wanted = DAILY
      pageEmit({ type: 'reveal', id: DAILY })
      deps.focusMainApp?.()
    },
    initBackground,
    openFolder: async (id) => {
      const target = await library.find(id || DAILY)
      return target.cwd
    },
    openPlace: async (which) => {
      if (which === 'memory') await memory.ensure()
      const records = path.join(root, 'threads')
      if (which !== 'memory') fs.mkdirSync(records, { recursive: true })
      if (await deps.openPath(which === 'memory' ? memory.file : records)) throw fail('NO_OPEN', '打不開，電腦沒有可以開它的程式')
    },
    image: async (id, name) => { await checkThread(id); return readImage(library.sessionDir(id), String(name)) },
    cancelSchedule: async (id) => { dropHeld((row) => row.id === id); await schedule.cancel(id); return state() },
    checkSchedules: () => schedule.check(),
    configure,
    resources,
    saveMemory: (text, base) => memory.save(text, base),
    setViewing: (id) => { viewing = typeof id === 'string' ? id : '' },
    setEmitter: (fn) => { pageEmit = fn },
    setVoiceEmitter: (fn) => { pageVoiceEmit = fn },
    reveal: (id) => { wanted = id; pageEmit({ type: 'reveal', id }) },
    shutdown: async () => {
      if (activeHotkey && deps.unregisterHotkey) deps.unregisterHotkey(activeHotkey)
      activeHotkey = ''
      displayWatchOff?.()
      displayWatchOff = null
      gaze.shutdown()
      wakeWord.shutdown()
      cua?.shutdown()
      screenWatch.stop({ silent: true })
      voice.stop('shutdown')
      glow?.destroy()
      overlay?.destroy()
      schedule.stop()
      // Mac／Linux 的 bash 自成一組程序，代理程序關了它還會在背景跑，要先請它停；Windows 會一起收掉
      if (!isWindows && live.size && host.running()) {
        const stops = [...live.keys()].map((id) => host.request('stop', { threadId: id }))
        await Promise.race([Promise.allSettled(stops), new Promise((resolve) => setTimeout(resolve, 2000))])
      }
      host.stop()
      await saveQueuedVoice()
    }
  }
}

module.exports = { createAxonService }
