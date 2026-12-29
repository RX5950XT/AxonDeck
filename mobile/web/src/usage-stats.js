/**
 * 用量統計：圖、清單、日曆都跟電腦的抽屜共用，這裡只管手機的版面與手勢。
 * 手機沒有滑鼠停留：按住圖滑過去，數字寫在圖下面固定的一行。
 */
import { renderDays, renderHours, renderKinds, renderTrend } from '@desk/code-usage-charts.js'
import { METRICS, formatMoney } from '@desk/code-usage-format.js'
import { createPalette, footOf, kindTotals, renderKpis, renderModels, renderProviders, renderRecord } from '@desk/code-usage-parts.js'
import { addDays, dayString, rangeLabel, toggleRangeCalendar } from '@desk/range-calendar.js'
import { desk } from './bridge.js'
import { attempt, button, el, haptic, onBack, skeleton } from './ui.js'

const RANGES = [['24h', '今天'], ['7d', '7 天'], ['30d', '30 天'], ['all', '全部'], ['custom', '自訂']]
/** 模型很多時先列這幾個 */
const TOP = 8

/** 7 天花了多少，寫在入口那一列 */
export const weekCost = async () => formatMoney((await desk('codeusage:stats', { range: '7d' })).summary.costUsd)

/** 一塊：標題、右邊的小字、內容 */
function block(title) {
  const node = el('section', 'cu-block')
  const head = el('div', 'cu-block-head')
  const side = el('span')
  const host = el('div')
  head.append(el('h3', '', title), side)
  node.append(head, host)
  return { node, host, side }
}

/** 圖下面那一行：手指按到哪一格就寫哪一格 @param {HTMLElement} host @param {() => boolean} [canPick] 能不能只看那一格 */
function touchRead(host, canPick = () => false, hint = '按住圖滑一下，看每一格') {
  const node = el('div', 'cu-read')
  const words = el('div', 'cu-read-words')
  /** @type {HTMLElement | null} */
  let cell = null
  let picking = false
  // 電腦版點一下就換範圍；手機點一下是看數字，要按「只看這段」才換
  const only = button({ label: '只看這段', className: 'btn btn-small', run: () => { picking = true; cell?.click(); picking = false } })
  host.addEventListener('click', (event) => { if (!picking) event.stopPropagation() }, { capture: true })
  node.append(words, only)
  node.setAttribute('aria-live', 'polite')
  host.dataset.noDrawer = ''
  // 電腦版浮在游標旁的提示不要跟著出來
  host.dataset.tip = '1'
  const show = (event) => {
    const next = /** @type {HTMLElement | null} */ (document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-i]'))
    if (!next || next === cell || !host.contains(next)) return
    if (cell) haptic('tick')
    cell?.classList.remove('is-touched')
    cell = next
    cell.classList.add('is-touched')
    words.replaceChildren(.../** @type {any} */ (host).cuLines(Number(cell.dataset.i)))
    only.hidden = !canPick()
    // 每格的行數不一樣：只長高不縮回，手指滑過去時底下不會跳
    node.style.minHeight = `${node.offsetHeight}px`
  }
  host.addEventListener('pointerdown', show)
  host.addEventListener('pointermove', (event) => { if (event.buttons) show(event) })
  return { node, clear() { cell = null; node.style.minHeight = ''; words.replaceChildren(el('span', '', hint)); only.hidden = true } }
}

/** 日曆浮在最上層：返回鍵先關它 */
let release = () => {}
document.addEventListener('toggle', (event) => {
  const panel = /** @type {HTMLElement} */ (event.target)
  if (!panel.classList?.contains('range-calendar')) return
  release()
  release = /** @type {ToggleEvent} */ (event).newState === 'open' ? onBack(() => panel.hidePopover()) : () => {}
}, { capture: true })

