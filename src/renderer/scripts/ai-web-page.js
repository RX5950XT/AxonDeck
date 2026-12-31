import { electronAPI, setChatPaneMode } from './app.js'

/**
 * 網頁版 AI 對話（ChatGPT／Gemini／Claude／Grok／DeepSeek／Meta AI／Notebook／Flow／Flow Music／Antigravity 遠端）：官方網頁放進 <webview>（比照 Telegram 頁）。
 *
 * - 每一則就是側欄裡的一個對話（chats.json 的 `web`），跟 Local 一樣能多開、改名、搬資料夾。
 * - 同一家共用 `persist:ai-<site>` 登入分區：登入一次，該家每一則都是登入狀態（Notebook／Flow／Flow Music／Antigravity 用 Gemini 那個）。
 * - webview 換頁就回報 main 存成這則的網址（main 擋登入頁與別的網域），下次點、App 重開都回到原本那頁；
 *   分頁標題也回報，使用者沒改過名就拿來當側欄標題。
 * - 第一次打開才建；切換時保留頁面，關閉對話、當機、閒置超過 15 分鐘或背景超過 2 顆（`sleepIdleAiWeb`）才收掉，點回來照網址重建。
 * - 看著的那則、正在生成的、或剛切走 10 秒內每 2 秒看有沒有「停止」鈕（`pollAiWebStatus`）：有＝生成中；消失時沒在看＝完成未讀，交給側欄顯示；背景靜止頁不再輪詢。
 */

const HOMES = /** @type {Record<string, string>} */ ({
  chatgpt: 'https://chatgpt.com/',
  gemini: 'https://gemini.google.com/app',
  claude: 'https://claude.ai/new',
  grok: 'https://grok.com/',
  deepseek: 'https://chat.deepseek.com/',
  meta: 'https://www.meta.ai/',
  notebook: 'https://notebook.google.com/',
  flow: 'https://flow.google.com/',
  flowmusic: 'https://www.flowmusic.app/',
  antigravity: 'https://antigravity.google.com/remote',
  arena: 'https://llm-arena-opal.vercel.app/'
})
// 借用 Gemini 的登入分區：Google 帳號登入一次，這幾家都是登入狀態（main 的 ai-web.js SITES 也寫了同一份）
const SHARED_LOGIN = /** @type {Record<string, string>} */ ({ notebook: 'gemini', flow: 'gemini', flowmusic: 'gemini', antigravity: 'gemini' })
// Arena 只有一個（不像四家網頁版每按一次多一則）、不進對話清單，網址與標題不存
const ARENA_ID = '__arena'
// ponytail: 靠 Gemini 頁面的 class／屬性抓對話標題，改版就抓不到（退回不取標題，不會出錯）
const GEMINI_TITLE = `(document.querySelector('[data-test-id="conversation-title"], .conversation-title-container, .conversation.selected .conversation-title')?.textContent
  || document.querySelector('user-query .query-text, user-query')?.textContent || '').trim().slice(0, 60)`

// ponytail: 靠官方網頁的按鈕標籤認生成中，改版就抓不到（退回不顯示狀態，不會出錯）
const STOP_BUTTON = '[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"]'
// 只有「停止」或「停止回應／生成／串流」這類才算；停止聽寫、停止共用等別的停止鈕不算
const STOP_LABEL = String.raw`^\s*(stop|停止)\s*(generating|streaming|response|responding|model response|回應|回覆|生成|產生|串流)?\s*$`
// 藏起來（display:none／透明）或停用的不算：網頁常把停止鈕一直留在 DOM 裡只切顯示，
// 只看有沒有那個元素，開著的每一則（含剛開的首頁）都會被當成回應中
const IS_GENERATING = `[...document.querySelectorAll('${STOP_BUTTON}')].some((el) => !el.disabled
  && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  && (el.dataset.testid === 'stop-button' || new RegExp(${JSON.stringify(STOP_LABEL)}, 'i').test(el.getAttribute('aria-label') || '')))`
