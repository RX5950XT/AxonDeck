'use strict'

const store = require('./store')
const terminal = require('./pty')
const links = require('./links')
const foreground = require('./foreground')
const editorBridge = require('./editor-bridge')
const clipboardImage = require('./clipboard-image')
const background = require('./background')
const claudeHooks = require('./claude-hooks')
const agentStatus = require('./agent-status')
const agents = require('../workspace/agents')
const { HostClient } = require('./host-client')
const { createActivity, shellCommandOpen } = require('./agent-activity')

/** Linux：直接 in-process node-pty；Windows 走 named pipe、macOS 走 Unix socket 的獨立宿主（App 重開終端機還在） */
const IN_PROCESS = process.platform === 'linux'

/** 複製上限：scrollback 5000 列 × 寬螢幕也到不了這麼多，擋的是 renderer 亂送 */
const CLIPBOARD_MAX_CHARS = 8 * 1024 * 1024

let client
let emit = () => {}
const activity = createActivity((event, payload) => (event === 'terminal:agent' ? agentStatus.fromGrok(payload) : emit(event, payload)))
const agentResume = require('./agent-resume').createTracker(store, agents, Date.now, () => (IN_PROCESS ? terminal.sessionStates() : getClient().request('list')),
  (states, terminals) => require('./agent-processes').identifySessions(states, terminals, agents.claudeHomes(), undefined, agentStatus.quit),
  (id, sessionId) => { void publishSession(id, sessionId) },
  async (terminals, live) => {
    if (!Array.isArray(live)) return
    const known = new Map(live.filter(item => item && item.id).map(item => [item.id, item]))
    if (!known.size) return
    const fresh = await store.list()
    const byId = new Map(fresh.map(item => [item.id, item]))
    for (const meta of terminals) {
      const state = known.get(meta.id)
      if (!state) continue
      const current = byId.get(meta.id) || meta
      if (shellCommandOpen(state)) void activity.follow(current)
      else activity.drop(meta.id)
    }
  })

/** 改綁時先讀對話標題再通知，分頁才不會先閃工作階段名稱。 */
async function publishSession(id, sessionId) {
  let title = ''
  let bound = null
  try {
    const meta = await store.get(id)
    bound = meta ? { ...meta, agentSessionId: sessionId } : null
    if (bound) title = await activity.titleOf(bound)
  } catch {
    title = ''
    bound = null
  }
  emit('terminal:session', { id, sessionId, title })
  if (bound?.preset === 'claude') agentStatus.bindClaude(id, sessionId)
  if (bound) void activity.follow(bound)
}

/** 指令真的結束才放開 AI 狀態。安靜逾時的 idle 仍可能是同一支 CLI。 */
function releaseFinished(payload) {
  if (!payload?.id || shellCommandOpen(payload)) return
  activity.drop(payload.id)
  agentStatus.ended(payload.id)
}

function getClient() {
  if (!client) client = new HostClient(require('electron').app.getPath('userData'), forward)
  return client
}

/**
 * 宿主送上來的事件轉給 renderer。
 *
 * 宿主講的 `title`／`cwd` 是**前景程式自己報的**（OSC 0/2 與 OSC 7），跟 store 裡
 * 使用者自己取的名字、開檔當下的工作目錄是兩回事——換個欄位名往上送，免得在
 * `listSessions` 的展開裡把 store 那份無聲蓋掉。
 *
 * @param {string} event
 * @param {object} payload
 */
function forward(event, payload) {
  require('../script-launch').noteTerminal(event, payload)
  if (event === 'terminal:data') {
    agentResume.touch()
    const reply = agentStatus.feed(payload.id, payload.data)
    if (reply) void rawWrite(payload.id, reply)
  }
  if (event !== 'terminal:status') { emit(event, payload); return }
  const { title, cwd, ...rest } = payload
  if (cwd) links.noteCwd(payload.id, cwd)
  // shell 提示字元回來（exitCode 從 null 變數字）或 pty 結束：Claude 已經不在了，含當掉沒送 SessionEnd。
  claudeHooks.noteStatus(payload)
  emit(event, { ...rest, osTitle: title || '', liveCwd: cwd || '' })
  releaseFinished(payload)
}

/** 不經過使用者輸入那條路（不算人回答、不算送出）。 */
function rawWrite(id, data) {
  if (IN_PROCESS) return terminal.writeSession(id, data)
  return getClient().request('write', { sessionId: id, data }).catch(() => false)
}

/** 這次開 App 已經補讀過的終端機 */
const recovered = new Set()

