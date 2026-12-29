/** 選模型與思考強度：同一張面板給 Axon、工作階段、開新對話用。只挑一個模型的用 `model-sheet.js`。 */
import { nearestEffort, THINK_LABELS } from '@desk/axon-model-picker.js'
import { modelList } from './model-sheet.js'
import { button, el, sheet, switchRow } from './ui.js'

/** 拉桿最右邊那格：Claude Code 的 UltraCode。CLI 裡它是另一個開關，底下的強度至少要「深入」 */
const ULTRA = 'ultracode'
const STRONG = ['xhigh', 'max']

const LABELS = { ...THINK_LABELS, none: '不想', minimal: '想一下', ultra: '極限', persistent: '一直做', thinking: '思考', [ULTRA]: 'UltraCode' }
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const effortName = (effort) => LABELS[effort] || effort || ''

/**
 * @typedef {{ value: string, label: string, note?: string, group?: string, old?: boolean, match?: string, efforts: string[], effort?: string, variants?: Record<string, string>, ultra?: boolean, fast?: boolean }} Model
 *   `effort`＝預設強度；`variants`＝強度是模型名稱的一部分時，強度 → 真正的名稱（空字串＝不帶強度的那個）；
 *   `match`＝對話紀錄裡寫的完整代號；`ultra`、`fast`＝這個模型有沒有 UltraCode、快速模式可以開
 */

/** 有些供應商把 `名稱-low`、`名稱-high` 列成好幾個模型：併成一個，強度交給拉桿 @param {Model[]} models @returns {Model[]} */
export function foldVariants(models) {
  const split = (row) => /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/.exec(row.label)
  const keyOf = (row, name) => `${row.group || ''}\n${name}`
  const found = Map.groupBy(models.filter((row) => !row.efforts.length && split(row)), (row) => keyOf(row, split(row)[1]))
  const plain = new Map(models.map((row) => [keyOf(row, row.label), row]))
  const done = new Set()
  return models.flatMap((row) => {
    const key = [keyOf(row, row.label), keyOf(row, split(row)?.[1] || '')].find((name) => found.has(name))
    const own = plain.get(key)
    if (!key || row.efforts.length || (found.get(key).length < 2 && !own)) return [row]
    if (done.has(key)) return []
    done.add(key)
    const variants = Object.fromEntries([...(own ? [['', own.value]] : []), ...found.get(key).map((item) => [split(item)[2], item.value])])
    return [{ value: key, label: key.split('\n')[1], group: row.group, variants, efforts: ['', ...LEVELS].filter((level) => level in variants) }]
  })
}

/** 現在用的是哪一列、哪一檔 @param {Model[]} models @param {string} model @param {string} effort */
function spotOf(models, model, effort) {
  const row = models.find((item) => [item.value, item.match].includes(model)) || models.find((item) => item.label === model || Object.values(item.variants || {}).includes(model)) || null
  if (!row) return { row, effort: '' }
  const own = Object.entries(row.variants || {}).find(([, value]) => value === model)
  return { row, effort: own ? own[0] : effortFor(row, effort) }
}
const levelsOf = (row) => (row?.ultra ? [...row.efforts, ULTRA] : row?.efforts || [])
const effortFor = (row, effort) => (levelsOf(row).includes(effort) ? effort
  : effort ? nearestEffort(row.efforts, effort === ULTRA ? 'max' : effort)
    : [row.effort, 'high'].find((level) => level && row.efforts.includes(level)) || row.efforts.at(-1) || '')

/** 按鈕上的字：模型 · 強度 @param {Model[]} models @param {{ model: string, effort?: string, ultra?: boolean }} now @param {string} [none] */
export function brainName(models, { model, effort = '', ultra = false }, none = '自動') {
  if (!model) return none
  const now = spotOf(models, model, ultra ? ULTRA : effort)
  return [now.row?.label.split('/').pop() || model, effortName(now.effort)].filter(Boolean).join(' · ')
}

/** 跑著的對話用的那個：完整代號與強度分開，窄的時候只縮代號 @param {Model[]} models @param {{ model: string, effort?: string, ultra?: boolean }} now */
export function brainParts(models, { model, effort = '', ultra = false }) {
  if (!model) return { id: '', effort: '' }
  const now = spotOf(models, model, effort)
  return { id: (now.row?.match || now.row?.value || model).split('/').pop(), effort: ultra ? effortName(ULTRA) : effortName(effort || (now.row?.variants ? now.effort : '')) }
}