const STATUS_EVERY_MS = 2000
// 剛切走這段時間內仍繼續掃「停止鈕」，避免按完送出立刻切去別頁漏掉生成狀態；過了還沒在生成就不再喚醒背景頁
const RECENT_POLL_MS = 10_000
const SLEEP_AFTER_MS = 15 * 60 * 1000
const SWEEP_MS = 2 * 60 * 1000
// 背景最多同時保留幾顆沒在看的網頁 AI（不含正在看的那顆與 Arena），超過就從最久沒看且可收的開始釋放
const MAX_BG_LIVE = 2
// 在 webview 裡跑：重開後長得跟現在一樣才收。打到一半的字、還在生成、往上翻著舊對話，收了都會變樣，留著
const CAN_SLEEP_PROBE = `(() => {
  const fields = document.querySelectorAll('textarea, [contenteditable="true"]')
  if ([...fields].some((el) => (el.value ?? el.textContent ?? '').trim())) return false
  if (${IS_GENERATING}) return false
  const scrolled = (el) => el.scrollHeight - el.clientHeight > 80 && el.scrollHeight - el.scrollTop - el.clientHeight > 80
  const isScroller = (el) => /auto|scroll/.test(getComputedStyle(el).overflowY)
  const inner = [...document.querySelectorAll('main, main *, [class*="scroll" i]')].some((el) => scrolled(el) && isScroller(el))
  return !inner && !scrolled(document.scrollingElement)
})()`

/** 目前顯示的那一則 @type {{ id: string, site: string, url: string } | null} */
let current = null
/** @type {Map<string, { pane: HTMLElement }>} */
const live = new Map()
/** @type {Map<string, number>} */
const crashedAt = new Map()
/** 被切走或整頁隱藏的時間（目前正看著的那則不在裡面） @type {Map<string, number>} */
const hiddenAt = new Map()
/** 正在生成的那幾則 @type {Set<string>} */
const generating = new Set()
let paneVisible = true
let pageVisible = true
let listenersBound = false
let sweeping = false
let sweeper = 0
/** 標題變了要叫側欄重讀（chat-page 給） */
let onTitle = () => {}
/** 生成狀態變了告訴側欄（chat-page 給） @type {(id: string, state: 'running'|'done'|'') => void} */
let onStatus = () => {}

function host() {
  return document.getElementById('aiWebMain')
}

function isVisible() {
  const el = host()
  return paneVisible && pageVisible && !document.hidden && !!el && !el.classList.contains('hidden')
}

/** @param {string} id */
function isShowing(id) {
  return current?.id === id && isVisible()
}

function markAllHidden(now = Date.now()) {
  for (const id of live.keys()) {
    if (!isShowing(id) && !hiddenAt.has(id)) hiddenAt.set(id, now)
  }
}

function syncVisibility() {
  if (isVisible()) void showAiWeb()
  else markAllHidden()
}

function bindVisibilityListeners() {
  if (listenersBound) return
  listenersBound = true
  electronAPI.pages?.onVisibility?.((visible) => {
    pageVisible = visible
    syncVisibility()
  })
  document.addEventListener('visibilitychange', () => syncVisibility())
}

/** 主區切進／切離網頁版 AI 模式時由 app.js 同步 */
export function setAiWebPaneVisible(visible) {
  paneVisible = Boolean(visible)
  bindVisibilityListeners() // 視窗還沒顯現時先不建，要靠它在顯現後補建
  syncVisibility()
}

