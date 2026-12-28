import '../../../node_modules/@xterm/xterm/css/xterm.css'
import { setAdminCopy, adminCopy } from './terminal-admin-copy.js'
import { electronAPI, showToast, setChatPaneMode } from './app.js'
import { terminalStatusLabel, setTerminalStatuses } from './ws-terminal-status.js'
import { registerTermLinks, oscLinkHandler } from './term-links.js'
import { askConfirm } from './app-dialog.js'
import { splitForPty } from './term-write-chunks.js'
import { bindImeCaret, syncImeCaret } from './term-ime.js'
import { bindClickToCursor } from './term-click-cursor.js'
import { blockMouseReporting } from './term-mouse.js'
import { bindTermCopy, handleCopyKey } from './term-copy.js'
import { applyAppearance, normalizeAppearance, DEFAULT_TERM_BG_OPACITY } from './term-themes.js'
import { detectScreen, mergeState, strayLog, viewportLines } from './term-agent.js'
import { createTermAlerts } from './term-alerts.js'
import { terminalTabTitle } from './term-title.js'
import { bindConversationNav } from './term-conversation.js'
import { bindTermScrollbar, scrollAiViewport } from './term-scrollbar.js'
import {
  initWsTabs, showSurface, trackTerminal, ensureLiveTerminalTabs, paintTerminalTab, currentProjectId
} from './ws-tabs.js'
// renderer 沒有 bundler，但 xterm 有現成的 ESM 產物，相對路徑直接載就好：
// vendoring 只會多一份得跟著升級的複本（markdown.js 那條慣例同理）。
import { Terminal } from '../../../node_modules/@xterm/xterm/lib/xterm.mjs'
import { FitAddon } from '../../../node_modules/@xterm/addon-fit/lib/addon-fit.mjs'
import { SearchAddon } from '../../../node_modules/@xterm/addon-search/lib/addon-search.mjs'
import { Unicode11Addon } from '../../../node_modules/@xterm/addon-unicode11/lib/addon-unicode11.mjs'
import { WebglAddon } from '../../../node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs'
import { CONPTY_UNICODE } from './term-width.js'
import { zoomKey } from './key-hint.js'

/**
 * 終端機頁。
 *
 * 真相全在 main：shell 執行檔、啟動指令與工作目錄的驗證、忙碌判定、scrollback 都在
 * `src/main/terminal/`。這裡只負責畫面——把按鍵送過去、把回來的位元組寫進 xterm。
 *
 * 每個工作階段留一份自己的 Terminal 實例（切分頁只換顯示，畫面不重畫），
 * 實例活著的期間 main 送來的資料照收，所以切走再切回來不會漏字。
 *
 * **側欄沒有終端機清單**（那裡只列專案）：狀態徽章、未讀點、改名與刪除
 * 全在 `ws-tabs.js` 的分頁上，這裡只把 main 的狀態推過去。
 */

let initialized = false
let hostEl = null
let errorEl = null
let findEl = null
let findInput = null
let findCountEl = null

/** 終端機字級（Ctrl+滾輪／Ctrl+加減調的那個），跟 main 的 `sanitizeFontSize` 同一組上下限 */
const FONT_MIN = 8
const FONT_MAX = 40
const FONT_DEFAULT = 17
let fontSize = FONT_DEFAULT

/** 最多同時並排幾個工作階段。再多每一格就窄到看不出東西了。 */
const MAX_VISIBLE = 3
// 保留常用畫布，總數低於 Chromium 的 16 個 WebGL context 上限。
const MAX_RENDERERS = 8
let rendererUse = 0

/** @type {Array<{ id: string, title: string, shell: string, preset: string, cwd: string, state: string, exitCode: number | null }>} */
let items = []
let currentId = ''
let catalog = { shells: [], presets: [], maxSessions: 20, supportsAdmin: true, defaultShell: '' }

/**
 * @typedef {{
 *   term: Terminal, fit: FitAddon, search: SearchAddon, pane: HTMLElement, disposeIme: () => void,
 *   webgl: import('@xterm/addon-webgl').WebglAddon | null, rendererUsedAt?: number, strayLog?: string,
 *   conversation: ReturnType<typeof bindConversationNav>,
 *   seq: number, ready: boolean, writing: boolean, queue: Array<{ seq: number, data: string }>
 * }} Pane
 */
/** @type {Map<string, Pane>} */
const panes = new Map()

/**
 * 現在並排顯示哪幾個工作階段。長度 1 ＝一般的單格，2 以上就是分割顯示。
 * 第一個是「作用中」的那一格（`currentId`）。
 * @type {string[]}
 */
let visibleIds = []

/** 跑完但使用者不在看的階段 */
const unread = new Set()

/** 畫面判斷最多隔這麼久掃一次。Claude 重畫很密，每幀都掃一次沒有必要。 */
const SCREEN_MS = 300
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const screenTimers = new Map()
/**
 * CLI 自己報的狀態（`onAgent`／`list().agent`，見 `main/terminal/agent-status.js`）。
 * `state` 是 null 就退回畫面，再退回宿主的靜默計時。
 * @type {Map<string, AgentInfo>}
 */
const agentById = new Map()

/** @typedef {{ state: 'working' | 'waiting' | 'idle' | null, sure: boolean, kind: string, failed: boolean, background: boolean, holding: boolean, ended?: boolean }} AgentInfo */

/** @type {ResizeObserver | null} */
let resizeObserver = null

/**
 * main 的回覆一律是 { ok, data } / { ok, error }。
 * @param {Promise<{ ok: boolean, data?: any, error?: { message: string } }>} promise
 * @param {string} fallbackMessage
 * @returns {Promise<any>}
 */
async function call(promise, fallbackMessage) {
  const result = await promise
  if (result && result.ok) {
    showError('')
    return result.data
  }
  const message = result?.error?.message || fallbackMessage
  showError(message)
  throw new Error(message)
}

/**
 * @param {string} message
 */
function showError(message) {
  if (!errorEl) return
  errorEl.textContent = message
  errorEl.classList.toggle('hidden', !message)
}

// ===== 分頁上的狀態 =====

/**
 * 狀態徽章的文字。分頁上只有一顆點，滑過去才看得到這一行。
 * @param {{ state: string, exitCode?: number }} item
 * @returns {string}
 */
function stateLabel(item) {
  return terminalStatusLabel(displayed(item))
}

/**
 * 把一個工作階段現在的樣子推給分頁列。找不到（清單還沒同步）就不動。
 * @param {string} id
 */
/**
 * 分頁上顯示的名字。使用者自己改過就一定用他改的。沒改過時，有意義的 OSC 標題
 * （例如 `npm run build`）蓋過工作階段名稱；`grok` 這類通用名稱改用對話標題。
 * @param {{ renamed?: boolean, title?: string, osTitle?: string, agentTitle?: string }} item
 * @returns {string}
 */
function displayTitle(item) {
  return terminalTabTitle(item)
}

/** @param {string} id */
function trackedTitle(id) {
  const item = items.find((entry) => entry.id === id)
  return (item && displayTitle(item)) || '終端機'
}

// 忙碌圖示每秒換好幾個。去掉之後標題沒變，就不要重讀對話、也不要重掃程序。
const TITLE_SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●]/g
function stableTitle(title) {
  return String(title || '').replace(TITLE_SPINNER, '').replace(/\s+/g, ' ').trim()
}

function pushTabState(id) {
  const item = items.find((entry) => entry.id === id)
  if (!item) return
  const { state, exitCode, failed, background } = displayed(item)
  paintTerminalTab(id, {
    title: displayTitle(item),
    state,
    exitCode,
    failed,
    background,
    stateLabel: stateLabel(item),
    admin: Boolean(item.admin),
    // Linux 的 root 分頁要看得出來（Windows 沒有 badge，維持原樣）
    badge: item.admin ? adminCopy().badge : '',
    // 前景 shell 報到哪就顯示哪（OSC 7）；沒報過才退回開起來時的那個目錄
    cwd: item.liveCwd || item.cwd || '',
    split: isTerminalSplit(id),
    unread: unread.has(id),
    context: contextById.get(id) || null
  })
}

/** 終端機 ID → 綁定對話最後一輪的上下文用量 `{ used, max }` */
const contextById = new Map()

/**
 * 一輪結束或切到這格時重讀一次（用量只在回合邊界變，不必輪詢）。
 * @param {{ id: string, preset?: string, claudeSessionId?: string }} item
 */
async function refreshContext(item) {
  if (!item || (item.preset !== 'codex' && item.preset !== 'claude' && !item.claudeSessionId)) return
  const res = await electronAPI.terminal.context(item.id).catch(() => null)
  const next = res?.ok && res.data && Number.isFinite(res.data.used) ? res.data : null
  const prev = contextById.get(item.id) || null
  if (prev?.used === next?.used && prev?.max === next?.max) return
  if (next) contextById.set(item.id, next)
  else contextById.delete(item.id)
  pushTabState(item.id)
}

/** 側欄與分頁看到的是合併後的狀態，宿主原值留在 `item.state` */
function displayedItems() {
  return items.map(displayed)
}