/** @param {HTMLElement} box */
export async function usageStats(box) {
  let range = '7d'
  let from = ''
  let to = ''
  /** @type {keyof typeof METRICS} */
  let metric = 'costUsd'
  let data = null
  let seq = 0
  let wide = false
  const palette = createPalette()
  const root = el('div', 'cu-root cu-phone')
  const tabs = el('div', 'tabs')
  const units = el('div', 'tabs is-small')
  const kpis = el('div', 'cu-kpis')
  const trend = block('趨勢')
  const models = block('模型')
  const tools = block('工具')
  const kinds = block('Token 組成')
  const hours = block('什麼時段用')
  const days = block('每日活動')
  const record = el('div', 'cu-record')
  const foot = el('p', 'side-note')
  const body = el('div', 'cu-body')
  trend.host.className = 'cu-chart'
  models.host.className = 'cu-rows'
  tools.host.className = 'cu-rows is-providers'
  kinds.host.className = 'cu-kinds'
  days.host.className = 'cu-days-box'

  const onlyDay = (ts, count = 1) => {
    const today = dayString(new Date())
    range = 'custom'
    from = dayString(new Date(ts))
    const end = addDays(from, count - 1)
    to = end > today ? today : end
    void load()
  }
  const trendRead = touchRead(trend.host, () => data.bucket !== 'hour')
  const hoursRead = touchRead(hours.host)
  const daysRead = touchRead(days.host, () => true, '點一格看那天，往右滑看以前')
  trend.node.append(trendRead.node)
  hours.node.append(hoursRead.node)
  days.node.append(daysRead.node, record)
  const more = button({ label: '看全部', className: 'btn btn-quiet btn-wide', run: () => { wide = !wide; paintModels() } })
  models.node.append(more)

  for (const [key, label] of RANGES) {
    const node = button({ label, className: 'tab', run: () => { if (key === 'custom') calendar(node); else { range = key; void load() } } })
    node.dataset.key = key
    tabs.append(node)
  }
  for (const key of Object.keys(METRICS)) {
    const node = button({ label: METRICS[key].label, className: 'tab', run: () => { metric = /** @type {any} */ (key); paint() } })
    node.dataset.key = key
    units.append(node)
  }
  body.append(kpis, units, trend.node, models.node, tools.node, kinds.node, hours.node, days.node, foot)
  root.append(tabs, body)
  box.replaceChildren(root)

  function calendar(anchor) {
    const at = METRICS.costUsd.at + 1
    const all = data?.days || []
    const max = Math.max(...all.map((day) => day[at]), 0)
    const used = new Map(all.map((day) => [dayString(new Date(day[0])), max ? Math.sqrt(day[at] / max) : 0.3]))
    toggleRangeCalendar({ anchor, used, from: range === 'custom' ? from : '', to: range === 'custom' ? to : '', onPick: (start, end) => { range = 'custom'; from = start; to = end; void load() } })
  }
  function paintTabs() {
    for (const node of tabs.children) {
      const on = node.dataset.key === range
      node.setAttribute('aria-selected', String(on))
      if (node.dataset.key === 'custom') node.querySelector('span').textContent = on ? rangeLabel(from, to) : '自訂'
    }
    for (const node of units.children) node.setAttribute('aria-selected', String(node.dataset.key === metric))
  }
  function paintModels() {
    const count = renderModels(models.host, data, metric, palette.slotOf)
    models.side.textContent = count ? `${count} 個` : ''
    more.hidden = count <= TOP
    more.querySelector('span').textContent = wide ? '收起來' : `看全部 ${count} 個`
    if (!wide) for (const row of [...models.host.children].slice(TOP)) row.remove()
  }
  function paint() {
    paintTabs()
    palette.assign(data)
    renderKpis(kpis, data)
    renderTrend(trend.host, { series: data.series, bucket: data.bucket, metric, share: false, slotOf: (index) => palette.slotOf(data.models[index].key), nameOf: (index) => data.models[index].key, onPick: (ts) => onlyDay(ts, data.bucket === 'week' ? 7 : 1) })
    paintModels()
    renderProviders(tools.host, data, metric)
    renderKinds(kinds.host, ...kindTotals(data))
    hours.side.textContent = renderHours(hours.host, data.hours, metric)
    renderDays(days.host, data.days, metric, { from: range === 'all' ? Infinity : data.from, to: data.to, onPick: (ts) => onlyDay(ts) })
    renderRecord(record, data.days, metric)
    for (const row of [trendRead, hoursRead, daysRead]) row.clear()
    days.host.scrollLeft = days.host.scrollWidth
    const { missing, note } = footOf(data)
    foot.textContent = [missing.length && `${missing.length} 個模型沒有單價，沒算進花費。`, `${note}。`].filter(Boolean).join('')
  }
  /** @param {boolean} [quiet] 掃描完的更新：數字沒變就不動畫面，手指可能正按在圖上 */
  async function load(quiet = false) {
    const mine = ++seq
    paintTabs()
    if (!data) body.before(waiting)
    const next = await attempt(desk('codeusage:stats', { ...(range === 'custom' ? { range, from, to } : { range }), fine: true }))
    waiting.remove()
    if (!next || mine !== seq) return
    const same = quiet && data && JSON.stringify([next.summary, next.days.at(-1)]) === JSON.stringify([data.summary, data.days.at(-1)])
    data = next
    body.hidden = false
    if (!same) paint()
  }
  const waiting = skeleton(8)
  body.hidden = true
  await load()
  // 先給現成的數字，背後再掃一次新的
  if (await attempt(desk('codeusage:sync')) !== undefined && root.isConnected) await load(true)
}