/** 思考強度拉桿：每一檔的名字就在刻度下面，點名字也可以 @param {(effort: string) => void} change */
function effortSlider(change) {
  const node = el('div', 'effort')
  const now = el('strong')
  const head = el('div', 'effort-head')
  const input = /** @type {HTMLInputElement} */ (el('input', 'effort-range'))
  const marks = el('div', 'effort-marks')
  let levels = []
  const about = el('span')
  head.append(about, now)
  input.type = 'range'
  input.min = '0'
  input.step = '1'
  input.setAttribute('aria-label', '思考強度')
  node.append(head, input, marks)
  const nameOf = (level) => effortName(level) || '自動'
  const paint = () => {
    const at = Number(input.value)
    now.textContent = nameOf(levels[at])
    about.textContent = levels[at] === ULTRA ? '會派好幾個幫手，很吃額度' : '思考強度'
    input.setAttribute('aria-valuetext', nameOf(levels[at]))
    input.style.setProperty('--fill', `${(at / Math.max(1, levels.length - 1)) * 100}%`)
    for (const [index, mark] of [...marks.children].entries()) mark.classList.toggle('is-picked', index === at)
  }
  const put = (at) => { input.value = String(at); paint(); change(levels[at]) }
  input.addEventListener('input', () => put(Number(input.value)))
  return {
    node,
    /** @param {string[]} next @param {string} effort */
    set(next, effort) {
      levels = next
      node.hidden = levels.length < 2
      input.max = String(Math.max(0, levels.length - 1))
      input.value = String(Math.max(0, levels.indexOf(effort)))
      marks.replaceChildren(...levels.map((level, index) => {
        const mark = el('span', '', nameOf(level))
        mark.style.setProperty('--at', String(index / Math.max(1, levels.length - 1)))
        mark.addEventListener('click', () => put(index))
        return mark
      }))
      paint()
    }
  }
}

/**
 * 看到什麼就送什麼：選了模型就連強度一起定；選 `auto` 兩個都交給 CLI 自己決定。
 * @param {{ title: string, models: Model[], model: string, effort?: string, ultra?: boolean, fast?: boolean, auto?: string, done: (picked: { model: string, effort: string, ultra?: boolean, fast?: boolean }) => any }} options
 *   `auto` 是都不指定的說法，沒給就一定要選
 */
export function pickBrain({ title, models, model, effort = '', ultra = false, fast = false, auto = '', done }) {
  let quick = fast
  let now = model || auto ? spotOf(models, model, ultra ? ULTRA : effort) : { row: null, effort }
  const rows = [...(auto ? [{ value: '', label: auto, group: '', efforts: [] }] : []), ...models]
  // 還沒選、又不能不選：先停在第一個
  if (!now.row && !auto && models.length) now = { row: models[0], effort: effortFor(models[0], effort) }
  const list = el('div', 'model-list')
  const slider = effortSlider((next) => { now = { ...now, effort: next } })
  const flips = el('div', 'brain-extras')
  const foot = el('div', 'sheet-foot')
  const go = button({ label: '用這個', className: 'btn btn-primary btn-wide', run: () => {
    panel.close()
    const { row } = now
    const all = now.effort === ULTRA
    const level = all ? (STRONG.includes(effort) ? effort : STRONG[0]) : now.effort
    void done({
      ...(row?.variants ? { model: row.variants[level], effort: '' } : { model: row?.value || '', effort: row ? level : '' }),
      ...(row?.ultra ? { ultra: all } : {}), ...(row?.fast ? { fast: quick } : {})
    })
  } })
  go.disabled = !rows.length
  foot.append(slider.node, flips, go)
  const panel = sheet({ title, body: [list, foot] })
  const paint = () => {
    slider.set(levelsOf(now.row), now.effort)
    flips.replaceChildren(...(now.row?.fast ? [switchRow({ label: '快速模式', note: '回答比較快，會用掉比較多額度或另外收費', on: quick, change: (on) => { quick = on } })] : []))
    view.draw()
  }
  const view = modelList(list, {
    rows: () => rows,
    picked: (row) => row.value === (now.row?.value || ''),
    run: (row) => { now = row.value ? { row, effort: effortFor(row, now.effort) } : { row: null, effort: now.effort }; paint() }
  })
  paint()
  requestAnimationFrame(() => list.querySelector('.is-picked')?.scrollIntoView({ block: 'nearest' }))
}