/** 側欄與分頁共用這一份，兩邊的字和圖示才不會各說各話。 */
function displayed(item) {
  const { state: agent, kind, failed, background, ended } = infoOf(item.id)
  return {
    ...item,
    state: viewOf(item),
    title: displayTitle(item),
    // AI 還開著的時候，離開碼是上一條指令的，跟它無關
    exitCode: agent ? null : item.exitCode,
    isAi: agent !== null || (Boolean(item.preset) && item.preset !== 'shell' && item.exitCode == null && !ended),
    kind,
    failed,
    background
  }
}

/** 全部推一次（清單重讀之後） */
function pushAllTabStates() {
  setTerminalStatuses(displayedItems())
  for (const item of items) pushTabState(item.id)
}

/**
 * @param {unknown} state
 * @returns {'working' | 'waiting' | 'idle' | null}
 */
function asAgent(state) {
  if (state === 'working' || state === 'waiting' || state === 'idle') return state
  return null
}

/**
 * @param {string} id
 * @param {any} raw
 */
function rememberAgent(id, raw) {
  if (!id) return
  const state = asAgent(raw?.state)
  const prev = agentById.get(id)
  agentById.set(id, {
    state,
    sure: state !== null && raw.sure === true,
    kind: state === 'waiting' ? String(raw.kind || '') : '',
    failed: state === 'idle' && raw.failed === true,
    background: state === 'idle' && raw.background === true,
    holding: raw?.holding === true,
    // 報過狀態又沒了＝CLI 關了。macOS／Linux 的 shell 不報離開碼，只能靠這個知道
    ended: state === null && Boolean(prev && (prev.state !== null || prev.ended))
  })
  alerts.hold(id, raw?.holding === true)
}

const NO_AGENT = Object.freeze({ state: null, sure: false, kind: '', failed: false, background: false, holding: false })

/** @param {string} id @returns {AgentInfo} */
function infoOf(id) {
  return agentById.get(id) || NO_AGENT
}

/**
 * @param {{ id: string } | undefined} item
 * @returns {'working' | 'waiting' | 'idle' | null}
 */
function hookOf(item) {
  return item ? infoOf(item.id).state : null
}

/**
 * 沒開過 xterm 的工作階段不看畫面（scrollback 不在 renderer）。
 * 提示字元回來了（有離開碼，或 CLI 報過狀態又沒了）也不看：畫面上是已經關掉的 CLI 留下的字。
 * @param {{ id: string, state?: string, exitCode?: number | null, screen?: string | null }} item
 * @returns {'working' | 'waiting' | 'idle' | null}
 */
function screenOf(item) {
  if (!item || !panes.has(item.id)) return null
  if (infoOf(item.id).ended || (item.state === 'idle' && item.exitCode != null)) return null
  return asAgent(item.screen)
}

/**
 * @param {{ id: string, state?: string, agent?: string | null, screen?: string | null } | undefined} item
 * @returns {string}
 */
function viewOf(item) {
  if (!item) return 'stopped'
  return mergeState({ host: item.state, hook: hookOf(item), screen: screenOf(item), sure: infoOf(item.id).sure })
}

/**
 * 「人在看這一格」：並排的每一格都算，主區被聊天蓋住就不算。
 * @param {string} id
 * @returns {boolean}
 */
function isWatching(id) {
  // 功能頁各自一個 view：切到別頁時這頁的 DOM 還是 active，只有 document.hidden 會變
  return !document.hidden && visibleIds.includes(id)
    && document.getElementById('page-chat')?.classList.contains('active')
    && !document.getElementById('termMain')?.classList.contains('hidden')
    && !hostEl?.classList.contains('hidden')
}

/**
 * 從運行中掉到閒置或等人，才亮未讀、才通知工作區重讀 Git。
 * waiting 本身一直畫在分頁上，跟人在不在看無關。
 * @param {string} id
 * @param {string | null} prev
 */
function publishView(id, prev) {
  const item = items.find((entry) => entry.id === id)
  if (!item) return
  noteSettled(item, prev, viewOf(item))
  pushTabState(id)
  setTerminalStatuses(displayedItems())
}

/** 系統通知該不該跳看 `term-alerts.js`；這裡只告訴它狀態、人在不在看 */
const alerts = createTermAlerts({
  stateOf(id) {
    const item = items.find((entry) => entry.id === id)
    const view = viewOf(item)
    // Claude 真的在問會送 hook；hook 說閒置、畫面卻有選單，是它自己跳的問卷，算做完
    return view === 'waiting' && hookOf(item) === 'idle' ? 'idle' : view
  },
  isWatching: (id) => isWatching(id) && document.hasFocus(),
  send(id, kind) {
    const item = items.find((entry) => entry.id === id)
    if (item) electronAPI.terminal.notifyAgent(id, kind, displayTitle(item)).catch(() => {})
  }
})

/**
 * 純 shell 的指令跑完不通知，免得每個 `ls` 都叮一聲。
 * @param {{ id: string, preset?: string }} item
 * @returns {boolean}
 */
function isAgent(item) {
  return Boolean(item.preset && item.preset !== 'shell') || hookOf(item) !== null
}

/**
 * 運行中 → 閒置／等人：沒在看就亮未讀；是 agent 就交給 `alerts` 決定要不要跳系統通知。
 * @param {{ id: string, preset?: string }} item
 * @param {string | null | undefined} prev
 * @param {string} next
 */
function noteSettled(item, prev, next) {
  if (isAgent(item)) alerts.changed(item.id, prev, next)
  if (prev !== 'running' || (next !== 'idle' && next !== 'waiting')) return
  void refreshContext(item)
  if (!isWatching(item.id)) unread.add(item.id)
  document.dispatchEvent(new CustomEvent('ws:terminal-idle', { detail: { id: item.id } }))
}

/** 高度縮一列多久才還原；太短 CLI 只看得到最後的尺寸，不會重畫 */
const NUDGE_MS = 120

/**
 * agy 自己印出來的 log 會卡在輸入框裡，要等 resize 它才整片重畫：替它把高度抖一下。
 * 同一行只抖一次（對話內容剛好有這串字時才不會一直重畫）；不動寬度，免得舊內容重新折行。
 * @param {string} id
 * @param {Pane} entry
 * @param {string[]} lines
 */
function clearStrayLog(id, entry, lines) {
  const hit = strayLog(lines)
  if (!hit || entry.strayLog === hit) return
  entry.strayLog = hit
  void electronAPI.terminal.resize(id, entry.term.cols, entry.term.rows - 1)
  setTimeout(() => {
    if (panes.get(id) === entry) void electronAPI.terminal.resize(id, entry.term.cols, entry.term.rows)
  }, NUDGE_MS)
}

/**
 * @param {string} id
 */
function scanScreen(id) {
  const item = items.find((entry) => entry.id === id)
  if (!item) return
  const entry = panes.get(id)
  const lines = entry ? viewportLines(entry.term.buffer?.active, entry.term.rows || 0) : []
  if (entry && (item.preset === 'agy' || item.preset === 'shell')) clearStrayLog(id, entry, lines)
  const screen = entry ? detectScreen(lines, item.preset) : null
  if ((item.screen ?? null) === screen) return
  const prev = viewOf(item)
  item.screen = screen
  publishView(id, prev)
}

/**
 * @param {string} id
 */
function scheduleScreenScan(id) {
  // 已經排了就等那一次，不往後延：agy 在跑時輸出不會停，一直延就永遠看不到它在轉圈
  if (screenTimers.has(id)) return
  screenTimers.set(id, setTimeout(() => {
    screenTimers.delete(id)
    scanScreen(id)
  }, SCREEN_MS))
}

/**
 * `onStatus` 會先拆掉 event；有的訂閱把 event 留在第一個參數。兩邊都接。
 * @param {{ id?: string, state?: string | null } | null | undefined} payload
 * @param {{ id?: string, state?: string | null } | null | undefined} [extra]
 */
function onAgent(payload, extra) {
  const body = payload && typeof payload.id === 'string' ? payload
    : extra && typeof extra.id === 'string' ? extra
      : null
  if (!body) return
  noteFresh(body.id, { agent: body })
  const item = items.find((entry) => entry.id === body.id)
  const prev = item ? viewOf(item) : null
  const label = item ? stateLabel(item) : ''
  rememberAgent(body.id, body)
  if (!item || (viewOf(item) === prev && stateLabel(item) === label)) return
  publishView(body.id, prev)
}

/**
 * 分頁的右鍵選單按「重新命名」時走這裡。
 * @param {string} id
 * @param {string} title
 */
export async function renameTerminalSession(id, title) {
  const next = String(title || '').trim()
  const item = items.find((entry) => entry.id === id)
  if (!next || !item || next === item.title) return
  await call(electronAPI.terminal.rename(id, next), '改名失敗')
  await reloadList()
}

/**
 * 關掉終端機分頁＝真的把工作階段刪掉（側欄已經沒有清單接住它了）。
 * 二次確認與分頁本身的移除都在 `ws-tabs.js` 的 `closeTab`。
 * @param {string} id
 */
