import { electronAPI, getChatPaneMode, setChatPaneMode } from './app.js'
import { navigateToPage } from './page-windows.js'
import { setIcon, toolIcon } from './ws-tool-icons.js'

/**
 * Chat 側欄最上面的入口（新增對話、Arena、Telegram）。
 * 「全部」打開面板：每個服務一列，點名字就開、開關決定要不要放在側欄、拖把手換順序。
 * 存的是「藏起來的」，以後新增入口預設會顯示；順序裡沒有的照預設排在後面。
 */
const HIDDEN_KEY = 'chatLaunchersHidden'
const ORDER_KEY = 'chatLaunchersOrder'
/** `pop`：只開一個、可以彈成獨立視窗的 */
const LAUNCHERS = Object.freeze([
  { id: 'local', label: 'Local', icon: 'local', note: '本機模型與 API' },
  { id: 'chatgpt', label: 'ChatGPT', icon: 'openai', note: 'OpenAI' },
  { id: 'gemini', label: 'Gemini', icon: 'gemini', note: 'Google' },
  { id: 'claude', label: 'Claude', icon: 'claude', note: 'Anthropic' },
  { id: 'grok', label: 'Grok', icon: 'grok', note: 'xAI' },
  { id: 'deepseek', label: 'DeepSeek', icon: 'deepseek', note: '深度求索' },
  { id: 'meta', label: 'Meta AI', icon: 'meta', note: 'Meta' },
  { id: 'notebook', label: 'Notebook', icon: 'notebook', note: 'Google・讀資料做筆記' },
  { id: 'flow', label: 'Flow', icon: 'flow', note: 'Google・生成影片' },
  { id: 'flowmusic', label: 'Flow Music', icon: 'flowmusic', note: 'Google・生成音樂' },
  { id: 'antigravity', label: 'Antigravity', icon: 'agy', note: 'Google・遠端寫程式' },
  { id: 'arena', label: 'Arena', icon: 'arena', note: '模型競技場', pop: true },
  { id: 'telegram', label: 'Telegram', icon: 'telegram', note: '聊天軟體', pop: true }
])

/** @type {Set<string>} */
let hidden = new Set()
/** @type {string[]} */
let order = []
/** 現在彈成獨立視窗的頁（main 的 pages:state） @type {string[]} */
let detached = []
/** @type {(() => void) | null} */
let closePanel = null
/** @type {() => unknown} 退回目前那則對話 */
let leavePane = () => {}

/** @returns {string[]} */
function load(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(saved) ? saved : []
  } catch {
    return [] // 沒有 storage 或內容壞掉：用預設
  }
}

function save() {
  try {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden]))
    localStorage.setItem(ORDER_KEY, JSON.stringify(order))
  } catch {
    // 沒有 storage 就只是這次有效
  }
}

const buttonOf = (id) => /** @type {HTMLElement | null} */ (document.querySelector(`#chatLaunchers [data-launcher="${id}"]`))
const sorted = () => {
  const rank = (id) => { const at = order.indexOf(id); return at < 0 ? LAUNCHERS.length + LAUNCHERS.findIndex((item) => item.id === id) : at }
  return [...LAUNCHERS].sort((a, b) => rank(a.id) - rank(b.id))
}

function paint() {
  const more = document.getElementById('chatLauncherEditBtn')
  for (const { id } of sorted()) {
    const el = buttonOf(id)
    if (!el) continue
    el.hidden = hidden.has(id)
    more?.before(el)
  }
}

// ── 「全部」面板 ──

function buildRow({ id, label, icon, note, pop }) {
  const row = document.createElement('li')
  row.className = 'launcher-row'
  row.dataset.id = id

  const grip = document.createElement('button')
  grip.type = 'button'
  grip.className = 'launcher-grip'
  grip.title = '拖曳或按上下鍵換順序'
  grip.setAttribute('aria-label', `移動 ${label}`)

  const go = document.createElement('button')
  go.type = 'button'
  go.className = 'launcher-open'
  go.title = pop ? `開啟 ${label}` : `用 ${label} 開新對話`
  const text = document.createElement('span')
  text.className = 'launcher-text'
  const name = document.createElement('span')
  name.textContent = label
  const desc = document.createElement('small')
  desc.textContent = note
  text.append(name, desc)
  go.append(toolIcon(icon), text)
  go.addEventListener('click', () => { closePanel?.(); buttonOf(id)?.click() })
  row.append(grip, go)

  if (pop) {
    const out = document.createElement('button')
    out.type = 'button'
    out.className = 'btn-icon launcher-pop'
    out.title = '開成獨立視窗'
    out.setAttribute('aria-label', `把 ${label} 開成獨立視窗`)
    setIcon(out, 'open')
    out.addEventListener('click', () => { closePanel?.(); void popOut(/** @type {'arena'|'telegram'} */ (id)) })
    row.append(out)
  }

  const show = document.createElement('input')
  show.type = 'checkbox'
  show.className = 'switch'
  show.checked = !hidden.has(id)
  show.title = '放在側欄'
  show.setAttribute('aria-label', `把 ${label} 放在側欄`)
  show.addEventListener('change', () => {
    hidden = new Set(show.checked ? [...hidden].filter((item) => item !== id) : [...hidden, id])
    save()
    paint()
  })
  row.append(show)
  return row
}

