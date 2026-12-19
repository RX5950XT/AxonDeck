/**
 * 對話參數彈窗（Temperature／Top P／Max tokens／上下文訊息數／Stop）。
 *
 * 比照「思考」選單（chat-menu.js）：貼著參數鈕開一個輕量浮動彈窗（不開頂層 modal 遮蓋畫面），
 * 調整後自動儲存、點外面或按 Esc 就收起。
 * 範圍表只是 UI；main 的 `chat-params.js` 會再夾一次，那邊才是邊界。
 */

import { electronAPI, showToast, cleanIpcError } from './app.js'
import { closeChatMenu } from './chat-menu.js'

/**
 * @typedef {{ key: string, label: string, hint: string, min: number, max: number, step: number,
 *   def: number, sliderMax?: number, noSlider?: boolean }} Row
 * @type {Row[]}
 */
const ROWS = [
  { key: 'temperature', label: 'Temperature', hint: '越高越發散、越低越穩定', min: 0, max: 2, step: 0.05, def: 0.7 },
  { key: 'topP', label: 'Top P', hint: '只從累積機率前 P 的候選字裡挑', min: 0, max: 1, step: 0.01, def: 0.95 },
  { key: 'maxTokens', label: '最大輸出 tokens', hint: '回覆長度上限', min: 1, max: 1_000_000, step: 1, def: 4096, noSlider: true },
  { key: 'contextCount', label: '上下文訊息數', hint: '只帶最近幾則訊息給模型', min: 1, max: 500, sliderMax: 100, step: 1, def: 20 }
]

const SAVE_DELAY_MS = 220
const DEFAULT_STATUS = '調整即自動儲存'

/** @type {{ el: HTMLElement, anchor: HTMLElement, conversationId: string, flush: () => void, cleanup: () => void } | null} */
let active = null
let openSeq = 0

/**
 * 有幾個參數被打開（composer 那顆按鈕上的數字）
 * @param {Record<string, unknown> | undefined} params
 * @returns {number}
 */
export function countParams(params) {
  return params && typeof params === 'object' ? Object.keys(params).length : 0
}

/** 關掉目前的參數彈窗（若有未落盤的調整立刻寫出） */
export function closeParamsPopover() {
  openSeq += 1
  if (!active) return
  const current = active
  active = null
  current.flush()
  current.cleanup()
  current.el.remove()
  current.anchor.setAttribute('aria-expanded', 'false')
}

/**
 * 貼著 `anchor` 切換對話參數彈窗；再點一次同一顆按鈕就收起。
 * @param {HTMLElement} anchor
 * @param {string} conversationId
 * @param {(params: Record<string, unknown>) => void} onSaved
 */
export async function toggleParamsPopover(anchor, conversationId, onSaved) {
  const toggleOff = active?.anchor === anchor && active?.conversationId === conversationId
  closeParamsPopover()
  closeChatMenu()
  if (toggleOff || !conversationId) return

  const seq = ++openSeq
  const conv = await electronAPI.chat.get(conversationId)
  if (!conv || seq !== openSeq || !anchor.isConnected) return

  const el = document.createElement('div')
  el.className = 'chat-params-popover'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', '對話參數')

  const head = document.createElement('div')
  head.className = 'chat-params-head'
  const title = document.createElement('span')
  title.className = 'chat-params-title'
  title.textContent = '對話參數'
  const status = document.createElement('span')
  status.className = 'chat-params-status'
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')
  status.textContent = DEFAULT_STATUS
  head.append(title, status)

  const body = document.createElement('div')
  body.className = 'chat-params-body'

  let saveTimer = 0
  let hintTimer = 0
  let dirty = false
  let saveSeq = 0

  const persist = async () => {
    dirty = false
    const params = collect()
    const mySeq = ++saveSeq
    try {
      const saved = await electronAPI.chat.setParams(conversationId, params)
      if (mySeq !== saveSeq) return
      if (saved) onSaved(saved)
      if (el.isConnected) {
        status.textContent = '已儲存'
        status.classList.add('is-saved')
        window.clearTimeout(hintTimer)
        hintTimer = window.setTimeout(() => {
          status.textContent = DEFAULT_STATUS
          status.classList.remove('is-saved')
        }, 1400)
      }
    } catch (e) {
      showToast(cleanIpcError(e), 'error')
    }
  }

  const scheduleSave = (immediate = false) => {
    dirty = true
    onSaved(collect())
    window.clearTimeout(saveTimer)
    if (immediate) {
      saveTimer = 0
      void persist()
      return
    }
    saveTimer = window.setTimeout(() => {
      saveTimer = 0
      void persist()
    }, SAVE_DELAY_MS)
  }

  const flush = () => {
    window.clearTimeout(saveTimer)
    window.clearTimeout(hintTimer)
    saveTimer = 0
    if (dirty) void persist()
  }

  const controls = ROWS.map((row) => buildRow(row, conv.params?.[row.key], () => scheduleSave()))
  body.append(...controls.map((c) => c.el))
  const stop = buildStopRow(conv.params?.stop, () => scheduleSave())
  body.append(stop.el)

  const collect = () => {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const c of controls) Object.assign(out, c.read())
    Object.assign(out, stop.read())
    return out
  }

  const foot = document.createElement('div')
  foot.className = 'chat-params-foot'
  const reset = actionButton('全部不送', () => {
    for (const c of controls) c.reset()
    stop.reset()
    scheduleSave(true)
  })
  const saveDefault = actionButton('存為新對話預設', async () => {
    await electronAPI.store.set('chatParams', collect())
    showToast('之後新開的對話會套用這組參數', 'success')
  })
  foot.append(reset, saveDefault)
  el.append(head, body, foot)

  document.body.appendChild(el)
  place(el, anchor)
  anchor.setAttribute('aria-expanded', 'true')

  const onPointer = (event) => {
    const target = event.target instanceof Node ? event.target : null
    if (!target || (!el.contains(target) && !anchor.contains(target))) closeParamsPopover()
  }
  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeParamsPopover()
      anchor.focus()
    }
  }
  const onResize = () => { if (active?.el === el) place(el, anchor) }
  document.addEventListener('pointerdown', onPointer, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', onResize)
  window.addEventListener('blur', closeParamsPopover)

  active = {
    el,
    anchor,
    conversationId,
    flush,
    cleanup: () => {
      document.removeEventListener('pointerdown', onPointer, true)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('blur', closeParamsPopover)
    }
  }
}