export async function deleteTerminalSession(id) {
  await call(electronAPI.terminal.delete(id), '刪除失敗')
  disposePane(id)
  agentById.delete(id)
  alerts.forget(id)
  unread.delete(id)
  if (currentId === id) currentId = ''
  await reloadList()
}

// ===== 終端機本體 =====

/** 目前的終端機外觀（配色 key／桌布檔名／桌布壓暗程度）與桌布的 `blob:` 網址 */
let appearance = normalizeAppearance({})
let backgroundUri = ''
/** `backgroundUri` 是哪個桌布檔解出來的 */
let backgroundName = ''

/**
 * main 給的 `data:` URI 換成 `blob:` 短網址。
 *
 * **不可以把 `data:` URI 直接塞進 CSS**：Chromium 的 CSS 值大約 2M 字元就滿了，
 * `setProperty` 超過就靜靜不做事（不丟例外、computed style 直接變 `none`）。
 * 3.2MB 的圖 base64 之後是 4.3M 字元，桌布就這樣整張消失，而且滑桿拉到哪都一樣——
 * 因為壓暗那一層是好的，只是沒有圖可壓。`blob:` 網址才幾十個字元，圖多大都不影響。
 *
 * @param {string} dataUri
 * @returns {string} `blob:` 網址；解不出來回空字串
 */
function toBlobUrl(dataUri) {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUri)
  if (!match) return ''
  try {
    const binary = atob(match[2])
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return URL.createObjectURL(new Blob([bytes], { type: match[1] }))
  } catch {
    return ''
  }
}

/**
 * 讀設定並把外觀套到所有已開的分頁上。設定頁改完會發 `axondeck:term-appearance`
 * 事件叫這支，切到終端機頁時也會再對一次（主題可能在別頁被切過）。
 *
 * 桌布的圖片本體不進 store：這裡拿到的是檔名，圖要跟 main 要。
 */
export async function refreshTerminalAppearance() {
  const [theme, image, opacity] = await Promise.all([
    electronAPI.store.get('termTheme', 'black'),
    electronAPI.store.get('termBgImage', ''),
    electronAPI.store.get('termBgOpacity', DEFAULT_TERM_BG_OPACITY)
  ])
  appearance = normalizeAppearance({ theme, image, opacity })
  // 每次切回 Agent 都會走到這裡：桌布檔名沒變就沿用，不再跟 main 拿幾 MB 的 base64 重解一次
  //（換圖一定換檔名，見 main/terminal/background.js）。實測這段佔切回時的 20ms 以上。
  if (appearance.image !== backgroundName || (appearance.image && !backgroundUri)) {
    const dataUri = appearance.image
      ? String((await electronAPI.terminal.background(appearance.image))?.data || '')
      : ''
    // 舊的那條要收掉，不然每次改外觀都留一份圖在記憶體裡
    if (backgroundUri) URL.revokeObjectURL(backgroundUri)
    backgroundUri = dataUri ? toBlobUrl(dataUri) : ''
    backgroundName = appearance.image
  }
  paintAppearance()
}

/** 上次刷到 xterm 上的選項；沒變就不重設（重設 theme 會讓 WebGL 整張字形貼圖重建） */
let paintedOptions = ''

/** 把目前的外觀刷到 `.term-host` 與每一個已開的 xterm 上 */
function paintAppearance() {
  const options = applyAppearance(hostEl, appearance, backgroundUri)
  const key = JSON.stringify(options)
  if (key === paintedOptions) return options
  paintedOptions = key
  for (const entry of panes.values()) {
    entry.term.options.allowTransparency = options.allowTransparency
    entry.term.options.theme = options.theme
    try { entry.webgl?.clearTextureAtlas() } catch { /* DOM renderer 沒有 atlas */ }
  }
  return options
}

/**
 * 新開一個分頁時要塞給 xterm 的配色與透明度。
 * @returns {{ theme: object, allowTransparency: boolean }}
 */
function themeOptions() {
  return applyAppearance(hostEl, appearance, backgroundUri)
}

/** @type {Map<string, Promise<any>>} 每個工作階段一條寫入鏈 */
const writeChains = new Map()

/**
 * 把使用者打的（或貼的）東西送進 PTY，超過單次上限就切段（見 `term-write-chunks.js`）。
 *
 * 一定要排隊：`terminal.write` 是非同步的 IPC，直接連發第二段可能先到，
 * 貼上的內容就會前後顛倒。
 *
 * @param {string} id
 * @param {string} data
 */
function writeToPty(id, data) {
  if (!data) return
  // Ctrl+G（BEL）＝ Claude Code 要開外部編輯器（Windows 上是記事本）。
  // 那個視窗會開在 App 後面（見 main 的 `terminal/foreground.js`），先請 main 準備抬它。
  if (data.includes('\x07')) void electronAPI.terminal.raiseChildWindow?.()
  alerts.input(id, data)
  takeFromPhone(id)
  let chain = writeChains.get(id) || Promise.resolve()
  for (const piece of splitForPty(data)) {
    chain = chain.then(() => electronAPI.terminal.write(id, piece)).catch(() => {})
  }
  writeChains.set(id, chain)
}

/**
 * @param {string} id
 * @returns {Pane}
 */