/** 把手：指標拖曳、鍵盤上下鍵都能換順序 @param {HTMLElement} list */
function bindReorder(list) {
  const commit = () => {
    order = [...list.children].map((row) => /** @type {HTMLElement} */ (row).dataset.id || '')
    save()
    paint()
  }
  list.addEventListener('pointerdown', (event) => {
    const grip = /** @type {HTMLElement} */ (event.target).closest('.launcher-grip')
    const row = /** @type {HTMLElement | null} */ (grip?.closest('.launcher-row') || null)
    if (!grip || !row || event.button !== 0) return
    event.preventDefault()
    row.classList.add('is-dragging')
    const move = (e) => {
      const over = [...list.children].find((el) => { const box = el.getBoundingClientRect(); return e.clientY >= box.top && e.clientY < box.bottom })
      if (!over || over === row) return
      const box = over.getBoundingClientRect()
      // 過了對方的中線才換，免得高度一樣時來回跳
      const after = e.clientY > box.top + box.height / 2
      if (after && over.nextElementSibling !== row) over.after(row)
      else if (!after && over.previousElementSibling !== row) over.before(row)
    }
    const end = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      row.classList.remove('is-dragging')
      commit()
    }
    // 掛在 window：換位置會把這一列搬走，掛在把手上的指標捕捉會跟著斷掉
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  })
  list.addEventListener('keydown', (event) => {
    const grip = /** @type {HTMLElement} */ (event.target).closest('.launcher-grip')
    const row = grip?.closest('.launcher-row')
    if (!row || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    if (event.key === 'ArrowUp') row.previousElementSibling?.before(row)
    else row.nextElementSibling?.after(row)
    if (grip instanceof HTMLElement) grip.focus()
    commit()
  })
}

/** @param {HTMLElement} anchor */
function openPanel(anchor) {
  if (closePanel) { closePanel(); return }
  const panel = document.createElement('div')
  panel.className = 'launcher-panel'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '全部服務')
  const head = document.createElement('p')
  head.className = 'launcher-head'
  const hint = document.createElement('span')
  hint.textContent = '點名字就開'
  const side = document.createElement('span')
  side.textContent = '放在側欄'
  head.append(hint, side)
  const list = document.createElement('ul')
  list.append(...sorted().map(buildRow))
  bindReorder(list)
  panel.append(head, list)
  document.body.append(panel)

  const box = anchor.getBoundingClientRect()
  const sidebar = anchor.closest('.chat-sidebar')?.getBoundingClientRect() || box
  panel.style.left = `${Math.max(8, Math.min(sidebar.left + 8, innerWidth - panel.offsetWidth - 8))}px`
  panel.style.top = `${Math.max(8, Math.min(box.bottom + 6, innerHeight - panel.offsetHeight - 8))}px`
  anchor.setAttribute('aria-expanded', 'true')

  const onPointer = (event) => { if (!panel.contains(event.target) && !anchor.contains(event.target)) closePanel?.() }
  const onKey = (event) => { if (event.key === 'Escape') { event.preventDefault(); closePanel?.(); anchor.focus() } }
  const onAway = () => closePanel?.()
  document.addEventListener('pointerdown', onPointer, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('blur', onAway)
  window.addEventListener('resize', onAway)
  closePanel = () => {
    closePanel = null
    document.removeEventListener('pointerdown', onPointer, true)
    document.removeEventListener('keydown', onKey, true)
    window.removeEventListener('blur', onAway)
    window.removeEventListener('resize', onAway)
    panel.remove()
    anchor.setAttribute('aria-expanded', 'false')
  }
  /** @type {HTMLElement | null} */ (panel.querySelector('.launcher-open'))?.focus()
}

// ── Arena、Telegram：只開一個 ──

const OPEN = {
  arena: () => import('./ai-web-page.js').then((m) => m.openArena()),
  telegram: () => setChatPaneMode('telegram')
}

/**
 * 主區這份收掉（網頁沒辦法搬到別的視窗），正看著就退回對話，再開獨立視窗。
 * @param {'arena'|'telegram'} page
 */
async function popOut(page) {
  const showing = page === 'telegram'
    ? getChatPaneMode() === 'telegram'
    : getChatPaneMode() === 'web' && !!document.querySelector('#chatPanel.is-arena')
  if (showing) await leavePane()
  if (page === 'telegram') await (await import('./telegram-page.js')).closeTelegramPanes()
  else (await import('./ai-web-page.js')).releaseArena()
  await navigateToPage({ page }, true)
}

/** @param {() => unknown} leave 退回目前那則對話 */
export function initChatLaunchers(leave) {
  leavePane = leave
  hidden = new Set(load(HIDDEN_KEY))
  order = load(ORDER_KEY)
  paint()
  electronAPI.pages?.onState((state) => { detached = state.detached })
  // 點一下：獨立視窗開著就叫到前面，否則在主區開；右鍵：彈成獨立視窗
  for (const page of /** @type {const} */ (['arena', 'telegram'])) {
    const btn = buttonOf(page)
    btn?.addEventListener('click', () => void (detached.includes(page) ? navigateToPage({ page }) : OPEN[page]()))
    btn?.addEventListener('contextmenu', (event) => { event.preventDefault(); void popOut(page) })
  }
  const edit = document.getElementById('chatLauncherEditBtn')
  edit?.addEventListener('click', () => openPanel(edit))
}
