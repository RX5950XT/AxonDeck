/**
 * 選一段日期的日曆（renderer）：一次兩個月，點開始、點結束就套用；上面一排是常用的範圍。
 * 顏色、圓角都吃主題變數。不用 `<input type="date">`：它跳出來的是系統畫的，跟 App 不同一套。
 *
 * 日期一律用 `YYYY-MM-DD` 字串進出（當地日期），同一種格式可以直接比大小。
 */

import '../styles/range-calendar.css'
import { setIcon } from './ws-tool-icons.js'

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const KEY_STEPS = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }

/** @param {string} tag @param {string} className @param {string} [text] @returns {HTMLElement} */
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** @param {Date} date */
export function dayString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** @param {string} day */
function parseDay(day) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** @param {string} day @param {number} count */
export function addDays(day, count) {
  const date = parseDay(day)
  return dayString(new Date(date.getFullYear(), date.getMonth(), date.getDate() + count))
}

/** 含頭尾共幾天 */
function countDays(from, to) {
  return Math.round((parseDay(to).getTime() - parseDay(from).getTime()) / 86400_000) + 1
}

/** 「12/28」，不是今年的就帶年份 @param {string} day */
export function shortDay(day) {
  const [year, ...rest] = day.split('-').map(Number)
  return (year === new Date().getFullYear() ? rest : [year, ...rest]).join('/')
}

/** 「12/1 – 12/28」；沒選是「不限」 @param {string} from @param {string} to */
export function rangeLabel(from, to) {
  if (!from && !to) return '不限'
  if (!from || !to) return from ? `${shortDay(from)} 之後` : `${shortDay(to)} 以前`
  return from === to ? shortDay(from) : `${shortDay(from)} – ${shortDay(to)}`
}

/** @returns {Array<[string, string, string]>} */
function presets() {
  const now = new Date()
  const today = dayString(now)
  const year = now.getFullYear()
  const monthStart = (offset) => dayString(new Date(now.getFullYear(), now.getMonth() + offset, 1))
  const monday = addDays(today, -((now.getDay() + 6) % 7))
  return [
    ['今天', today, today],
    ['昨天', addDays(today, -1), addDays(today, -1)],
    ['本週', monday, today],
    ['上週', addDays(monday, -7), addDays(monday, -1)],
    ['本月', monthStart(0), today],
    ['上個月', monthStart(-1), addDays(monthStart(0), -1)],
    ['今年', `${year}-01-01`, today],
    ['去年', `${year - 1}-01-01`, `${year - 1}-12-31`]
  ]
}

/** @type {HTMLElement | null} */
let panel = null
let state = { from: '', to: '', start: '', hover: '', month: new Date(), used: new Map(), clearable: false, onPick: (_from, _to) => {} }

function close() {
  if (panel?.matches(':popover-open')) panel.hidePopover()
}

function pick(from, to) {
  close()
  state.onPick(from, to)
}

/** 現在要塗成選取的那一段：選到一半時跟著滑鼠走 */
function selection() {
  if (!state.start) return [state.from, state.to]
  const end = state.hover || state.start
  return state.start <= end ? [state.start, end] : [end, state.start]
}

function onDay(day) {
  if (!state.start) {
    state = { ...state, start: day, hover: day }
    paint()
    return
  }
  const [from, to] = selection()
  pick(from, to)
}

/** 只換 class，不重建格子：滑鼠經過時每一格都會叫 */
function paint() {
  if (!panel) return
  const [from, to] = selection()
  for (const cell of panel.querySelectorAll('.rc-day')) {
    const { day } = cell.dataset
    cell.classList.toggle('is-in', Boolean(from) && day >= from && day <= to)
    cell.classList.toggle('is-from', day === from)
    cell.classList.toggle('is-to', day === to)
    cell.setAttribute('aria-pressed', String(Boolean(from) && day >= from && day <= to))
  }
  panel.querySelector('.rc-foot').textContent = state.start
    ? `${shortDay(state.start)} 開始，再點結束那天`
    : from ? `${rangeLabel(from, to)} · ${countDays(from, to)} 天` : '點開始那天'
}

/** @param {Date} month 該月 1 號 */
function monthGrid(month) {
  const box = el('div', 'rc-month')
  box.append(el('div', 'rc-month-title', `${month.getFullYear()} 年 ${month.getMonth() + 1} 月`))
  const grid = el('div', 'rc-grid')
  for (const name of WEEKDAYS) grid.append(el('span', 'rc-weekday', name))
  const today = dayString(new Date())
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
  for (let d = 1; d <= count; d += 1) {
    const day = dayString(new Date(month.getFullYear(), month.getMonth(), d))
    const cell = /** @type {HTMLButtonElement} */ (el('button', 'rc-day', String(d)))
    cell.type = 'button'
    cell.dataset.day = day
    cell.disabled = day > today
    cell.classList.toggle('is-today', day === today)
    if (d === 1) cell.style.gridColumnStart = String(((month.getDay() + 6) % 7) + 1)
    const used = state.used.get(day)
    if (used) cell.style.setProperty('--used', String(used))
    cell.classList.toggle('is-used', Boolean(used))
    grid.append(cell)
  }
  box.append(grid)
  return box
}