function initTerminalDrop(pane, term, id) {
  pane.addEventListener('dragover', (event) => {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
  })
  pane.addEventListener('drop', (event) => {
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (!files.length) return
    event.preventDefault()
    event.stopPropagation()
    const paths = files.map((file) => electronAPI.getPathForFile(file))
    if (paths.some((path) => !path || /[\x00-\x1f\x7f"]/.test(path))) {
      showToast('無法取得可貼上的本機路徑，請從檔案總管拖入', 'error')
      return
    }
    const shell = shellOf(id)
    const text = paths.map((path) => quotePath(path, shell)).join(' ') + ' '
    term.paste(text)
    term.focus()
  })
}

/**
 * 換上 WebGL renderer。
 *
 * 預設的 DOM renderer 把每一格字畫成一個 `<span>`，游標是帶 CSS `animation` 的那一顆——
 * **串流時那一列每一幀都被重建，動畫就每一幀從 0% 重來**，游標永遠跑不完一個閃爍週期，
 * 看起來就是在亂閃（AI CLI 的 spinner 一秒重畫好幾次，正是最糟的情況）。WebGL renderer
 * 把整個畫面畫在一張 canvas 上，游標閃爍走它自己的計時器，不受重繪影響。
 *
 * 顯示卡驅動更新、GPU 重置都會讓 context 掉；掉了就把 addon 收掉退回 DOM renderer
 * （xterm 自己會接手），**不能放著不管**——context 沒了畫面就是一片空白。
 *
 * @param {Terminal} term
 */
const webglTries = new WeakMap()

/** WebGL 探測結果（整頁一次）；null＝還沒探 */
let webglUsable = null
function canUseWebgl() {
  if (webglUsable !== null) return webglUsable
  // Linux／遠端／軟體渲染常把 WebGL2 拉進 blocklist；先探一下，失敗就留 DOM renderer。
  // 探一次就記住：每次重建畫布都開一個 canvas context 也是成本。沒有 canvas 可探（測試環境）就照常嘗試。
  try {
    const probe = document.createElement('canvas')
    webglUsable = Boolean(probe.getContext('webgl2') || probe.getContext('webgl'))
  } catch {
    webglUsable = true
  }
  return webglUsable
}

function attachRenderer(term) {
  if ((webglTries.get(term) || 0) > 3) return null
  if (!canUseWebgl()) return null
  try {
    const webgl = new WebglAddon()
    webgl.onContextLoss(() => {
      webgl.dispose()
      webglTries.set(term, (webglTries.get(term) || 0) + 1)
      const pane = [...panes.values()].find((entry) => entry.term === term)
      if (pane) pane.webgl = null
      requestAnimationFrame(() => {
        if (!term.element?.isConnected) return
        if (pane && !visibleIds.some(id => panes.get(id) === pane)) return
        const next = attachRenderer(term)
        if (pane) pane.webgl = next
      })
    })
    term.loadAddon(webgl)
    return webgl
  } catch {
    // 沒有 GPU（遠端桌面、`--disable-gpu`）：留著 DOM renderer，功能不受影響
    return null
  }
}

/**
 * 這一格是哪種 shell——引號規則不一樣（`cmd` 用雙引號，PowerShell 用單引號，WSL 還要換成 Linux 路徑）。
 * @param {string} id
 */
function shellOf(id) {
  return items.find((item) => item.id === id)?.shell || ''
}

/**
 * 一條本機路徑貼進終端機時該長什麼樣（跟拖放檔案同一套規則）。
 * @param {string} filePath
 * @param {string} shell
 */
function quotePath(filePath, shell) {
  if (shell === 'cmd') return `"${filePath}"`
  if (shell === 'wsl') {
    // WSL 裡 Windows 的 D: 是 /mnt/d；bash 單引號裡放不了單引號，要先收尾、跳脫、再開
    const unix = filePath.replace(/^([A-Za-z]):[\\/]/, (_, drive) => `/mnt/${drive.toLowerCase()}/`).replace(/\\/g, '/')
    return `'${unix.replace(/'/g, "'\\''")}'`
  }
  // macOS 的 zsh／bash／fish：單引號裡不能用 '' 跳脫，要收尾、跳脫、再開
  if (window.electronAPI?.isMac === true && shell !== 'pwsh' && shell !== 'powershell') {
    return `'${filePath.replace(/'/g, "'\\''")}'`
  }
  return`'${filePath.replace(/['\u2018-\u201b]/g, '$&$&')}'`
}

/**
 * 把剪貼簿貼進這一格：先文字，沒有文字才看有沒有**圖片**。
 *
 * **剪貼簿一定要跟 main 拿**：renderer 的 `navigator.clipboard.readText()` 要視窗有
 * 焦點，沒有焦點就直接 reject（背景視窗、剛從別的程式切回來、語音輸入模擬的 Ctrl+V），
 * 症狀是「Ctrl+V 完全沒反應」而且一聲不吭。main 的 `clipboard.readText()` 沒這個限制。
 *
 * **截圖不再丟 `^V` 給 CLI 自己去讀**：那條路只有少數 CLI 走得通，在 ConPTY 裡多半
 * 一聲不吭（使用者看到的就是「截圖貼不進去」）。改成 main 把圖存成 PNG、這裡貼那條
 * 路徑——Claude Code、Codex、Gemini CLI 看到圖片路徑都會自己把圖讀進去。存不起來
 * （剪貼簿是別的東西）才退回 `^V`，讓認得那顆鍵的 CLI 還有機會。
 *
 * @param {Terminal} term
 * @param {{ fallbackKey?: boolean, id?: string }} [opts] `fallbackKey`：都貼不出東西時
 *   要不要把 `^V` 轉給 CLI。右鍵貼上不需要。
 */
async function pasteFromClipboard(term, opts = {}) {
  const fallbackKey = opts.fallbackKey !== false
  let text = ''
  try {
    const result = await electronAPI.terminal.clipboardText()
    text = result?.ok ? String(result.data || '') : ''
  } catch {
    text = ''
  }
  if (text) {
    term.paste(text)
    return
  }
  if (await pasteClipboardImage(term, opts.id)) return
  if (fallbackKey) term.input('\x16', true)
}

/**
 * 剪貼簿裡的截圖 → PNG 檔 → 把路徑貼進輸入框。
 *
 * @param {Terminal} term
 * @param {string} [id] 這一格的工作階段（決定引號規則）
 * @returns {Promise<boolean>} 有沒有真的貼出東西
 */
async function pasteClipboardImage(term, id) {
  const api = electronAPI.terminal
  if (typeof api?.clipboardImage !== 'function') return false
  let saved = null
  try {
    const result = await api.clipboardImage()
    saved = result?.ok ? result.data : null
  } catch {
    saved = null
  }
  if (!saved?.path) return false
  term.paste(`${quotePath(saved.path, shellOf(id || currentId))} `)
  showToast('截圖已存成檔案並貼上路徑', 'info')
  return true
}

function createPane(id) {
  const nativeMouse = ['opencode', 'grok'].includes(items.find(item => item.id === id)?.preset)
  const pane = document.createElement('div')
  pane.className = 'term-pane'
  pane.dataset.id = id
  hostEl.appendChild(pane)
  // `term.open()` 要量得到尺寸才畫得出東西。掛在 display:none 的格子上會開出一個
  // 0×0 的終端機，第一段輸出（提示字元）就這樣消失了——所以先切成可見再 open。
  //
  // **這裡不可以改成呼叫 `paintPanes()`**：那支會把還沒登記進 `panes` 的 id 過濾掉
  // （新的這一格正是還沒登記的那個），結果就是開在一個 `display: none` 的格子上。
  for (const other of panes.values()) other.pane.classList.remove('is-active')
  pane.classList.add('is-active')
  hostEl.classList.remove('is-split')
  visibleIds = [id]

  const term = new Terminal({
    allowProposedApi: true,
    convertEol: false,
    cursorBlink: true,
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "微軟正黑體", monospace',
    fontSize,
    scrollback: 50000,
    smoothScrollDuration: 0,
    // CLI 送的 OSC 8 超連結：不給這個的話 xterm 會先跳系統的 confirm() 再 window.open()（見 term-links.js）
    linkHandler: oscLinkHandler(id),
    // 告訴 xterm 對面是 ConPTY（VS Code 也這樣設）：終端機拉高時 ConPTY 是在底下補空白列，
    // xterm 預設卻把 scrollback 拉回畫面——兩邊對不上，接下來的輸出就蓋錯列、畫面錯行
    // （舊組建號的 ConPTY 不會自己重排，xterm 也會跟著關掉重排）
    ...(catalog.winBuild ? { windowsPty: { backend: 'conpty', buildNumber: catalog.winBuild } } : {}),
    ...themeOptions()
  })
  const fit = new FitAddon()
  const search = new SearchAddon()
  term.loadAddon(fit)
  term.loadAddon(search)
  // 預設的字寬表是 Unicode 6 的：emoji 與一部分框線字元會被算成一格，
  // AI CLI 畫的方框就會歪掉。載了還要真的切過去，只 `loadAddon` 不會生效。
  // 接 ConPTY 時字寬要跟 ConPTY 一致，不然整片錯列、疊出重複的行（見 term-width.js）
  if (catalog.winBuild) {
    term.unicode.register(CONPTY_UNICODE)
    term.unicode.activeVersion = CONPTY_UNICODE.version
  } else {
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = '11'
  }
  const cliMouse = () => term.modes.mouseTrackingMode !== 'none'
  const screen = document.createElement('div')
  screen.className = 'term-screen'
  screen.dataset.id = id
  pane.append(screen)
  term.open(screen)
  blockMouseReporting(term, deltaY => applyFontSize(fontSize + (deltaY < 0 ? 1 : -1)))
  // 寫完一幀再看畫面底部（Claude 想很久時宿主的靜默計時會誤判成做完）
  term.onWriteParsed(() => scheduleScreenScan(id))
  // 全螢幕 CLI 只藏捲軸，**不改寬度**：Claude Code 按 Ctrl+G 開編輯器會進出一次
  // alternate screen，寬度跟著變就連送兩次 resize，ConPTY 與 xterm 各自重排舊內容，
  // CLI 照它記的行數重畫，畫面就疊出好幾份重複的行。
  term.onWriteParsed(() => {
    pane.classList.toggle('has-native-tui', term.buffer.active.type === 'alternate')
  })
  const webgl = attachRenderer(term)
  registerTermLinks(term, id)
  initTerminalDrop(screen, term, id)
  term.onData((data) => {
    writeToPty(id, data)
  })
  // 命中幾筆／現在第幾筆。addon 是每一格各一份，所以只有作用中那格的結果才畫上去。
  search.onDidChangeResults(({ resultIndex, resultCount }) => {
    if (!findCountEl || currentId !== id) return
    findCountEl.textContent = resultCount ? `${resultIndex + 1}/${resultCount}` : '沒有符合的'
  })

  term.attachCustomKeyEventHandler((event) => {
    if (event.isComposing) return true
    // 五家 AI 的一般畫面：PageUp／PageDown 翻頁、End 回最底（見 term-scrollbar.js）
    if (scrollAiViewport(term, event, items.find(item => item.id === id)?.preset)) return false
    // 複製：Windows 用 Ctrl+C／Ctrl+Shift+C／Ctrl+Insert；macOS 支援 Cmd+C（不搶 Ctrl+C 中斷）
    if ((!cliMouse() || term.hasSelection()) && handleCopyKey(term, event)) return false
    const isMac = window.electronAPI?.isMac === true
    if (isMac && event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.shiftKey && ['p', 'P'].includes(event.key) && !event.isComposing && event.keyCode !== 229) return false
      if (event.shiftKey && ['t', 'T', 'w', 'W'].includes(event.key)) return false
      if (!event.shiftKey && (event.key === 'f' || event.key === 'F')) {
        if (event.type === 'keydown') showFind(true)
        return false
      }
      if (!event.shiftKey && (event.key === 'k' || event.key === 'K')) {
        if (event.type === 'keydown') term.clear()
        return false
      }
      if (event.key === 'v' || event.key === 'V') {
        event.preventDefault()
        if (event.type === 'keydown' && !event.repeat) void pasteFromClipboard(term, { id })
        return false
      }
      if (['=', '+', '-', '_', '0'].includes(event.key)) {
        if (event.type === 'keydown') {
          if (event.key === '0') applyFontSize(FONT_DEFAULT)
          else applyFontSize(fontSize + (event.key === '-' || event.key === '_' ? -1 : 1))
        }
        return false
      }
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey) {
      if (event.shiftKey && ['p', 'P'].includes(event.key) && !event.isComposing && event.keyCode !== 229) return false
      // 切分頁／開關分頁交給工作區（workspace-page.js 的 onGlobalKeydown）。
      // xterm 收了只會送一個 Tab 或 ^T／^W 進 shell，跟使用者要的完全不同
      if (event.key === 'Tab') return false
      if (event.shiftKey && ['t', 'T', 'w', 'W'].includes(event.key)) return false
      // Ctrl+F 搜尋。PSReadLine 的 Windows 編輯模式沒有綁 Ctrl+F（實測
      // `Get-PSReadLineKeyHandler -Bound` 沒有這一條），拿來當搜尋不會擋到編輯。
      // Ctrl+Shift+F 也收：那是 Windows 終端機的習慣。
      if ((event.key === 'f' || event.key === 'F') && !(nativeMouse && term.buffer.active.type === 'alternate' && !event.shiftKey)) {
        if (event.type === 'keydown') showFind(true)
        return false
      }
      // Ctrl+V／Ctrl+Shift+V 由 main 讀文字或圖片。return false 只攔 xterm，
      // 還要取消瀏覽器的原生 paste，否則同一段會再貼一次；長按也不重貼。
      if (event.key === 'v' || event.key === 'V') {
        event.preventDefault()
        if (event.type === 'keydown' && !event.repeat) void pasteFromClipboard(term, { id })
        return false
      }
      // 字級：`=` 與 `+` 是同一顆，兩個 key 都要收
      if (['=', '+', '-', '_', '0'].includes(event.key)) {
        if (event.type === 'keydown') {
          if (event.key === '0') applyFontSize(FONT_DEFAULT)
          else applyFontSize(fontSize + (event.key === '-' || event.key === '_' ? -1 : 1))
        }
        return false
      }
    }
    // Alt+V 也當貼上：Claude Code 的說明把它列成「貼上圖片」的鍵，使用者照做按下去，
    // 不接的話 xterm 只會送出 `ESC v`（CLI 完全不認）。終端機本來沒有 Alt+V 這個用途。
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'v' || event.key === 'V')) {
      event.preventDefault()
      if (event.type === 'keydown' && !event.repeat) void pasteFromClipboard(term, { id })
      return false
    }
    // Esc 關搜尋列——**但只有搜尋列開著時才吞**，不然 AI CLI 收不到 Esc（那是中斷鍵）
    if (event.key === 'Escape' && findOpen()) {
      if (event.type === 'keydown') showFind(false)
      return false
    }
    if (event.key !== 'Enter' || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return true
    event.preventDefault()
    // 送 `ESC` ＋ `CR`（＝ Alt+Enter 的序列）。這是 Claude Code 的 `/terminal-setup`
    // 幫 VSCode／iTerm2 綁的同一個東西，Codex 那些 CLI 也認得。
    //
    // **不可以送 CSI u（`\x1b[13;2u`）**：那要終端機與 CLI 先協商過 kitty keyboard
    // protocol，xterm.js 不會宣告支援、CLI 也就不會啟用，於是那串序列會被當成一般字元，
    // 輸入框裡直接冒出 `[13;2u`——這就是使用者說的「Shift+Enter 不能換行」。
    if (event.type === 'keydown') term.input('\x1b\r', true)
    return false
  })
  // 輸入法的候選字視窗要跟著游標，而且組字期間不准被 CLI 的重畫拉走（見 `term-ime.js`）
  const disposeImeCaret = bindImeCaret(term)
  // 點一下輸入列就把游標移過去（見 `term-click-cursor.js`）
  const disposeClickCursor = bindClickToCursor(term)

  // 一般終端機的習慣：選起來就進剪貼簿；右鍵有選取就複製、沒有就貼上（見 `term-copy.js`）
  const disposeCopy = bindTermCopy(term, screen, () => void pasteFromClipboard(term, { fallbackKey: false, id }), cliMouse)
  // 右鍵是終端機自己的（貼上），不可以同時當成滑鼠事件轉給 CLI：AI CLI 開著 SGR 滑鼠回報時
  // 會收到右鍵，然後自己再貼一次系統剪貼簿——使用者看到的就是同一段貼了兩份。
  // 攔在 capture：xterm 的滑鼠處理掛在 pane 底下的 screen 元素上。
  for (const type of ['mousedown', 'mouseup']) {
    screen.addEventListener(type, (event) => {
      if (event.button !== 2) return
      if (cliMouse() && !event.shiftKey) return
      // 連 native 的焦點轉移一起擋：不然 textarea 會 blur 一次，CLI 收到假的失焦／回焦重畫
      event.preventDefault()
      event.stopPropagation()
    }, true)
  }

  // 分割顯示時點哪一格，哪一格就是作用中的那個（打字、resize、未讀點都跟著它走）。
  // 用 pointerdown 不用 click：選取文字放開時 click 不一定會來。
  pane.addEventListener('pointerdown', () => {
    if (currentId === id) return
    // 只換焦點，不重排：點一下就左右對調的話，正要點的東西會跑掉
    currentId = id
    unread.delete(id)
    paintPanes()
    pushTabState(id)
  })

  /** @type {Pane} */
  const conversation = bindConversationNav({
    pane, term, read: cursor => electronAPI.terminal.conversation(id, cursor), reload: () => restorePaneHistory(id),
    requestJump: (text, role, index) => electronAPI.terminal.navJump(id, { text, role, index }).then(result => result?.ok && result.data === true)
  })
  const disposeScrollbar = bindTermScrollbar({ pane, term })
  const disposeIme = () => { disposeImeCaret(); disposeClickCursor(); disposeCopy(); disposeScrollbar() }
  const entry = { term, fit, search, pane, disposeIme, conversation, webgl, seq: 0, ready: false, writing: false, queue: [] }
  panes.set(id, entry)
  // 登記好了才畫得出來（`order`、並排狀態都要有這一格在 `panes` 裡才算得出來）
  paintPanes()
  return entry
}