function build({ id, site, url }) {
  const pane = document.createElement('div')
  pane.className = 'ai-web-pane'
  pane.dataset.convId = id
  const view = /** @type {any} */ (document.createElement('webview'))
  // partition 建了就不能改，插入前設好。UA、權限、瀏覽器特徵在 main 依分區設（ai-web.js 的 setupSession）；
  // popup：登入小視窗留在 App，其他外部連結由 main 轉系統瀏覽器
  view.setAttribute('partition', `persist:ai-${SHARED_LOGIN[site] || site}`)
  view.setAttribute('allowpopups', '')
  const remember = (event) => {
    if (id === ARENA_ID) return
    if (!event.url.startsWith(new URL(HOMES[site]).origin)) return // 登入、OAuth 在別的網域
    if (current?.id === id) current = { ...current, url: event.url } // 當掉重建時接著這頁
    electronAPI.chat.setWebUrl(id, event.url).catch((error) => console.error('[ai-web] 存不了網址:', error))
  }
  view.addEventListener('did-navigate', remember)
  view.addEventListener('did-navigate-in-page', (event) => {
    if (event.isMainFrame) remember(event)
  })
  // 分頁標題回報給 main（只有在真正的對話頁才會被拿來當側欄標題）
  const reportTitle = async (title) => {
    if (id === ARENA_ID) return
    try {
      const text = site === 'gemini' ? (await view.executeJavaScript(GEMINI_TITLE)) || title : title
      if (await electronAPI.chat.setWebTitle(id, text, view.getURL())) onTitle()
    } catch (error) {
      console.error('[ai-web] 存不了標題:', error)
    }
  }
  view.addEventListener('page-title-updated', (event) => void reportTitle(event.title))
  // Gemini 的分頁標題永遠是「Google Gemini」，換到對話頁後隔一下再去頁面上讀標題
  if (site === 'gemini') {
    view.addEventListener('did-navigate-in-page', (event) => {
      if (!event.isMainFrame) return
      for (const ms of [2000, 10000]) setTimeout(() => void reportTitle(''), ms)
    })
  }
  // 當掉就收掉重建；一分鐘內又當一次就不自動重建（避免一直當一直重開），等使用者再點
  view.addEventListener('render-process-gone', () => {
    const again = Date.now() - (crashedAt.get(id) || 0) < 60_000
    crashedAt.set(id, Date.now())
    release(id)
    if (!again && isShowing(id)) void showAiWeb()
  })
  view.setAttribute('src', url || HOMES[site])
  pane.appendChild(view)
  host().appendChild(pane)
  if (!sweeper) {
    sweeper = window.setInterval(() => void sleepIdleAiWeb(Date.now()), SWEEP_MS)
    window.setInterval(() => void pollAiWebStatus(), STATUS_EVERY_MS)
  }
  const entry = { pane }
  live.set(id, entry)
  return entry
}

/** 收掉一則：網址早就存了，直接拿掉 webview（guest 程序跟著結束） */
export function releaseAiWeb(id) {
  release(id)
}

function release(id) {
  const entry = live.get(id)
  if (!entry) return
  live.delete(id)
  hiddenAt.delete(id)
  entry.pane.remove()
  if (generating.delete(id)) onStatus(id, '')
}

/** @param {string} id @param {number} now 只輪詢正在看、生成中、或剛切走還在寬限期的網頁 */
function shouldPoll(id, now) {
  if (id === ARENA_ID) return false
  if (isShowing(id) || generating.has(id)) return true
  const since = hiddenAt.get(id)
  return since !== undefined && now - since < RECENT_POLL_MS
}

/** 看正在看或生成中的網頁在不在生成；生成完使用者正看著就不算未讀 */
export async function pollAiWebStatus() {
  const now = Date.now()
  for (const [id, entry] of [...live]) {
    if (!shouldPoll(id, now)) continue
    let busy
    try {
      busy = await /** @type {any} */ (entry.pane.querySelector('webview')).executeJavaScript(IS_GENERATING)
    } catch {
      continue // 還沒載好或正在當機，下一輪再看
    }
    if (!live.has(id) || busy === generating.has(id)) continue
    if (busy) {
      generating.add(id)
      onStatus(id, 'running')
    } else {
      generating.delete(id)
      onStatus(id, isShowing(id) ? '' : 'done')
    }
  }
}

/** @param {any} view 確認頁面目前無聲、無草稿、沒在生成、沒上翻舊訊息 */
async function probeCanSleep(view) {
  try {
    return !view.isCurrentlyAudible() && (await view.executeJavaScript(CAN_SLEEP_PROBE)) === true
  } catch {
    return false // 還沒載好或正在當機，下一輪再看
  }
}