function navButton(name, label, step) {
  const btn = /** @type {HTMLButtonElement} */ (el('button', `btn-icon rc-nav is-${name}`))
  btn.type = 'button'
  btn.title = label
  btn.setAttribute('aria-label', label)
  setIcon(btn, name)
  btn.addEventListener('click', () => {
    const now = new Date()
    // 最右邊那個月最多到這個月
    const last = new Date(now.getFullYear(), now.getMonth() - 1, 1)
    const month = new Date(state.month.getFullYear(), state.month.getMonth() + step, 1)
    state = { ...state, month: month > last ? last : month }
    render()
  })
  return btn
}

function render() {
  const now = new Date()
  const next = new Date(state.month.getFullYear(), state.month.getMonth() + 1, 1)
  const quick = el('div', 'rc-presets')
  for (const [label, from, to] of [...(state.clearable ? [['不限', '', '']] : []), ...presets()]) {
    const btn = /** @type {HTMLButtonElement} */ (el('button', 'rc-preset', label))
    btn.type = 'button'
    btn.classList.toggle('is-active', !state.start && from === state.from && to === state.to)
    btn.addEventListener('click', () => pick(from, to))
    quick.append(btn)
  }
  const forward = navButton('forward', '下個月', 1)
  const nextYear = navButton('chevrons-right', '往後一年', 12)
  forward.disabled = nextYear.disabled = next.getFullYear() * 12 + next.getMonth() >= now.getFullYear() * 12 + now.getMonth()
  const months = el('div', 'rc-months')
  months.append(monthGrid(state.month), monthGrid(next),
    navButton('chevrons-left', '往前一年', -12), navButton('back', '上個月', -1), forward, nextYear)
  panel.replaceChildren(quick, months, el('div', 'rc-foot'))
  paint()
}

/** 用鍵盤走到某一天，超出這兩個月就翻頁 */
function focusDay(day) {
  if (day > dayString(new Date())) return
  let cell = panel.querySelector(`[data-day="${day}"]`)
  if (!cell) {
    const date = parseDay(day)
    const back = day < dayString(state.month)
    state = { ...state, month: new Date(date.getFullYear(), date.getMonth() - (back ? 0 : 1), 1) }
    render()
    cell = panel.querySelector(`[data-day="${day}"]`)
  }
  /** @type {HTMLElement} */ (cell)?.focus()
}

function onKeydown(event) {
  // 日曆開著時按鍵都是它的，別讓底下那頁也收到（檔案總管的 Enter 會開檔、方向鍵會換選取）
  event.stopPropagation()
  if (event.key === 'Escape') {
    // 只關日曆，不連底下的抽屜一起關（quota-bar.js 看 defaultPrevented）
    event.preventDefault()
    close()
    return
  }
  const day = event.target instanceof HTMLElement ? event.target.dataset.day : ''
  if (!day || !KEY_STEPS[event.key]) return
  event.preventDefault()
  focusDay(addDays(day, KEY_STEPS[event.key]))
}

function build() {
  panel = el('div', 'range-calendar')
  panel.setAttribute('popover', 'auto')
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '選一段日期')
  const dayOf = (event) => (event.target instanceof Element ? event.target.closest('.rc-day:not(:disabled)')?.dataset.day : '')
  panel.addEventListener('click', (event) => {
    const day = dayOf(event)
    if (day) onDay(day)
  })
  const follow = (event) => {
    const day = dayOf(event)
    if (!state.start || !day || day === state.hover) return
    state = { ...state, hover: day }
    paint()
  }
  panel.addEventListener('pointerover', follow)
  panel.addEventListener('focusin', follow)
  panel.addEventListener('keydown', onKeydown)
  document.body.append(panel)
}

/**
 * 在按鈕底下打開；已經開著就關掉。
 * @param {{ anchor: HTMLElement, from: string, to: string, used?: Map<string, number>, clearable?: boolean, onPick: (from: string, to: string) => void }} options
 *   `used`：哪幾天有資料（0～1，越大點越深）；`clearable`：多一顆「不限」，按了送回兩個空字串
 */
export function toggleRangeCalendar({ anchor, from, to, used = new Map(), clearable = false, onPick }) {
  if (!panel) build()
  if (panel.matches(':popover-open')) {
    close()
    return
  }
  const end = to ? parseDay(to) : new Date()
  state = { from, to, start: '', hover: '', used, clearable, onPick, month: new Date(end.getFullYear(), end.getMonth() - 1, 1) }
  render()
  // `source` 讓瀏覽器知道這顆按鈕是開它的人：再按一次不會先被「點外面」關掉又打開
  panel.showPopover({ source: anchor })
  const box = anchor.getBoundingClientRect()
  const left = Math.min(box.left, window.innerWidth - panel.offsetWidth - 8)
  panel.style.left = `${Math.round(Math.max(8, left))}px`
  panel.style.top = `${Math.round(Math.min(box.bottom + 6, window.innerHeight - panel.offsetHeight - 8))}px`
  /** @type {HTMLElement | null} */
  const first = panel.querySelector(`[data-day="${to || dayString(new Date())}"]`)
  first?.focus({ preventScroll: true })
}