/**
 * 開／接回 PTY。main 在送出 open 前要先找可接續的對話，AI 終端機這段會等一陣子；
 * 期間版面一變，那次 resize 宿主還沒有這個工作階段就被丟掉（或被 open 帶的舊尺寸蓋回），
 * CLI 會照舊寬度畫在新寬度上，畫面就破了。回來時尺寸不同就補送一次。
 */
async function openPty(id, entry, message) {
  if (phoneSizes.has(id)) onPhoneSize({ id, ...phoneSizes.get(id) })
  const { cols, rows } = entry.term
  const snapshot = await call(electronAPI.terminal.open(id, cols, rows), message)
  if (entry.term.cols !== cols || entry.term.rows !== rows) {
    void electronAPI.terminal.resize(id, entry.term.cols, entry.term.rows)
  }
  return snapshot
}

/** CLI 內改選舊對話時，補回同一 xterm；PTY 與輸入不重啟，期間輸出先排隊。 */
async function restorePaneHistory(id) {
  const entry = panes.get(id)
  if (!entry) return
  if (entry.restoring) return entry.restoring
  if (!entry.ready) return
  entry.restoring = (async () => {
    entry.ready = false
    entry.pane.classList.add('is-restoring')
    try {
      await writeOutput(entry, '')
      const snapshot = await openPty(id, entry, '讀取終端機畫面失敗')
      if (panes.get(id) !== entry) return
      entry.term.reset()
      await entry.conversation.restore()
      if (snapshot.buffer) await writeOutput(entry, snapshot.buffer)
      entry.seq = snapshot.seq
    } finally {
      entry.ready = true
      if (panes.get(id) === entry) await drainOutput(entry)
      entry.pane.classList.remove('is-restoring')
    }
  })()
  try { await entry.restoring } finally { entry.restoring = null }
}

/**
 * 把 `visibleIds` 畫出來：哪幾格看得到、誰排在前面、要不要切成並排版面。
 *
 * 刻意**不搬 DOM**（每一格都留在 `#termHost` 底下不動）：搬 xterm 的節點等於讓它整份
 * 重新量尺寸，而順序用 CSS `order` 就排得出來。
 */
function paintPanes() {
  visibleIds = visibleIds.filter((id) => panes.has(id)).slice(0, MAX_VISIBLE)
  if (!visibleIds.length && currentId && panes.has(currentId)) visibleIds = [currentId]
  hostEl?.classList.toggle('is-split', visibleIds.length > 1)
  for (const [id, entry] of panes) {
    const at = visibleIds.indexOf(id)
    entry.pane.classList.toggle('is-active', at >= 0)
    entry.pane.classList.toggle('is-current', id === currentId && visibleIds.length > 1)
    entry.pane.style.order = at >= 0 ? String(at) : ''
    if (at >= 0) {
      entry.rendererUsedAt = ++rendererUse
      if (!entry.webgl) entry.webgl = attachRenderer(entry.term)
    }
  }
  // dispose 會同步重建 DOM renderer；只在超過上限時收最久沒看的背景格。
  const rendered = [...panes].filter(([, entry]) => entry.webgl)
  let excess = rendered.length - MAX_RENDERERS
  const inactive = rendered.filter(([id]) => !visibleIds.includes(id))
    .sort(([, a], [, b]) => (a.rendererUsedAt || 0) - (b.rendererUsedAt || 0))
  for (const [, entry] of inactive) {
    if (excess <= 0) break
    entry.webgl.dispose()
    entry.webgl = null
    excess--
  }
}