/**
 * App 關著的期間 CLI 報過的狀態我們沒聽到：從宿主留著的畫面紀錄補回最後一次。
 * 每格只補一次；讀不到就算了，下一次狀態變動自然會更新。
 * @param {object} item
 */
async function recoverStatus(item) {
  if (IN_PROCESS || recovered.has(item.id)) return
  recovered.add(item.id)
  // 舊的 JS 宿主沒帶尺寸會被縮成 80×24
  if (agentStatus.of(item.id).sure || (process.platform !== 'win32' && getClient().stale())) return
  const snapshot = await getClient().request('open', { sessionId: item.id, meta: item, editor: '', editorDir: '' }).catch(() => null)
  if (typeof snapshot?.buffer !== 'string') return
  // 上一個提示字元之前的是已經結束的程式報的，不算
  agentStatus.feed(item.id, snapshot.buffer.slice(Math.max(0, snapshot.buffer.lastIndexOf('\x1b]133;D;'))))
}

/**
 * Ctrl+G 會不會落在 App 自己的編輯分頁上：橋接命令建得起來，而且使用者沒有真的挑過
 * 編輯器。`VISUAL` 排在前面是因為 Claude Code 與 Codex 都先看它。
 *
 * `EDITOR=notepad` 不算挑過（那就是 CLI 沒設時的預設值）——實測使用者環境變數裡躺著
 * 這一條，Ctrl+G 就永遠彈記事本。
 * @returns {boolean}
 */
function bridgeTakesOver() {
  const picked = process.env.VISUAL || process.env.EDITOR
  return Boolean(editorBridge.shimCommand()) && !editorBridge.isRealEditor(picked)
}

let orphansClosed = false

/**
 * 專案已經從清單移除的終端機：畫面上沒有入口能再打開，卻會一直抓著資料夾讓使用者刪不掉。
 * 每次開 App 收一次。專案清單是空的就不動，免得清單讀壞時把全部終端機關掉。
 */
async function closeOrphans(items) {
  if (orphansClosed) return items
  orphansClosed = true
  try {
    const known = new Set(await require('../workspace/store').ids())
    const orphans = known.size ? items.filter(item => item.projectId && !known.has(item.projectId)) : []
    for (const item of orphans) await deleteSession(item.id)
    return orphans.length ? store.list() : items
  } catch {
    console.error('[terminal] ORPHAN_CLOSE_FAILED')
    return items
  }
}

async function listSessions() {
  const items = await closeOrphans(await store.list())
  const states = IN_PROCESS
    ? terminal.sessionStates()
    : (await getClient().request('list') || [])
  const byId = new Map(states.map(item => [item.id, item]))
  const follows = []
  for (const item of items) {
    if (byId.has(item.id)) await agentResume.begin(item, true)
    if (byId.has(item.id) && shellCommandOpen(byId.get(item.id))) {
      if (item.preset === 'claude') agentStatus.bindClaude(item.id, item.agentSessionId || item.claudeSessionId)
      follows.push(activity.follow(item), recoverStatus(item))
    } else activity.drop(item.id)
  }
  await Promise.all(follows)
  return Promise.all(items.map(async item => {
    const state = byId.get(item.id)
    if (state?.cwd) links.noteCwd(item.id, state.cwd)
    return {
      ...item,
      state: state?.state || 'stopped',
      exitCode: state?.exitCode ?? null,
      osTitle: state?.title || '',
      liveCwd: state?.cwd || '',
      agent: agentStatus.of(item.id),
      agentTitle: await activity.titleOf(item)
    }
  }))
}

/** 刪工作樹前只讀宿主快照；不掃 AI 紀錄，也不啟動新的宿主。 */
async function listRunningUnder(req) {
  const pathMod = process.platform === 'win32' ? require('path').win32 : require('path').posix
  if (typeof req?.path !== 'string' || !pathMod.isAbsolute(req.path) || /[\0\r\n]/.test(req.path)) {
    throw Object.assign(new Error('BAD_PATH'), { code: 'BAD_PATH', userMessage: '工作樹路徑不合法' })
  }
  const normalize = (value) => (process.platform === 'win32' ? pathMod.resolve(value).toLowerCase() : pathMod.resolve(value))
  const root = normalize(req.path)
  const prefix = root.endsWith(pathMod.sep) ? root : root + pathMod.sep
  const items = await store.list()
  // Linux 的終端機跑在 App 裡（沒有宿主程序）：直接讀 PTY 的狀態，不要去連 Windows 宿主
  const states = IN_PROCESS ? terminal.sessionStates() : await getClient().request('list')
  if (states !== null && !Array.isArray(states)) {
    throw Object.assign(new Error('HOST_STATE'), { code: 'HOST_STATE', userMessage: '讀不到終端機狀態，暫時無法移除工作樹' })
  }
  const byId = new Map(items.map(item => [item.id, item]))
  return (states || []).filter(state => ['running', 'idle'].includes(state?.state)).flatMap(state => {
    const meta = byId.get(state.id)
    const cwd = state.cwd || meta?.cwd
    if (typeof cwd !== 'string' || !pathMod.isAbsolute(cwd)) return []
    const target = normalize(cwd)
    if (target !== root && !target.startsWith(prefix)) return []
    return [{ id: state.id, title: meta?.renamed ? meta.title : state.title || meta?.title || '終端機', preset: meta?.preset || 'shell' }]
  })
}