/**
 * 貼在 anchor 正上方（空間不夠才往下翻），左右夾在視窗內
 * @param {HTMLElement} el
 * @param {HTMLElement} anchor
 */
function place(el, anchor) {
  const rect = anchor.getBoundingClientRect()
  const w = el.offsetWidth
  const h = el.offsetHeight
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - w - 8))
  const above = rect.top - h - 6
  const top = above >= 8 ? above : Math.min(window.innerHeight - h - 8, rect.bottom + 6)
  el.style.left = `${Math.round(left)}px`
  el.style.top = `${Math.round(Math.max(8, top))}px`
}

/**
 * @param {Row} row
 * @param {unknown} value 目前的值（沒設＝undefined）
 * @param {() => void} onChange
 */
function buildRow(row, value, onChange) {
  const on = typeof value === 'number'
  const el = document.createElement('div')
  el.className = 'chat-param-row'
  const check = document.createElement('input')
  check.type = 'checkbox'
  check.checked = on
  check.id = `chatParam-${row.key}`
  check.setAttribute('aria-label', `送出 ${row.label}`)
  const label = document.createElement('label')
  label.className = 'chat-param-label'
  label.htmlFor = check.id
  const name = document.createElement('span')
  name.className = 'chat-param-name'
  name.textContent = row.label
  const hint = document.createElement('span')
  hint.className = 'chat-param-hint'
  hint.textContent = row.hint
  label.append(name, hint)

  const number = document.createElement('input')
  number.type = 'number'
  number.className = 'input input-sm chat-param-number'
  Object.assign(number, { min: String(row.min), max: String(row.max), step: String(row.step) })
  number.value = String(on ? value : row.def)
  number.setAttribute('aria-label', row.label)

  /** @type {HTMLInputElement | null} */
  let range = null
  if (!row.noSlider) {
    range = document.createElement('input')
    range.type = 'range'
    range.className = 'chat-param-range'
    Object.assign(range, { min: String(row.min), max: String(row.sliderMax ?? row.max), step: String(row.step) })
    range.value = number.value
    range.setAttribute('aria-label', row.label)
    range.addEventListener('input', () => {
      number.value = range.value
      onChange()
    })
    number.addEventListener('input', () => {
      range.value = number.value
      onChange()
    })
  } else {
    number.addEventListener('input', onChange)
  }
  const sync = () => {
    number.disabled = !check.checked
    if (range) range.disabled = !check.checked
    el.classList.toggle('is-off', !check.checked)
  }
  check.addEventListener('change', () => {
    sync()
    onChange()
  })
  sync()
  el.append(check, label)
  if (range) el.appendChild(range)
  el.appendChild(number)

  return {
    el,
    read: () => {
      const n = Number(number.value)
      return check.checked && Number.isFinite(n) ? { [row.key]: n } : {}
    },
    reset: () => {
      check.checked = false
      sync()
    }
  }
}

/**
 * @param {unknown} value
 * @param {() => void} onChange
 */
function buildStopRow(value, onChange) {
  const el = document.createElement('div')
  el.className = 'chat-param-row chat-param-row-wide'
  const label = document.createElement('label')
  label.className = 'chat-param-label'
  label.htmlFor = 'chatParamStop'
  const name = document.createElement('span')
  name.className = 'chat-param-name'
  name.textContent = '停止字串'
  const hint = document.createElement('span')
  hint.className = 'chat-param-hint'
  hint.textContent = '一行一個，最多 4 個；留空＝不送'
  label.append(name, hint)
  const input = document.createElement('textarea')
  input.id = 'chatParamStop'
  input.className = 'input chat-param-stop'
  input.rows = 2
  input.value = Array.isArray(value) ? value.join('\n') : ''
  input.addEventListener('input', onChange)
  el.append(label, input)
  return {
    el,
    read: () => {
      const stop = input.value.split('\n').filter((s) => s.length).slice(0, 4)
      return stop.length ? { stop } : {}
    },
    reset: () => { input.value = '' }
  }
}

/**
 * @param {string} text
 * @param {() => void} onClick
 */
function actionButton(text, onClick) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'btn btn-secondary btn-sm'
  btn.textContent = text
  btn.addEventListener('click', onClick)
  return btn
}