/**
 * 把某個工作階段加進（或移出）並排顯示。
 *
 * 加進來的那一格會變成作用中的那個——是使用者剛剛說要看它的。
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function toggleTerminalSplit(id) {
  const already = visibleIds.includes(id)
  if (already) {
    // 只剩自己就不用收了，收掉會變成一格都沒有
    if (visibleIds.length < 2) return
    visibleIds = visibleIds.filter((key) => key !== id)
    if (currentId === id) currentId = visibleIds[0]
  } else {
    if (visibleIds.length >= MAX_VISIBLE) {
      showToast(`最多並排 ${MAX_VISIBLE} 個終端機`, 'error')
      return
    }
    const keep = [...visibleIds]
    // 沒開過的先真的開起來（要跟 main 要一顆 pty 與畫面快照）。`openSession` 會把
    // 畫面切成只剩它一格，所以開完再把原本並排的那幾格接回去。
    if (!panes.has(id)) await openSession(id)
    if (!panes.has(id)) return
    visibleIds = [...keep.filter((key) => key !== id), id].slice(-MAX_VISIBLE)
    currentId = id
    unread.delete(id)
  }
  paintPanes()
  fitVisible()
  panes.get(currentId)?.term.focus()
  for (const key of [...visibleIds, id]) pushTabState(key)
}

/**
 * 這個工作階段現在有沒有被並排顯示（`ws-tabs.js` 畫右鍵選單要問）。
 * @param {string} id
 * @returns {boolean}
 */
function isTerminalSplit(id) {
  return visibleIds.length > 1 && visibleIds.includes(id)
}

/**
 * @param {string} id
 */
function disposePane(id) {
  const timer = screenTimers.get(id)
  if (timer) clearTimeout(timer)
  screenTimers.delete(id)
  const item = items.find((entry) => entry.id === id)
  if (item) item.screen = null
  const entry = panes.get(id)
  if (!entry) return
  panes.delete(id)
  writeChains.delete(id)
  visibleIds = visibleIds.filter((key) => key !== id)
  entry.disposeIme()
  entry.conversation.dispose()
  entry.term.dispose()
  entry.pane.remove()
  paintPanes()
}

/**
 * 顯示終端機那一格。**實際的切換交給 `ws-tabs.js`**——工作區主區現在還裝著
 * 編輯器與瀏覽器，各自 toggle 自己的 hidden 會互相疊在一起。
 * @param {boolean} on
 */
function showHost(on) {
  showSurface(on ? 'terminal' : 'empty')
}

/**
 * 點側欄某一列：沒開過就開一顆 pty，開過就把畫面切回來。
 * @param {string} id
 */
async function openSession(id, isActive = () => true) {
  const projectId = currentProjectId()
  // 換工作階段就把搜尋列收掉：命中的標示是畫在**上一格**的 addon 上，
  // 留著它只會在別的終端機上顯示一組跟畫面對不起來的計數。
  if (currentId !== id && findOpen()) showFind(false)
  // 聊天與工作區同頁：點終端機就是切到工作區主區（同步切 DOM，xterm 才量得到尺寸）
  setChatPaneMode('workspace')
  currentId = id
  // 未讀點當下就收，不等最後那次 reloadList（main 忙的時候要等上一兩秒）
  if (unread.delete(id)) pushTabState(id)
  showHost(true)
  // 先掛分頁再等 PTY。等的期間專案還原或對話載入會把畫面搶走，
  // 分頁沒掛上的話這顆就只剩側欄圖示，程序還在跑、點不回去。
  trackTerminal(id, trackedTitle(id))

  let entry = panes.get(id)
  const fresh = !entry
  // createPane 自己會把新格子切成可見（open 前必須量得到尺寸）
  if (!entry) entry = createPane(id)
  else {
    // 已經在並排裡的話只是把焦點換過去，不要把並排收掉
    if (!visibleIds.includes(id)) visibleIds = [id]
    paintPanes()
  }
  // 新開的那一格由下面的 `terminal.open` 直接帶尺寸過去；切回舊的要補一次 resize
  // （被藏起來的期間版面可能被拉過，見 `fitAndSync`）。
  if (fresh) fitPane(entry)
  else {
    fitAndSync(id, entry)
    try { entry.webgl?.clearTextureAtlas() } catch { /* DOM renderer 沒有 atlas */ }
    void entry.conversation.refresh()
  }
  const isCurrent = () => currentId === id && currentProjectId() === projectId
    && panes.get(id) === entry && !hostEl.classList.contains('hidden') && isActive()

  if (fresh) {
    // 舊對話＋畫面快照要寫好幾段，邊寫邊畫就是一路捲到底；寫完才顯示，直接停在最底
    entry.pane.classList.add('is-restoring')
    try {
      const snapshot = await openPty(id, entry, '開啟終端機失敗')
      // 掛上之後、快照回來之前收到的片段先排隊，免得順序顛倒；
      // 快照本身已含 seq 以前的內容，重疊的要丟掉。
      await entry.conversation.restore(snapshot.hasHistory !== false)
      if (snapshot.buffer) await writeOutput(entry, snapshot.buffer)
      entry.seq = snapshot.seq
      entry.ready = true
      await drainOutput(entry)
      entry.pane.classList.remove('is-restoring')
      void entry.conversation.refresh()
      scanScreen(id)
    } catch {
      const active = isCurrent()
      disposePane(id)
      if (active) {
        currentId = ''
        showHost(false)
      }
      await reloadList()
      return
    }
  }

  if (!isCurrent()) return
  entry.conversation.focus()
  try { localStorage.setItem('termLastSession', id) } catch { /* 版面偏好不影響工作階段 */ }
  // 分頁列要有這一格（還原專案分頁時也走這裡）
  trackTerminal(id, trackedTitle(id))
  await reloadList()
  if (!contextById.has(id)) void refreshContext(items.find((entry) => entry.id === id))
}

/**
 * @param {Pane} entry
 */
function fitPane(entry) {
  try {
    entry.fit.fit()
    syncImeCaret(entry.term)
  } catch {
    // 分頁還沒顯示、量不到尺寸；下次切過來會再 fit 一次
  }
}

/**
 * 手機正在用的終端機照手機的寬度畫；一顆終端機只有一種寬度，兩邊各量各的，CLI 會一直重排。
 * 在電腦上點那一格或打字就拿回來。
 * @type {Map<string, { cols: number, rows: number }>}
 */
const phoneSizes = new Map()

/** @param {string} id @param {Pane} entry */
function followPhone(id, entry) {
  const size = phoneSizes.get(id)
  if (size && (entry.term.cols !== size.cols || entry.term.rows !== size.rows)) entry.term.resize(size.cols, size.rows)
  syncImeCaret(entry.term)
}

function onPhoneSize({ id, cols, rows }) {
  if (cols && rows) phoneSizes.set(id, { cols, rows })
  else if (!phoneSizes.delete(id)) return
  const entry = panes.get(id)
  if (!entry) return
  entry.pane.classList.toggle('is-on-phone', phoneSizes.has(id))
  if (phoneSizes.has(id)) followPhone(id, entry)
  else if (visibleIds.includes(id)) fitAndSync(id, entry)
}

/** @param {string} id */
function takeFromPhone(id) {
  if (phoneSizes.has(id)) void electronAPI.remote.takeBack(id)
}

/**
 * 量這一格，欄列數真的變了才往 main 送 resize。
 *
 * **量完一定要走這支，不可以只 `fitPane`**：那一格被藏起來的期間（切到別的終端機、
 * 切去別頁）視窗或側欄可能被拉過，切回來這一量欄數就變了——沒通知 ConPTY 的話
 * 它還用舊寬度算折行，而 Claude Code／Codex 這類整畫面重畫的 CLI 會照舊寬度再貼
 * 一次，畫面上就是「狀態列出現兩份、右邊被切掉半行」。
 *
 * @param {string} id
 * @param {Pane} entry
 */
function fitAndSync(id, entry) {
  if (phoneSizes.has(id)) { followPhone(id, entry); return }
  const before = `${entry.term.cols}x${entry.term.rows}`
  fitPane(entry)
  // 畫布可能需要重畫，即使切回來的欄列數沒變。
  try { entry.term.refresh(0, entry.term.rows - 1) } catch { /* 還沒 open */ }
  // 拖側欄寬度時 ResizeObserver 一秒送幾十次，欄列數其實大多沒變：
  // 每一次都往 main 送 resize 等於連累 ConPTY 一起重排。
  if (`${entry.term.cols}x${entry.term.rows}` === before) return
  try { entry.webgl?.clearTextureAtlas() } catch { /* DOM renderer 沒有 atlas */ }
  void electronAPI.terminal.resize(id, entry.term.cols, entry.term.rows)
}

/**
 * 量看得到的每一格。並排時每一格都要各自 fit——只 fit 作用中那個的話，
 * 旁邊那格的 ConPTY 還以為自己有整個寬度，換行會全部亂掉。
 */
function fitVisible() {
  if (!hostEl || hostEl.classList.contains('hidden')) return
  for (const id of visibleIds) {
    const entry = panes.get(id)
    if (!entry) continue
    fitAndSync(id, entry)
  }
}

/**
 * 重建字形貼圖再整片重畫。WebGL 的字形貼圖偶爾會壞掉（GPU 閒置、視窗縮小再還原，
 * context 卻沒掉所以 `onContextLoss` 不會響），畫面就變成一堆碎字；以前只有拖側欄
 * 改了欄數才會順便清掉。視窗回到前景時主動清一次。
 */