/** 這顆終端機裡是不是還有程式在跑；不知道就回 null */
async function programAlive(id) {
  const states = IN_PROCESS ? terminal.sessionStates() : await getClient().request('list')
  const pid = (states || []).find(state => state.id === id)?.pid
  return Number.isSafeInteger(pid) ? require('./agent-processes').hasProgram(pid) : null
}

/**
 * `model` 只管這一次：改成先開空殼層，`snapshot.command` 交給呼叫端打。
 * 不能用 `/model 名稱`——Claude 會把它存成使用者以後的預設。已經在跑的不理會。
 */
async function openSession(id, cols, rows, model = '') {
  const meta = await store.get(String(id || ''))
  if (!meta) {
    const error = new Error('NO_SESSION')
    error.code = 'NO_SESSION'
    error.userMessage = '找不到這個工作階段'
    throw error
  }
  // Ctrl+G 的編輯器橋接：每次開 shell 都帶最新的那條命令過去（見 editor-bridge.js）。
  // 接不接手在這裡決定，宿主拿到空字串就完全不動 EDITOR／VISUAL。
  const editor = bridgeTakesOver() ? editorBridge.shimCommand() : ''
  const editorDir = editor ? editorBridge.shimDir() : ''
  // 對話檔不在就拿掉 claudeSessionId，宿主才不會打出 `claude --resume` 然後報找不到。
  let safe = await agentResume.prepare(meta)
  if (!safe.agentSessionId) safe = await claudeHooks.prepareResume(safe)
  const states = IN_PROCESS
    ? terminal.sessionStates()
    : (await getClient().request('list') || [])
  const existing = states.some(item => item.id === safe.id)
  await agentResume.begin(safe, existing)
  void activity.follow(safe)
  const bare = Boolean(model) && !existing
  const opened = bare ? { ...safe, preset: 'shell', agentSessionId: '', claudeSessionId: '' } : { ...safe }
  const snapshot = IN_PROCESS
    ? terminal.openSessionWithMeta(opened, cols, rows, editor, editorDir)
    : await getClient().request('open', { sessionId: safe.id, meta: opened, cols, rows, editor, editorDir }, true)
  if (snapshot?.cwd) links.noteCwd(meta.id, snapshot.cwd)
  noteSize(meta.id, cols, rows)
  const command = bare ? `${store.startupCommand(safe.preset, safe.claudeSessionId, safe.agentSessionId)} --model "${model}"` : ''
  return { ...snapshot, command, hasHistory: existing || Boolean(safe.agentSessionId || safe.claudeSessionId) }
}

/**
 * 跑著的宿主是不是舊版程式碼，以及現在收不收得起。
 *
 * 宿主活得比 App 久（更新只斷線），所以 `pty.js` 這一側的修正在使用者按下重新啟動
 * 之前完全不會生效——Ctrl+G 的編輯器橋接就是這樣整整幾版都沒作用。
 *
 * `busy` ＝還有跑著的 shell（`running`／`idle`）。沒有的話直接重開，不用煩使用者。
 * @returns {Promise<{ stale: boolean, busy: boolean }>}
 */
async function hostState() {
  if (IN_PROCESS) {
    const states = terminal.sessionStates()
    return {
      stale: false,
      busy: states.some(item => item.state === 'running' || item.state === 'idle')
    }
  }
  if (!await getClient().ensure(false)) return { stale: false, busy: false }
  const states = await getClient().request('list') || []
  return {
    stale: getClient().stale(),
    busy: states.some(item => item.state === 'running' || item.state === 'idle')
  }
}

/**
 * 收掉舊宿主再連一份新的。**跑著的 shell 會一起結束**：renderer 在 `busy` 時要先問過
 * 使用者（見 `terminal-page.js` 的 `checkHostRuntime`）。
 * @returns {Promise<boolean>}
 */
