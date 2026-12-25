'use strict'

const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { fail } = require('../user-error')
const { removeTreeSync } = require('../safe-rm')
const { listModels, pickModel, pickImageModel, listMcp } = require('./config')
const { createBridge } = require('./bridge')
const { readImage, saveImage } = require('./gallery')
const { createHostLink } = require('./host-link')
const { mergeItem, packUserText } = require('./items')
const { DAILY, MAIN_TITLE, createLibrary } = require('./library')
const { createMemory } = require('./memory')
const { buildPrompt } = require('./persona')
const { clock, createSchedule, describe } = require('./schedule')
const { readPage } = require('./transcript')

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
  let viewing = ''
  let overlayVisible = false
  let activeHotkey = ''
  /** @type {ReturnType<typeof import('./screen-glow').createScreenGlow> | null} */
  let glow = null
  /** @type {ReturnType<typeof import('./overlay').createOverlay> | null} */
  let overlay = null
  const getGlow = () => (glow ||= require('./screen-glow').createScreenGlow())
  const getOverlay = () => (overlay ||= require('./overlay').createOverlay({
    getTheme: deps.getTheme,
    onVisibility: (visible) => { overlayVisible = visible }
  }))
  const emit = (payload) => {
    pageEmit(payload)
    overlay?.sendEvent(payload)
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
    live,
    asks,
    dispatchToChannel: async (channelId, message) => {
      const queued = live.has(channelId)
      await start(channelId, { text: message, files: [], pictures: [], quotes: [], from: MAIN_TITLE })
      await library.touch(channelId)
      return { queued }
    }
  })

  const host = createHostLink({
    agentDir: path.join(root, 'pi'),
    isBusy: () => live.size > 0,
    onEvent: (event) => HOST_EVENTS[event.event](event),
    onRpc: (request) => RPC[request.method](request),
    onCrash: () => { for (const id of [...live.keys()]) finish(id, { failed: true, items: [{ key: `e${Date.now()}`, type: 'error', text: '助手程式突然關掉了，再送一次就會接著做。' }] }) }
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

  function pushItems(id, items) {
    const map = live.get(id)
    if (!map) return
    for (const item of items) {
      if (item.replaces) map.delete(item.replaces)
      mergeItem(map, item)
    }
    emit({ type: 'items', id, items })
  }

  function dropAsks(match) {
    for (const [askId, ask] of asks) {
      if (!match(ask)) continue
      asks.delete(askId)
      emit({ type: 'answered', id: ask.threadId, askId })
    }
  }

  function finish(id, { failed = false, items = [] }) {
    if (!live.has(id)) return
    if (items.length) pushItems(id, items)
    dropAsks((ask) => ask.threadId === id)
    // 還排著隊、模型沒看到的話（按了停止）：還給使用者
    const unsent = [...live.get(id).values()].filter((item) => item.waiting).map(({ key, text, quotes, files, images }) => ({ key, text, quotes: quotes || [], files, images }))
    live.delete(id)
    emit({ type: 'settled', id, unsent })
    tell(id, failed ? 'Axon 沒做完' : 'Axon 做完了')
    void runHeld(id)
  }

  const HOST_EVENTS = {
    items: ({ threadId, items }) => pushItems(threadId, items),
    settled: ({ threadId, failed }) => finish(threadId, { failed }),
    cancel: ({ rpc }) => dropAsks((ask) => ask.rpc === rpc)
  }

  const RPC = {
    ask: ({ threadId, rpc, args }) => new Promise((resolve) => {
      const ask = { id: crypto.randomUUID(), threadId, rpc, resolve, kind: args.kind, title: String(args.title), detail: args.detail || '', options: args.options || [] }
      asks.set(ask.id, ask)
      emit({ type: 'ask', id: threadId, ask: publicAsk(ask) })
      tell(threadId, ask.kind === 'approve' ? `Axon 要你同意：${ask.title}` : 'Axon 要問你')
    }),
    look: async ({ args }) => {
      const { settings } = await library.read()
      const onLook = settings.screenGlow === false ? undefined : (display) => getGlow().flash(display)
      return deps.look(args.window, { onLook })
    },
    convert: ({ args }) => deps.convert(args.path),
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
    readMain: ({ threadId, args }) => bridge.readMain(threadId, args),
    sendToChannel: ({ threadId, args }) => bridge.sendToChannel(threadId, args)
  }

  const publicAsk = ({ id, kind, title, detail, options }) => ({ id, kind, title, detail, options })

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
      if (row.kind === 'remind') { deps.notify(row.text, `提醒 · ${when}`, row.threadId, true); return }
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
        canMakeImage: Boolean(imageModel),
        memory: { file: memory.file, text: globalMem },
        channelMemory: channelMem,
        channelInfo: isMain ? null : { name: thread.name, category: catMap.get(thread.categoryId) || '' },
        channels: isMain ? channels.map((row) => ({ id: row.id, name: row.name, category: catMap.get(row.categoryId) || '', dir: row.dir })) : [],
        mainDir,
        mcp: allowed.map((row) => row.name)
      })
    }
  }

  /** 送一句話；忙的時候送就是插話 */
  async function send({ id = DAILY, ...raw } = {}) {
    const threadId = String(id || DAILY)
    const message = checkMessage(raw)
    await start(threadId, message)
    if (threadId !== DAILY) await library.touch(threadId)
    return threadId
  }

  async function start(threadId, message) {
    const thread = await library.find(threadId)
    const config = await buildConfig(thread)
    const fresh = !live.has(threadId)
    if (fresh) live.set(threadId, new Map())
    const pendingKey = `p${crypto.randomUUID()}`
    pushItems(threadId, [{ key: pendingKey, type: 'user', at: Date.now(), text: message.text, quotes: message.quotes, from: message.from || '', files: message.files, images: message.pictures, schedule: message.schedule, waiting: true, queued: !fresh }])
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
        message: packUserText({ text: message.text, quotes: message.quotes, from: message.from || '', files: message.files, images: names, schedule: message.schedule, now: nowText() })
      })
    } catch (error) {
      if (fresh) live.delete(threadId)
      throw error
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
    const chosen = (rows, value) => (rows.some((row) => row.value === value) ? value : rows[0]?.value || '')
    const { searchKeys, ...rest } = settings
    const reveal = wanted
    wanted = ''
    return {
      reveal,
      settings: { ...rest, model: chosen(models, settings.model), imageModel: chosen(imageModels, settings.imageModel), keys: { exa: Boolean(searchKeys.exa), tavily: Boolean(searchKeys.tavily), firecrawl: Boolean(searchKeys.firecrawl) } },
      models,
      imageModels,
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
    const map = new Map(page.items.map((item) => [item.key, item]))
    for (const item of live.get(id)?.values() || []) mergeItem(map, item)
    return {
      items: [...map.values()], before: page.before, busy: live.has(id),
      asks: [...asks.values()].filter((ask) => ask.threadId === id).map(publicAsk)
    }
  }

  function answer(askId, value) {
    const ask = asks.get(askId)
    if (!ask) return false
    asks.delete(askId)
    ask.resolve(ask.kind === 'approve' ? value === true : String(value || '').slice(0, 4000))
    emit({ type: 'answered', id: ask.threadId, askId })
    return true
  }

  async function close(id) {
    if (live.has(id)) throw fail('BUSY', '還在做事，先按停止')
    dropHeld((row) => row.threadId === id)
    if (host.running()) await host.request('close', { threadId: id })
  }

  async function resources() {
    const [{ settings }, mcp] = await Promise.all([library.read(), listMcp(deps.mcp)])
    return {
      memory: await memory.read(),
      memoryFile: memory.file,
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
      throw fail('HOTKEY_CONFLICT', `快捷鍵「${clean}」已被其他程式佔用，請換一組`)
    }
    activeHotkey = clean
  }

  async function initOverlayHotkey() {
    const { settings } = await library.read()
    if (!settings.overlayHotkey) return
    try { applyHotkey(settings.overlayHotkey) } catch (error) { console.warn('[axon] overlay hotkey:', error?.userMessage || error?.message || error) }
  }

  async function overlayState() {
    const [{ settings }, providers, page] = await Promise.all([library.read(), deps.providers(), open(DAILY)])
    const models = listModels(providers)
    const picked = models.find((row) => row.value === settings.model) || models[0] || null
    return {
      theme: deps.getTheme?.() || 'dark',
      hasModel: Boolean(picked),
      modelLabel: picked ? picked.id : '',
      busy: page.busy,
      items: page.items,
      asks: page.asks
    }
  }

  return {
    state,
    open,
    send,
    stop: async (id) => { if (live.has(id) && host.running()) await host.request('stop', { threadId: id }) },
    answer,
    createChannel: async (input) => {
      const channelId = await library.createChannel(input)
      return { channelId, ...await state() }
    },
    updateChannel: async (id, patch) => {
      await library.updateChannel(id, patch)
      return state()
    },
    pickChannelFolder: async (id) => {
      await checkThread(id)
      if (id === DAILY) throw fail('PROTECTED', '主對話資料夾不能更換')
      const dir = await deps.pickFolder()
      if (dir) {
        await close(id)
        await library.updateChannel(id, { dir })
      }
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
    testGlow: () => { getGlow().flash(null); return true },
    overlayState,
    overlayOwns: (event) => Boolean(overlay?.owns(event)),
    overlayInteractive: (on) => { overlay?.setInteractive(on) },
    openMainFromOverlay: () => {
      overlay?.hide()
      wanted = DAILY
      pageEmit({ type: 'reveal', id: DAILY })
      deps.focusMainApp?.()
    },
    initOverlayHotkey,
    openFolder: async (id) => {
      const target = await library.find(id || DAILY)
      if (await deps.openPath(target.cwd)) throw fail('NO_FOLDER', `打不開資料夾：${target.cwd}`)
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
    configure: async (patch) => {
      if (patch && Object.hasOwn(patch, 'overlayHotkey')) applyHotkey(patch.overlayHotkey)
      await library.configure(patch)
      return state()
    },
    resources,
    saveMemory: (text, base) => memory.save(text, base),
    setViewing: (id) => { viewing = typeof id === 'string' ? id : '' },
    setEmitter: (fn) => { pageEmit = fn },
    reveal: (id) => { wanted = id; pageEmit({ type: 'reveal', id }) },
    shutdown: () => {
      if (activeHotkey && deps.unregisterHotkey) deps.unregisterHotkey(activeHotkey)
      activeHotkey = ''
      glow?.destroy()
      overlay?.destroy()
      schedule.stop()
      host.stop()
    }
  }
}

module.exports = { createAxonService }