function repaintVisible() {
  if (!hostEl || hostEl.classList.contains('hidden')) return
  for (const id of visibleIds) {
    const entry = panes.get(id)
    if (!entry) continue
    try {
      entry.webgl?.clearTextureAtlas()
      entry.term.refresh(0, entry.term.rows - 1)
    } catch { /* 還沒 open */ }
  }
}

/** ResizeObserver 一次拖曳會噴幾十發；合併到下一幀再量一次就夠 */
let fitFrame = 0
function scheduleFit() {
  if (fitFrame) return
  fitFrame = requestAnimationFrame(() => {
    fitFrame = 0
    fitVisible()
  })
}

// ===== 字級 =====

/**
 * 套用字級。**所有分頁一起改**：同一個終端機的每一格忽大忽小只會讓人分心。
 * 改完欄列數就變了，要重新 fit 並把輸入法游標對回去。
 *
 * @param {number} next
 * @param {boolean} [persist] 開頁時從 store 讀回來的那次不用再寫回去
 */
function applyFontSize(next, persist = true) {
  const size = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(Number(next) || FONT_DEFAULT)))
  if (size === fontSize) return
  fontSize = size
  for (const entry of panes.values()) entry.term.options.fontSize = size
  fitVisible()
  for (const entry of panes.values()) syncImeCaret(entry.term)
  if (persist) void electronAPI.store.set('termFontSize', size)
}

// ===== 搜尋 =====

/**
 * 命中的底色。**不要用 `--accent-primary` 當底色**：那是文字色系，壓在終端機的字底下
 * 讀不出來；用它的半透明版本當底、選中的那一筆再加深。
 * @returns {object}
 */
function findDecorations() {
  const css = getComputedStyle(document.documentElement)
  const accent = css.getPropertyValue('--accent-primary').trim() || '#78a3b5'
  return {
    matchBackground: 'rgba(120, 163, 181, 0.35)',
    matchBorder: 'transparent',
    matchOverviewRuler: accent,
    activeMatchBackground: accent,
    activeMatchBorder: 'transparent',
    activeMatchColorOverviewRuler: accent
  }
}

/**
 * 往前／往後找一筆。空字串就把既有的標示清掉（不然關掉搜尋列還留著一片高亮）。
 * @param {1 | -1} direction
 */
function runFind(direction) {
  const entry = panes.get(currentId)
  if (!entry) return
  const text = findInput?.value || ''
  if (!text) {
    entry.search.clearDecorations()
    if (findCountEl) findCountEl.textContent = ''
    return
  }
  const options = { decorations: findDecorations() }
  if (direction > 0) entry.search.findNext(text, options)
  else entry.search.findPrevious(text, options)
}

/**
 * @param {boolean} on
 */
function showFind(on) {
  if (!findEl) return
  findEl.classList.toggle('hidden', !on)
  if (on) {
    findInput?.focus()
    findInput?.select()
    runFind(1)
    return
  }
  // 關掉就把高亮收乾淨，再把鍵盤還給終端機
  panes.get(currentId)?.search.clearDecorations()
  if (findCountEl) findCountEl.textContent = ''
  panes.get(currentId)?.term.focus()
}

/** 搜尋列現在開著嗎（`refreshTerminalPage` 換分頁時要收掉） */
function findOpen() {
  return Boolean(findEl) && !findEl.classList.contains('hidden')
}

// ===== 生命週期 =====

/**
 * 清單是 main 在「送出那一刻」的快照；等它回來的期間推送事件可能已經更新過某幾欄。
 * 每次 reloadList 掛一個收集器，推送事件改了什麼就記一份，清單回來後疊回去——
 * 不然剛收到的「做完了」會被舊快照蓋回「運行中」。
 * @type {Set<Map<string, Record<string, unknown>>>}
 */
const freshSinks = new Set()

/**
 * @param {string} id
 * @param {Record<string, unknown>} fields
 */
function noteFresh(id, fields) {
  for (const sink of freshSinks) sink.set(id, { ...sink.get(id), ...fields })
}

async function reloadList() {
  const fresh = new Map()
  freshSinks.add(fresh)
  let next
  try {
    next = await call(electronAPI.terminal.list(), '讀取終端機清單失敗')
  } finally {
    freshSinks.delete(fresh)
  }
  // 「之前」要在清單回來之後才量：等待期間推送事件已經發過的「做完了」不可以再發一次
  const prevView = new Map(items.map((item) => [item.id, viewOf(item)]))
  const prevScreen = new Map(items.map((item) => [item.id, item.screen ?? null]))
  items = (Array.isArray(next) ? next : []).map((item) => ({ ...item, ...fresh.get(item.id) }))
  for (const item of items) {
    item.screen = panes.has(item.id) ? (prevScreen.get(item.id) ?? null) : null
    if (Object.prototype.hasOwnProperty.call(item, 'agent')) rememberAgent(item.id, item.agent)
  }
  for (const item of items) {
    if (!prevView.has(item.id) && isAgent(item) && viewOf(item) === 'running') alerts.expect(item.id)
    noteSettled(item, prevView.get(item.id), viewOf(item))
  }
  pushAllTabStates()
  ensureLiveTerminalTabs(items)
  checkHostRuntime()
}

/** 這次開 App 已經問過一次就不再煩人（拒絕了就是拒絕了） */
let hostChecked = false

/**
 * PTY 不在 App 裡，宿主是獨立程序、**更新不會把它換掉**——所以終端機那一側的修正
 * （`pty.js`／`status.js`／`store.js`）在宿主重開之前完全不會生效。實測有人的宿主
 * 從好幾版之前一直活著，新功能裝了也像沒裝。
 *
 * 沒有跑著的 shell 就直接重開，有的話問一次（重開會把它們一起結束）。
 */
async function checkHostRuntime() {
  if (hostChecked) return
  hostChecked = true
  const state = await electronAPI.terminal.hostState().catch(() => null)
  if (!state?.ok || !state.data?.stale) return
  if (state.data.busy) {
    const go = await askConfirm('終端機的背景程序還是舊版，要現在重新啟動嗎？', {
      desc: '它在 App 更新時刻意留著，所以新版的終端機修正還沒生效。重新啟動會把目前跑著的終端機一起關掉。',
      confirmText: '重新啟動'
    })
    if (!go) return
  }
  const result = await electronAPI.terminal.restartHost().catch(() => null)
  if (!result?.ok) { showToast('終端機背景程序重新啟動失敗'); return }
  await reopenPanes()
  await reloadList()
  showToast('終端機背景程序已重新啟動')
}

/** 宿主重開後舊格子連著的程序都不在了：全部收掉，正看著的那幾格照原本順序重開（其他的點到再開） */
async function reopenPanes() {
  const shown = hostEl?.classList.contains('hidden') ? [] : [...visibleIds]
  const focused = currentId
  for (const id of [...panes.keys()]) disposePane(id)
  if (!shown.length) return
  await openSession(shown[0])
  for (const id of shown.slice(1)) await toggleTerminalSplit(id)
  if (!panes.has(focused)) return
  currentId = focused
  paintPanes()
  panes.get(focused)?.term.focus()
}

/**
 * 背景視窗的 xterm 會把第一個 `write` 的 timer 節流到很晚，畫面就會一直空白。
 * 只有背景時走它現成的同步 parser；可見時仍保留 xterm 原本的非同步批次處理。
 * @param {Pane} entry
 * @param {string} data
 * @returns {Promise<void>}
 */
function writeOutput(entry, data) {
  const id = entry.pane?.dataset?.id || ''
  const arm = () => { if (id) scheduleScreenScan(id); entry.conversation?.changed() }
  if (document.hidden && typeof entry.term._core?._writeBuffer?.writeSync === 'function') {
    entry.term._core._writeBuffer.writeSync(data)
    arm()
    return Promise.resolve()
  }
  return new Promise((resolve) => entry.term.write(data, () => {
    arm()
    resolve()
  }))
}

/**
 * 每段輸出都等 xterm 解析完才推進 seq，快照和即時事件就不會互相略過。
 * @param {Pane} entry
 * @returns {Promise<void>}
 */
async function drainOutput(entry) {
  if (!entry.ready || entry.writing) return
  entry.writing = true
  try {
    while (entry.ready && entry.queue.length) {
      // 排隊的片段先接成一段再寫。AI CLI 串流時一秒有上百個小封包，
      // 逐段等 xterm 解析完＝每段都排一次 timer，畫面就是一格一格地跳。
      let seq = entry.seq
      let data = ''
      while (entry.queue.length) {
        const payload = entry.queue.shift()
        if (!payload || payload.seq <= seq) continue
        data += payload.data
        seq = payload.seq
      }
      if (!data) break
      await writeOutput(entry, data)
      entry.seq = seq
    }
  } finally {
    entry.writing = false
  }
}

/**
 * @param {{ id: string, seq: number, data: string }} payload
 */
function onData(payload) {
  const entry = panes.get(payload.id)
  if (!entry) return
  entry.queue.push(payload)
  void drainOutput(entry)
}

/**
 * @param {{ id: string, state: string, exitCode: number | null }} payload
 */