async function restartHost() {
  if (IN_PROCESS) return false
  if (!await getClient().ensure(false)) return false
  await agentResume.capture()
  return getClient().restart()
}

async function deleteSession(id) {
  const key = String(id || '')
  agentResume.forget(key)
  activity.drop(key)
  agentStatus.forget(key)
  recovered.delete(key)
  if (IN_PROCESS) terminal.forgetSession(key)
  else await getClient().request('forget', { sessionId: key })
  links.noteCwd(key, '')
  return store.remove(key)
}

async function writeSession(id, data) {
  if (typeof data !== 'string' || !data) return false
  const key = String(id || '')
  // AI 記錄「送到現有終端機」用固定 resume 指令；驗記錄所屬目錄後一起保存 metadata。
  const match = data.match(/^(claude --resume|codex resume(?: --no-daemon)?(?: --no-alt-screen)?|grok(?: --(?:fullscreen|minimal) --no-alt-screen)? --resume|agy --conversation|opencode(?: --mini)? --session) ([A-Za-z0-9_-]{6,64})\r?\n?$/)
  if (match) {
    const meta = await store.get(key)
    const agent = match[1].split(' ')[0]
    if (meta && store.isAgentSessionId(agent, match[2])) {
      try {
        const found = await agents.resume(meta.cwd, agent, match[2])
        await store.setAgentSession(key, agent, match[2])
        data = `${require('./agent-resume').commandForShell(meta.shell, found)}\r`
      } catch (error) {
        if (error?.code !== 'SESSION_NOT_FOUND') throw error
      }
    }
  }
  // 回答了提問 → working；Esc／Ctrl+C 中斷 → idle（中斷不會有 Stop hook）。
  claudeHooks.noteInput(key, data)
  const chunk = data.slice(0, terminal.MAX_WRITE_CHARS)
  if (IN_PROCESS) return terminal.writeSession(key, chunk)
  return getClient().request('write', { sessionId: key, data: chunk })
}

async function createSession(req = {}) {
  req = req || {}
  if (req.agentSessionId !== undefined) {
    if (!store.isAgentSessionId(req.preset, req.agentSessionId)) {
      const error = new Error('BAD_SESSION')
      error.code = 'BAD_SESSION'
      error.userMessage = '對話代碼不合法'
      throw error
    }
    await agents.resume(await store.normalizeCwdAsync(req.cwd), req.preset, req.agentSessionId)
  }
  return terminal.createSession(req)
}

/** 只收終端機 ID；對話與目錄由 main 的已驗證 metadata 取，不能讀別顆的記錄。 */
async function conversation(id, cursor) {
  const meta = typeof id === 'string' ? await store.get(id) : null
  if (!meta) throw Object.assign(new Error('NO_SESSION'), { code: 'NO_SESSION', userMessage: '找不到這個工作階段' })
  const knownAgent = meta.claudeSessionId && !meta.agentSessionId ? 'claude' : meta.preset
  if (!agents.AGENTS[knownAgent]) return { sessionId: '', turns: [], nextCursor: null }
  // 對話只在第一頁校正一次，後續分段不用重掃所有 CLI。
  if (!cursor) await agentResume.capture()
  const current = await store.get(id)
  const sessionId = current?.agentSessionId || current?.claudeSessionId
  const agent = current?.claudeSessionId && !current.agentSessionId ? 'claude' : current?.preset
  if (!sessionId || !agents.AGENTS[agent]) return { sessionId: '', turns: [], nextCursor: null }
  const page = await agents.sessionConversation(current.cwd, agent, sessionId, cursor)
  return { sessionId, agent, agentLabel: page.agentLabel, turns: page.turns, nextCursor: page.nextCursor }
}

/** 分頁旁的上下文用量；跟 `conversation` 一樣只收終端機 ID，對話由已驗證的 metadata 取。 */
async function contextUsage(id) {
  const meta = typeof id === 'string' ? await store.get(id) : null
  if (!meta) throw Object.assign(new Error('NO_SESSION'), { code: 'NO_SESSION', userMessage: '找不到這個工作階段' })
  const sessionId = meta.agentSessionId || meta.claudeSessionId
  const agent = meta.claudeSessionId && !meta.agentSessionId ? 'claude' : meta.preset
  if (!sessionId) return null
  try {
    return await require('../workspace/agent-context').contextUsage(meta.cwd, agent, sessionId)
  } catch (error) {
    if (error?.code === 'SESSION_NOT_FOUND') return null
    throw error
  }
}

