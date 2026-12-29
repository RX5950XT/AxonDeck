/** 共用的小零件：建元素、圖示、底部面板、詢問、提示、返回鍵。 */

import { toolIcon } from '@desk/ws-tool-icons.js'
import { native, on } from './bridge.js'

/** @param {string} tag @param {string} [className] @param {string} [text] */
export function el(tag, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

const SVG = 'http://www.w3.org/2000/svg'
/** 電腦版圖示表沒有的，同樣 24 格、細線 */
const EXTRA = {
  menu: ['M4 7h16', 'M4 12h11', 'M4 17h16'],
  back: ['m14.5 5-7 7 7 7'],
  next: ['m9.5 5 7 7-7 7'],
  down: ['m5 9.5 7 7 7-7'],
  send: ['M12 19V5.5', 'm5.5 12 6.5-6.5 6.5 6.5'],
  stop: ['M7 7h10v10H7z'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  gauge: ['M4.6 17.5a8.6 8.6 0 1 1 14.8 0', 'm12 13 3.6-4.2', 'M12 13h.01'],
  bubbles: ['M20 14.5a2 2 0 0 1-2 2H9l-4.5 3.5V6.5a2 2 0 0 1 2-2H18a2 2 0 0 1 2 2z'],
  file: ['M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z', 'M13.5 3.5V9H19'],
  branch: ['M7 4v11', 'M7 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M17 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M17 9c0 4-4 5.5-7.6 6.8'],
  search: ['M10.8 17.6a6.8 6.8 0 1 0 0-13.6 6.8 6.8 0 0 0 0 13.6z', 'm20 20-4.4-4.4'],
  camera: ['M4 8.5a2 2 0 0 1 2-2h2l1.5-2.2h5L16 6.5h2a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z', 'M12 15.6a3.3 3.3 0 1 0 0-6.6 3.3 3.3 0 0 0 0 6.6z'],
  at: ['M15.6 12a3.6 3.6 0 1 1-7.2 0 3.6 3.6 0 0 1 7.2 0z', 'M15.6 8.4v4.8a2.2 2.2 0 0 0 4.4 0V12a8 8 0 1 0-3.2 6.4'],
  slash: ['M15.5 4.5 8.5 19.5'],
  qr: ['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h2.5v2.5H14z', 'M20 14v2.5', 'M17.5 20H20', 'M14 20h.01'],
  keyboard: ['M5.5 6.5h13a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z', 'M7.5 10.5h.01', 'M12 10.5h.01', 'M16.5 10.5h.01', 'M9 14h6'],
  desktop: ['M4 5h16v11H4z', 'M9 20h6', 'M12 16v4'],
  bell: ['M6 10a6 6 0 1 1 12 0c0 5 2 6.5 2 6.5H4S6 15 6 10z', 'M10.3 20a2 2 0 0 0 3.4 0'],
  trash: ['M4.5 7h15', 'M9 7V4.8h6V7', 'M6.5 7l.9 12.5h9.2L17.5 7'],
  pencil: ['m5 16-1 4 4-1L19.5 7.5l-3-3z'],
  copy: ['M9 9h10.5v10.5H9z', 'M15 9V4.5H4.5V15H9'],
  refresh: ['M19.5 12a7.5 7.5 0 1 1-2.3-5.4', 'M19.5 4v4.5H15'],
  text: ['M4.5 6h15', 'M4.5 12h15', 'M4.5 18h9'],
  lock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3']
}

/** @param {string} name @returns {SVGElement} */
export function icon(name) {
  if (!Object.hasOwn(EXTRA, name)) {
    const node = /** @type {any} */ (toolIcon(name))
    if (node) node.classList.add('icon')
    return node || icon('text')
  }
  const svg = document.createElementNS(SVG, 'svg')
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', class: 'icon', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, value)
  for (const d of EXTRA[name]) {
    const path = document.createElementNS(SVG, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

/** @param {{ label?: string, icon?: string, className?: string, title?: string, run?: (event: MouseEvent) => any }} options */
export function button({ label = '', icon: name = '', className = 'btn', title = '', run }) {
  const node = el('button', className)
  node.type = 'button'
  if (name) node.append(icon(name))
  if (label) node.append(el('span', '', label))
  if (title || !label) node.setAttribute('aria-label', title || label)
  if (run) node.addEventListener('click', run)
  return node
}

/* ── 震動：所有按得到的東西一致 ── */

const PRESSABLE = 'button, a, summary, label.switch, [role="button"]'
export function bindHaptics() {
  document.addEventListener('click', (event) => {
    const target = /** @type {Element} */ (event.target).closest?.(PRESSABLE)
    if (target && !target.hasAttribute('data-quiet')) native('haptic', target.getAttribute('data-haptic') || 'tap')
  }, { capture: true })
}
export const haptic = (kind) => native('haptic', kind)

/* ── 返回鍵 ── */

const backs = []
/** 返回鍵先關最上面那一層 @param {() => void} run @returns {() => void} 自己關掉時叫 */
export function onBack(run) {
  const row = { run }
  backs.push(row)
  native('back', true)
  return () => {
    const at = backs.indexOf(row)
    if (at >= 0) backs.splice(at, 1)
    native('back', backs.length > 0)
  }
}
on('native:back', () => backs.at(-1)?.run())

/* ── 底部面板 ── */

const SHEET_MS = 240
/**
 * @param {{ title?: string, body: Node | Node[], tall?: boolean, onClose?: () => void }} options
 * @returns {{ node: HTMLElement, close: () => void }}
 */
export function sheet({ title = '', body, tall = false, onClose }) {
  const layer = el('div', 'sheet-layer')
  const panel = el('div', `sheet${tall ? ' is-tall' : ''}`)
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-modal', 'true')
  if (title) panel.setAttribute('aria-label', title)
  const grip = el('div', 'sheet-grip')
  if (title) grip.append(el('h2', 'sheet-title', title))
  const content = el('div', 'sheet-body')
  content.append(...[body].flat())
  panel.append(grip, content)
  layer.append(panel)
  document.body.append(layer)
  let open = true
  const close = () => {
    if (!open) return
    open = false
    release()
    layer.classList.remove('is-open')
    setTimeout(() => layer.remove(), SHEET_MS)
    onClose?.()
  }
  const release = onBack(close)
  layer.addEventListener('click', (event) => { if (event.target === layer) close() })
  dragToClose(panel, close)
  requestAnimationFrame(() => requestAnimationFrame(() => layer.classList.add('is-open')))
  return { node: panel, close }
}

const DRAG_START = 6
/** 手指底下可以捲的東西都已經在最上面，往下滑才算要收起來 */
function atTop(from, panel) {
  for (let node = from; node && node !== panel; node = node.parentElement) if (node.scrollTop > 0) return false
  return true
}
/** 面板任何地方往下滑都能收；拉桿要留給自己左右拉 @param {HTMLElement} panel @param {() => void} close */
function dragToClose(panel, close) {
  /** @type {{ x: number, y: number, at: number, dragging: boolean } | null} */
  let from = null
  panel.addEventListener('touchstart', (event) => {
    const target = /** @type {HTMLElement} */ (event.target)
    const [touch] = event.touches
    from = event.touches.length === 1 && !target.closest('input[type="range"]') && atTop(target, panel) ? { x: touch.clientX, y: touch.clientY, at: event.timeStamp, dragging: false } : null
  }, { passive: true })
  panel.addEventListener('touchmove', (event) => {
    if (!from) return
    const [touch] = event.touches
    const down = touch.clientY - from.y
    if (!from.dragging) {
      if (Math.max(Math.abs(down), Math.abs(touch.clientX - from.x)) < DRAG_START) return
      // 往上是捲內容，橫的是別的手勢
      if (down < Math.abs(touch.clientX - from.x)) { from = null; return }
      from = { ...from, dragging: true }
      panel.style.transition = 'none'
    }
    if (event.cancelable) event.preventDefault()
    panel.style.transform = `translateY(${Math.max(0, down)}px)`
  }, { passive: false })
  const end = (event) => {
    if (!from?.dragging) { from = null; return }
    const moved = event.changedTouches[0].clientY - from.y
    const speed = moved / Math.max(1, event.timeStamp - from.at)
    from = null
    panel.style.transition = ''
    panel.style.transform = ''
    if (event.type === 'touchend' && (moved > 90 || (moved > 24 && speed > 0.45))) close()
  }
  panel.addEventListener('touchend', end)
  panel.addEventListener('touchcancel', end)
}

/** 一排選項；`rows` 的 `run` 按了就關 @param {string} title @param {Array<{ label: string, note?: string, icon?: string, danger?: boolean, on?: boolean, run: () => any } | null>} rows */
export function choose(title, rows) {
  const list = el('div', 'rows')
  const panel = sheet({ title, body: list })
  for (const row of rows.filter(Boolean)) {
    const node = listRow({ ...row, run: () => { panel.close(); row.run() } })
    if (row.danger) node.classList.add('is-danger')
    list.append(node)
  }
  return panel
}

/** @param {{ label: string, note?: string, icon?: string | Node, value?: string, on?: boolean, more?: boolean, run?: () => any }} row */
export function listRow({ label, note = '', icon: name = '', value = '', on: picked = false, more = false, run }) {
  const node = el(run ? 'button' : 'div', 'row')
  if (run) { /** @type {HTMLButtonElement} */ (node).type = 'button'; node.addEventListener('click', run) }
  if (name) node.append(typeof name === 'string' ? icon(name) : name)
  const words = el('span', 'row-words')
  words.append(el('span', 'row-label', label))
  if (note) words.append(el('span', 'row-note', note))
  node.append(words)
  if (value) node.append(el('span', 'row-value', value))
  if (picked) { node.append(icon('check')); node.classList.add('is-picked') }
  if (more) node.append(icon('next'))
  return node
}

/** 一張卡片，一列一件事 @param {...(Node | false | null | undefined)} rows */
export function card(...rows) {
  const box = el('div', 'rows is-card')
  box.append(...rows.filter(Boolean))
  return box
}

/** 點左邊看內容、右邊開關；`change` 沒給就只能看 @param {{ label: string, note?: string, on?: boolean, open?: () => any, change?: ((on: boolean) => any) | null }} row */
export function toggleRow({ label, note = '', on: checked = true, open, change }) {
  const node = el('div', 'row-pair')
  const words = listRow({ label, note, run: open })
  if (!checked && !change) words.classList.add('is-dim')
  node.append(words)
  if (change) {
    const flip = switchRow({ label, on: checked, change })
    flip.querySelector('.row-words').remove()
    node.append(flip)
  }
  return node
}

/** @param {{ label: string, note?: string, icon?: string, on: boolean, change: (on: boolean) => any }} row */
export function switchRow({ label, note = '', icon: name = '', on: checked, change }) {
  const node = el('label', 'row switch')
  if (name) node.append(icon(name))
  const words = el('span', 'row-words')
  words.append(el('span', 'row-label', label))
  if (note) words.append(el('span', 'row-note', note))
  const input = el('input')
  input.type = 'checkbox'
  input.setAttribute('role', 'switch')
  input.setAttribute('aria-label', label)
  input.checked = checked
  input.addEventListener('change', async () => {
    try { await change(input.checked) } catch (error) { input.checked = !input.checked; toast(error.message, true) }
  })
  node.append(words, input)
  return node
}

/** @param {string} title @param {{ desc?: string, confirmText?: string, danger?: boolean }} [options] @returns {Promise<boolean>} */
export function askConfirm(title, { desc = '', confirmText = '好', danger = false } = {}) {
  return new Promise((resolve) => {
    let answer = false
    const actions = el('div', 'sheet-actions')
    const body = [...(desc ? [el('p', 'sheet-desc', desc)] : []), actions]
    const panel = sheet({ title, body, onClose: () => resolve(answer) })
    actions.append(
      button({ label: '取消', className: 'btn', run: () => panel.close() }),
      button({ label: confirmText, className: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, run: () => { answer = true; panel.close() } })
    )
  })
}

/** @param {string} title @param {{ desc?: string, value?: string, placeholder?: string, confirmText?: string }} [options] @returns {Promise<string | null>} */
export function askInput(title, { desc = '', value = '', placeholder = '', confirmText = '好' } = {}) {
  return new Promise((resolve) => {
    let answer = null
    const form = el('form', 'sheet-form')
    const input = field({ label: title, value, placeholder, hideLabel: true })
    const ok = button({ label: confirmText, className: 'btn btn-primary' })
    ok.type = 'submit'
    form.append(...(desc ? [el('p', 'sheet-desc', desc)] : []), input.node, ok)
    const panel = sheet({ title, body: form, onClose: () => resolve(answer) })
    form.addEventListener('submit', (event) => { event.preventDefault(); answer = input.input.value.trim(); panel.close() })
    setTimeout(() => input.input.focus(), SHEET_MS)
  })
}

/** @param {{ label: string, value?: string, placeholder?: string, type?: string, hideLabel?: boolean, note?: string, lines?: number }} options */
export function field({ label, value = '', placeholder = '', type = 'text', hideLabel = false, note = '', lines = 0 }) {
  const node = el('label', 'field')
  if (!hideLabel) node.append(el('span', 'field-label', label))
  const input = /** @type {HTMLInputElement} */ (el(lines ? 'textarea' : 'input'))
  if (lines) /** @type {any} */ (input).rows = lines
  else input.type = type
  input.value = value
  input.placeholder = placeholder
  input.autocomplete = 'off'
  input.setAttribute('autocapitalize', 'off')
  input.spellcheck = false
  if (hideLabel) input.setAttribute('aria-label', label)
  node.append(input)
  if (note) node.append(el('span', 'field-note', note))
  return { node, input }
}

/* ── 提示 ── */

let toastTimer = 0
export function toast(text, bad = false) {
  document.querySelector('.toast')?.remove()
  clearTimeout(toastTimer)
  const node = el('div', `toast${bad ? ' is-bad' : ''}`, text)
  node.setAttribute('role', 'status')
  document.body.append(node)
  if (bad) haptic('reject')
  toastTimer = setTimeout(() => node.remove(), bad ? 4500 : 2600)
}

/** 做一件事，失敗就講原因 @template T @param {Promise<T>} work @returns {Promise<T | undefined>} */
export const attempt = (work) => work.catch((error) => { toast(error.message, true); return undefined })

/** 還在抓：灰色的影子列 @param {number} count */
export function skeleton(count) {
  const box = el('div', 'skeleton')
  box.setAttribute('aria-label', '讀取中')
  for (let index = 0; index < count; index += 1) box.append(el('span'))
  return box
}

/** @param {string} title @param {string} text @param {HTMLElement} [action] */
export function empty(title, text, action) {
  const box = el('div', 'empty')
  box.append(el('strong', '', title), el('p', '', text))
  if (action) box.append(action)
  return box
}

export function openViewer(url) {
  const layer = el('div', 'viewer')
  const img = el('img')
  img.src = url
  img.alt = ''
  const close = () => { release(); layer.remove() }
  const release = onBack(close)
  layer.append(img)
  layer.addEventListener('click', close)
  document.body.append(layer)
}

export function ago(time) {
  const minutes = Math.floor((Date.now() - time) / 60000)
  if (minutes < 1) return '剛剛'
  if (minutes < 60) return `${minutes} 分鐘前`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小時前`
  if (minutes < 10080) return `${Math.floor(minutes / 1440)} 天前`
  return new Date(time).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' })
}