/** 收掉超過背景上限（MAX_BG_LIVE）的最舊網頁 AI，回傳收了幾則 */
async function trimExcessBg() {
  const bg = [...live.keys()]
    .filter((id) => id !== ARENA_ID && !isShowing(id))
    .sort((a, b) => (hiddenAt.get(a) ?? 0) - (hiddenAt.get(b) ?? 0))
  let excess = bg.length - MAX_BG_LIVE
  let slept = 0
  for (const id of bg) {
    if (excess <= 0) break
    const entry = live.get(id)
    if (!entry || isShowing(id)) continue
    if (!await probeCanSleep(entry.pane.querySelector('webview')) || isShowing(id) || !live.has(id)) continue
    release(id)
    slept++
    excess--
  }
  return slept
}

/**
 * 收掉太久沒看或超過背景上限的網頁版對話，回傳收了幾則。網址早就存在 chats.json，點回來由 openAiWeb 照網址重建。
 * @param {number} now
 */
export async function sleepIdleAiWeb(now) {
  if (sweeping || !live.size) return 0
  sweeping = true
  try {
    let slept = 0
    for (const [id, entry] of [...live]) {
      if (id === ARENA_ID || isShowing(id)) continue
      if (now - (hiddenAt.get(id) ?? now) < SLEEP_AFTER_MS) continue
      if (!await probeCanSleep(entry.pane.querySelector('webview')) || isShowing(id) || !live.has(id)) continue
      release(id)
      slept++
    }
    return slept + await trimExcessBg()
  } finally {
    sweeping = false
  }
}

/** 主區切到網頁模式時（app.js 的 setChatPaneMode）叫：顯示目前那一則，被收掉了就照網址重建 */
export async function showAiWeb() {
  if (!current || !isVisible()) return
  const now = Date.now()
  for (const [id, entry] of live) {
    entry.pane.hidden = id !== current.id
    if (id === current.id) hiddenAt.delete(id)
    else if (!hiddenAt.has(id)) hiddenAt.set(id, now)
  }
  document.getElementById('chatPanel')?.classList.toggle('is-arena', current.id === ARENA_ID)
  const entry = live.get(current.id) || build(current)
  entry.pane.hidden = false
  const bgCount = [...live.keys()].filter((id) => id !== ARENA_ID && id !== current.id).length
  if (bgCount > MAX_BG_LIVE) void sleepIdleAiWeb(now)
}

/**
 * 側欄點到網頁版對話（chat-page 的 openConversation 叫）
 * @param {{ id: string, web: { site: string, url: string } }} conv
 * @param {() => void} titleChanged
 * @param {(id: string, state: 'running'|'done'|'') => void} statusChanged
 */
export function openAiWeb(conv, titleChanged, statusChanged) {
  if (!conv?.web || !Object.hasOwn(HOMES, conv.web.site)) return
  current = { id: conv.id, site: conv.web.site, url: conv.web.url }
  onTitle = titleChanged
  onStatus = statusChanged
  setChatPaneMode('web') // 會回頭叫 showAiWeb
}

/** 要彈成獨立視窗：這邊那份收掉 */
export function releaseArena() {
  if (current?.id === ARENA_ID) current = null
  release(ARENA_ID)
}

/** 獨立視窗那份：Arena 改放進 #page-arena（AI 頁主區在這個視窗看不到） */
export function mountArenaPopup() {
  if (!host()) {
    const pane = document.createElement('div')
    pane.id = 'aiWebMain'
    pane.className = 'ai-web-main'
    document.getElementById('page-arena')?.append(pane)
  }
  openArena()
}

/** 側欄 Arena 鈕：切到唯一那個 Arena（第一次才建，之後切走切回都是同一頁） */
export function openArena() {
  current = { id: ARENA_ID, site: 'arena', url: '' }
  setChatPaneMode('web')
}
