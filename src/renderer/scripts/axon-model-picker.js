/**
 * Axon 模型與思考強度整合選擇器：單一固定寬度按鈕，點開貼著按鈕顯示思考強度分段與模型清單。
 */
import { el } from './axon-view.js'

const $ = (id) => document.getElementById(id)
/** 思考強度由弱到強；手機的拉桿用同一組字 */
export const THINK_LABELS = Object.freeze({ off: '不想', low: '想一下', medium: '普通', high: '仔細', xhigh: '深入', max: '全力' })
const STEPS = Object.keys(THINK_LABELS)
/** 模型沒有這一檔就用最近的（先往上找），跟 Pi 送出去時的換法一樣 @param {string[]} efforts @param {string} effort */
export const nearestEffort = (efforts, effort) => (efforts.includes(effort) ? effort
  : efforts.find((level) => STEPS.indexOf(level) > STEPS.indexOf(effort)) || efforts.at(-1) || '')
const GAP = 6
const EDGE = 8

/**
 * @param {{ onModel: (value: string) => void, onThinking: (value: string) => void }} handlers
 */
export function initModelPicker({ onModel, onThinking }) {
  const btn = /** @type {HTMLButtonElement} */ ($('axonModelBtn'))
  const nameEl = $('axonModelName')
  const thinkEl = $('axonModelThink')
  const popover = $('axonModelPopover')
  const listEl = $('axonModelList')
  const thinkBtns = [...popover.querySelectorAll('.axon-think-opt')]
  let open = false
  let current = { models: [], model: '', thinking: 'low' }

  function position() {
    if (popover.hidden) return
    const rect = btn.getBoundingClientRect()
    const width = popover.getBoundingClientRect().width
    const height = popover.getBoundingClientRect().height
    const above = rect.top - GAP - height
    const below = rect.bottom + GAP
    const useAbove = above >= EDGE || above >= window.innerHeight - rect.bottom - EDGE
    const top = useAbove ? Math.max(EDGE, above) : Math.min(below, window.innerHeight - EDGE - height)
    const left = Math.min(Math.max(EDGE, rect.left), window.innerWidth - EDGE - width)
    popover.dataset.side = useAbove ? 'top' : 'bottom'
    popover.style.left = `${Math.round(left)}px`
    popover.style.top = `${Math.round(top)}px`
  }

  function close(restoreFocus = false) {
    if (!open) return
    open = false
    popover.classList.remove('is-open')
    popover.hidden = true
    btn.setAttribute('aria-expanded', 'false')
    if (restoreFocus) btn.focus()
  }

  function openPopover() {
    if (btn.disabled || open) return
    open = true
    popover.hidden = false
    btn.setAttribute('aria-expanded', 'true')
    position()
    popover.classList.add('is-open')
    listEl.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }

  function renderList() {
    const groups = new Map()
    for (const row of current.models) {
      if (!groups.has(row.group)) groups.set(row.group, [])
      groups.get(row.group).push(row)
    }
    const showGroup = groups.size > 1
    const nodes = []
    for (const [group, rows] of groups) {
      if (showGroup) nodes.push(el('div', 'axon-mp-group', group))
      for (const row of rows) {
        const selected = row.value === current.model
        const item = el('button', 'axon-mp-item')
        item.type = 'button'
        item.setAttribute('role', 'option')
        item.setAttribute('aria-selected', selected ? 'true' : 'false')
        item.title = showGroup ? `${row.id}（${row.group}）` : row.id
        item.append(el('span', 'axon-mp-item-name', row.id))
        if (selected) item.append(el('span', 'axon-mp-check', '✓'))
        item.addEventListener('click', () => {
          close(true)
          if (row.value !== current.model) onModel(row.value)
        })
        nodes.push(item)
      }
    }
    listEl.replaceChildren(...nodes)
  }

  function render({ models, model, thinking }) {
    current = { models, model, thinking }
    const hit = models.find((row) => row.value === model) || models[0]
    const efforts = hit?.efforts || []
    const level = nearestEffort(efforts, thinking)
    const thinkLabel = THINK_LABELS[level] || ''
    btn.disabled = !models.length
    nameEl.textContent = hit ? hit.id : '尚未設定模型'
    thinkEl.textContent = thinkLabel
    thinkEl.hidden = !level
    thinkEl.dataset.level = level
    const tip = hit ? `${hit.id}${new Set(models.map((r) => r.group)).size > 1 ? `（${hit.group}）` : ''}${level ? ` · 思考：${thinkLabel}` : ''}` : '尚未設定模型'
    btn.title = tip
    btn.setAttribute('aria-label', `模型與思考強度：${tip}`)
    $('axonThinkGroup').parentElement.hidden = !level
    for (const option of thinkBtns) {
      option.hidden = !efforts.includes(option.dataset.thinking)
      option.setAttribute('aria-checked', String(option.dataset.thinking === level))
    }
    renderList()
    if (!models.length) close(false)
    else if (open) position()
  }

  btn.addEventListener('click', () => { if (open) close(false); else openPopover() })
  for (const option of thinkBtns) {
    option.addEventListener('click', () => {
      const level = option.dataset.thinking
      if (level && option.getAttribute('aria-checked') !== 'true') onThinking(level)
    })
  }
  document.addEventListener('pointerdown', (event) => {
    if (!open) return
    const target = /** @type {Node} */ (event.target)
    if (!popover.contains(target) && !btn.contains(target)) close(false)
  }, true)
  document.addEventListener('keydown', (event) => {
    if (open && event.key === 'Escape') { event.preventDefault(); close(true) }
  })
  window.addEventListener('resize', () => { if (open) position() })
  return { render, close: () => close(false) }
}