/** OpenCode 全螢幕的文字不在 xterm 儲存格裡。外掛讀這個檔，把內部捲軸移到該則。 */
async function navJump(id, req) {
  const dir = require('node:path').join(require('electron').app.getPath('userData'), 'terminal-nav')
  return require('./nav-jump').requestJump(dir, String(id || ''), req)
}

/** 手機只看不調寬度時，要照現在的寬高畫 */
function noteSize(id, cols, rows) {
  if (cols && rows) emit('terminal:size', { id, cols, rows })
}

/** 背景 agent 的系統通知要叫視窗、切功能頁，那些在 main 手上：由 main 注入（`agent-notify.js`） */
let notifier = () => false

module.exports = {
  setEmitter(fn) {
    emit = typeof fn === 'function' ? fn : () => {}
    const userData = require('electron').app.getPath('userData')
    editorBridge.configure(userData)
    editorBridge.start((channel, payload) => emit(channel, payload))
    clipboardImage.configure(userData)
    if (IN_PROCESS) terminal.setEmitter((event, payload) => forward(event, payload))
  },
  setNotifier(fn) {
    notifier = typeof fn === 'function' ? fn : () => false
  },
  notifyAgent: (id, kind, title) => notifier(id, kind, title),
  // Ctrl+G 開的那個編輯分頁：renderer 只送得出 id，改哪個檔由 main 說了算。
  // 儲存只把內容留著，關掉分頁才真的送回終端機（見 editor-bridge.js）
  editorSave: (id, content) => editorBridge.save(id, content),
  editorCancel: (id) => editorBridge.cancel(id),
  // Windows 組建號（`10.0.26200` 的最後一段）給 xterm 的 `windowsPty`。放這裡不放 pty.js：
  // pty.js 是宿主檔，一改就得重開宿主（見 AGENTS.md「宿主活得比 App 久」）
  catalog: () => ({
    ...terminal.catalog(),
    // windowsPty 只給 Windows；Linux 若誤傳 buildNumber，xterm 會用錯 ConPTY 語意
    winBuild: process.platform === 'win32'
      ? (Number(require('os').release().split('.')[2]) || 0)
      : 0
  }),
  createSession,
  conversation,
  contextUsage,
  navJump,
  renameSession: terminal.renameSession,
  listSessions,
  listRunningUnder,
  hostState,
  restartHost,
  openSession,
  programAlive,
  deleteSession,
  writeSession,
  resolveLinks: links.resolveLinks,
  revealLink: links.revealLink,
  // Ctrl+G：橋接接手時根本不會有新視窗冒出來，不用再叫一支 PowerShell 去等
  raiseChildWindow: () => (bridgeTakesOver() ? false : foreground.raiseChildWindow()),
  // 貼上要讀的剪貼簿文字。renderer 的 `navigator.clipboard.readText()` 要視窗有焦點，
  // 沒焦點就 reject（症狀是「Ctrl+V 沒反應」）；main 這邊讀不受焦點影響。
  clipboardText: () => require('electron').clipboard.readText(),
  // 複製選取的文字。跟讀一樣走 main：renderer 的 `navigator.clipboard.writeText()` 要文件有焦點，
  // 放開滑鼠在別的地方（焦點在內建瀏覽器那顆 webview 上）就一聲不吭地失敗。
  clipboardWrite: (text) => {
    if (typeof text !== 'string') throw new Error('clipboard text must be a string')
    require('electron').clipboard.writeText(text.slice(0, CLIPBOARD_MAX_CHARS))
    return true
  },
  // 剪貼簿裡的截圖：落成 PNG、回一條路徑，終端機再把路徑貼進去（見 clipboard-image.js）。
  // 沒有圖片就回 null，呼叫端自己決定下一步。
  clipboardImage: () => clipboardImage.save(),
  // 終端機桌布：檔案在 main 手上，renderer 只拿得到 data: URI（見 background.js）
  backgroundImage: background.dataUri,
  adoptBackground: background.adopt,
  resizeSession: (id, cols, rows) => {
    noteSize(String(id || ''), cols, rows)
    return IN_PROCESS
      ? terminal.resizeSession(String(id || ''), cols, rows)
      : getClient().request('resize', { sessionId: String(id || ''), cols, rows })
  },
  killSession: (id) => IN_PROCESS
    ? terminal.killSession(String(id || ''))
    : getClient().request('kill', { sessionId: String(id || '') }),
  async disconnect() {
    try { await agentResume.capture() } catch { console.error('[terminal] AI_SESSION_SCAN_FAILED') }
    agentResume.stop()
    activity.stop()
    foreground.stop()
    editorBridge.stop()
    client?.disconnect()
    client = null
  }
}