function onStatus(payload) {
  noteFresh(payload.id, {
    state: payload.state,
    exitCode: payload.exitCode,
    ...(payload.osTitle ? { osTitle: payload.osTitle, stableTitle: stableTitle(payload.osTitle) } : {}),
    ...(payload.liveCwd ? { liveCwd: payload.liveCwd } : {})
  })
  const item = items.find((entry) => entry.id === payload.id)
  // 清單還沒同步到這個階段（例如剛建立）：補讀一次，否則它的狀態永遠不會出現
  if (!item) {
    void reloadList().catch(() => {})
    return
  }
  const prev = viewOf(item)
  item.state = payload.state
  item.exitCode = payload.exitCode
  // 前景程式自己報的標題與工作目錄。**空的不要蓋回去**：清單只送「現在知道的」，
  // 收到一次空值就把好不容易撈到的標題洗掉，分頁名字會一直閃。
  if (payload.osTitle) {
    item.osTitle = payload.osTitle
    const stable = stableTitle(payload.osTitle)
    if (stable && stable !== item.stableTitle) {
      item.stableTitle = stable
      if (item.preset && item.preset !== 'shell') panes.get(payload.id)?.conversation.changed()
    }
  }
  if (payload.liveCwd) item.liveCwd = payload.liveCwd
  // 未讀與 Git 重讀看的是合併後的狀態（畫面／hook 還說在跑就不算做完）。
  // 「在不在看」的定義在 `isWatching`。
  publishView(payload.id, prev)
}

/**
 * @param {{ id?: string, title?: string } | null | undefined} item
 * @param {unknown} title
 * @returns {boolean}
 */
function rememberTitle(item, title) {
  if (!item || typeof title !== 'string') return false
  const next = title.trim()
  if ((item.agentTitle || '') === next) return false
  item.agentTitle = next
  return true
}

function onSession(payload) {
  if (typeof payload?.id === 'string') {
    noteFresh(payload.id, {
      ...(typeof payload.sessionId === 'string' ? { agentSessionId: payload.sessionId } : {}),
      ...(typeof payload.title === 'string' ? { agentTitle: payload.title.trim() } : {})
    })
  }
  const item = items.find((entry) => entry.id === payload?.id)
  if (item && typeof payload.sessionId === 'string') item.agentSessionId = payload.sessionId
  if (item && rememberTitle(item, payload?.title)) {
    pushTabState(item.id)
    setTerminalStatuses(displayedItems())
  }
  panes.get(payload?.id)?.conversation?.changed()
}

function onTitle(payload) {
  if (typeof payload?.id === 'string' && typeof payload.title === 'string') {
    noteFresh(payload.id, { agentTitle: payload.title.trim() })
  }
  const item = items.find((entry) => entry.id === payload?.id)
  if (!rememberTitle(item, payload?.title)) return
  pushTabState(item.id)
  setTerminalStatuses(displayedItems())
}

function initTerminalPage() {
  if (initialized) return
  initialized = true
  initWsTabs()

  hostEl = document.getElementById('termHost')
  errorEl = document.getElementById('termError')
  findEl = document.getElementById('termFind')
  findInput = /** @type {HTMLInputElement | null} */ (document.getElementById('termFindInput'))
  findCountEl = document.getElementById('termFindCount')

  // ── 搜尋列 ──
  findInput?.addEventListener('input', () => runFind(1))
  findInput?.addEventListener('keydown', (event) => {
    // 搜尋列的按鍵不可以漏回終端機（Enter 會被當成送出指令）
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return // 輸入法選字的 Enter 不算
    if (event.key === 'Enter') {
      event.preventDefault()
      runFind(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      showFind(false)
    }
  })
  document.getElementById('termFindPrev')?.addEventListener('click', () => runFind(-1))
  document.getElementById('termFindNext')?.addEventListener('click', () => runFind(1))
  document.getElementById('termFindClose')?.addEventListener('click', () => showFind(false))

  // ── 字級：Ctrl+滾輪。掛在 host 上而不是各分頁，並排時滾哪一格都一樣 ──
  hostEl?.addEventListener('wheel', (event) => {
    if (!zoomKey(event)) return
    event.preventDefault()
    applyFontSize(fontSize + (event.deltaY < 0 ? 1 : -1))
  }, { passive: false })

  hostEl?.addEventListener('pointerdown', (event) => {
    for (const [id, entry] of panes) if (entry.pane.contains(/** @type {Node} */ (event.target))) takeFromPhone(id)
  }, true)
  electronAPI.remote.onTermSize(onPhoneSize)
  void electronAPI.remote.heldSizes().then((result) => { if (result?.ok) result.data.forEach(onPhoneSize) })
  electronAPI.remote.onChanged(({ what }) => { if (what === 'terminals') void reloadList().catch(() => {}) })

  electronAPI.terminal.onData(onData)
  electronAPI.terminal.onStatus(onStatus)
  electronAPI.terminal.onAgent?.(onAgent)
  electronAPI.terminal.onSession?.(onSession)
  electronAPI.terminal.onTitle?.(onTitle)

  // Ctrl+G：CLI 要開編輯器改提示詞。main 那邊把它導到 App 自己的編輯分頁
  // （見 `terminal/editor-bridge.js`），這裡只負責把分頁開出來。
  electronAPI.terminal.onEditRequest?.((_event, payload) => {
    if (!payload?.id) return
    void import('./ws-tabs.js').then((mod) => mod.openPromptEditTab(payload))
  })

  // 外觀（配色＋桌布）先讀一次；設定頁存檔後會再發這個事件叫我們重讀
  void refreshTerminalAppearance()
  window.addEventListener('axondeck:term-appearance', () => void refreshTerminalAppearance())

  // 視窗或側欄寬度變了就重新量欄列數；xterm 不會自己跟著容器縮放
  resizeObserver = new ResizeObserver(() => scheduleFit())
  if (hostEl) resizeObserver.observe(hostEl)
  window.addEventListener('focus', repaintVisible)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') repaintVisible()
  })

  void (async () => {
    try {
      // 字級要在第一個分頁開起來之前讀好，不然會先用預設值畫一次再跳大小
      applyFontSize(await electronAPI.store.get('termFontSize', FONT_DEFAULT), false)
      catalog = await call(electronAPI.terminal.catalog(), '讀取設定失敗')
      setAdminCopy(catalog)
      await reloadList()
      await restorePreviousTerminals()
    } catch {
      // 訊息已顯示
    }
  })()
}

async function restorePreviousTerminals() {
  if (currentId || !items.length) return
  let lastId = ''
  try { lastId = localStorage.getItem('termLastSession') || '' } catch { /* 改用清單最後一個 */ }
  const last = items.find(item => item.id === lastId) || items[items.length - 1]
  const workspace = await import('./workspace-page.js')
  if (currentId || await workspace.restoreLastProject(last.projectId)) return
  if (currentProjectId()) return
  const unassigned = items.filter(item => !item.projectId)
  for (const item of unassigned) trackTerminal(item.id, displayTitle(item) || '終端機')
  const target = unassigned.find(item => item.id === last.id) || unassigned[unassigned.length - 1]
  if (target) await openSession(target.id)
}

/**
 * 給 `ws-tabs.js` 用：切到（或開啟）某個工作階段。
 * @param {string} id
 */
export async function openTerminalSession(id, isActive = () => true) {
  initTerminalPage()
  await openSession(id, isActive)
}

/**
 * 把文字貼進「現在有焦點的那一格終端機」（語音輸入用，見 `dictation.js` 的
 * `insertAtCaret`）。`term.paste` 走的是 xterm 自己的貼上路徑，bracketed paste
 * 開著時會照規矩包起來，AI CLI 才知道那是貼上不是逐字打的。
 * @param {string} text
 * @returns {boolean} 找不到有焦點的終端機就回 false（呼叫端會換別的方式）
 */
export function pasteIntoFocusedTerminal(text) {
  if (!document.activeElement?.closest?.('.term-screen')) return false
  const pane = /** @type {HTMLElement | null} */ (document.activeElement)?.closest?.('.term-pane')
  const entry = pane instanceof HTMLElement ? panes.get(pane.dataset.id || '') : null
  if (!entry || !text) return false
  entry.term.paste(text)
  return true
}

/**
 * 貼進指定的那一格（審查意見「貼到終端機」）；同樣走 `term.paste`，CLI 收到的是一次貼上。
 * @param {string} id
 * @param {string} text
 * @returns {boolean}
 */
export function pasteIntoTerminal(id, text) {
  const entry = panes.get(id)
  if (!entry || !text) return false
  entry.term.paste(text)
  entry.term.focus()
  return true
}

export function refreshTerminalPage() {
  initTerminalPage()
  // 主題（App 的深／淺色，或設定頁的終端機外觀）可能在別頁被切過
  void refreshTerminalAppearance()
  // 回到這一頁＝看到了目前這個階段，未讀點該清掉
  if (currentId) unread.delete(currentId)
  void reloadList()
  // 分頁剛顯示，這一幀才量得到尺寸。不把捲軸拉回最底，對話跳轉的位置才留得住。
  requestAnimationFrame(fitVisible)
}
