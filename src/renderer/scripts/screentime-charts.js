/**
 * 使用時長的圖（renderer）：分類環形圖、每段時間堆疊長條、一天時間軸、星期×小時、一年活動。
 * 純 CSS／SVG。浮動數字、深淺格與六色分類沿用用量統計那一套（code-usage-charts.js、codeusage.css），
 * 換主題會一起換色。
 */

import { bindTip, heatCell, levelOf, renderWeekHours, renderYearDays } from './code-usage-charts.js'
import { el, formatPercent } from './code-usage-format.js'
import { shortDay } from './range-calendar.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

/**
 * 分類 → 第幾個顏色。跟著名稱走，不跟排名走：換一段日期，同一類還是同一色。
 * 沒列到的（系統、資訊、自訂分類）是灰的「其他」（6），未分類是更淡的灰（7）。
 */
const SLOTS = {
  app: { 開發: 0, 瀏覽器: 1, 通訊: 2, 娛樂: 3, 生產力: 4, 遊戲: 5, 未分類: 7 },
  web: { 開發: 0, 社交: 1, 通訊: 2, 娛樂: 3, 生產力: 4, 購物: 5, 未分類: 7 }
}

/** @param {'app'|'web'} kind @param {{ id: number, name: string }[]} categories @returns {(id: number) => number} */
export function categorySlots(kind, categories) {
  const slots = new Map(categories.map((cat) => [cat.id, SLOTS[kind][cat.name] ?? 6]))
  return (id) => slots.get(id) ?? 7
}

// ===== 時間怎麼寫 =====

/** 「3 小時 12 分」 @param {number} sec */
export function formatTime(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0))
  if (n < 60) return `${n} 秒`
  const minutes = Math.round(n / 60)
  const hours = Math.floor(minutes / 60)
  if (!hours) return `${minutes} 分`
  return minutes % 60 && hours < 100 ? `${hours} 小時 ${minutes % 60} 分` : `${hours.toLocaleString()} 小時`
}

const dayOf = (key) => { const [y, m, d] = key.slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d) }
export const dayText = (key) => `${shortDay(key.slice(0, 10))}（${WEEKDAYS[dayOf(key).getDay()]}）`

/** 一格代表的時間 @param {string} key @param {string} bucket */
function bucketText(key, bucket) {
  if (bucket === 'hour') return `${Number(key.slice(11))}:00 – ${Number(key.slice(11)) + 1}:00`
  if (bucket === 'day') return dayText(key)
  if (bucket === 'week') return `${shortDay(key)} 起一週`
  return `${key.slice(0, 4)} 年 ${Number(key.slice(5, 7))} 月`
}

function axisText(key, bucket) {
  if (bucket === 'hour') return `${Number(key.slice(11))}`
  if (bucket === 'month') return `${Number(key.slice(5, 7))} 月`
  return `${Number(key.slice(5, 7))}/${Number(key.slice(8, 10))}`
}

const tipHead = (title, sec) => [el('span', 'cu-tip-title', title), el('strong', 'cu-tip-main', sec ? formatTime(sec) : '沒有使用')]

// ===== 分類環形圖 =====

function svgNode(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}

/**
 * 中間寫總時長，外圈是各分類占多少。
 * @param {HTMLElement} host @param {any} data `screentime:insight` 的回應 @param {(id: number) => number} slotOf
 */
export function renderDonut(host, data, slotOf) {
  const svg = svgNode('svg', { viewBox: '0 0 120 120', class: 'stime-donut', role: 'img', 'aria-label': `總時長 ${formatTime(data.total)}` })
  const radius = 52
  const around = 2 * Math.PI * radius
  svg.append(svgNode('circle', { cx: 60, cy: 60, r: radius, class: 'stime-donut-track' }))
  let at = 0
  data.categories.forEach((cat, i) => {
    const length = (cat.time / data.total) * around
    // 每段之間留 2px 的縫；太小的一段至少看得到一點
    const arc = svgNode('circle', {
      cx: 60, cy: 60, r: radius, class: `stime-donut-arc cu-seg is-m${slotOf(cat.id)}`, 'data-i': i, 'data-slot': cat.id,
      'stroke-dasharray': `${Math.max(1, length - (data.categories.length > 1 ? 2 : 0))} ${around}`, 'stroke-dashoffset': -at
    })
    at += length
    svg.append(arc)
  })
  const center = el('div', 'stime-donut-center')
  const [main, ...rest] = formatTime(data.total).split(/(?<=小時|分|秒) /)
  center.append(el('strong', '', main), el('span', '', rest.join(' ') || '總時長'))
  host.replaceChildren(svg, center)
  bindTip(host, (i) => [...tipHead(data.categories[i].name, data.categories[i].time), el('span', 'cu-tip-sub', formatPercent(data.categories[i].time / data.total))])
}

/** 分類清單，也是整頁的圖例 @param {HTMLElement} host */
export function renderLegend(host, data, slotOf) {
  host.replaceChildren(...data.categories.map((cat) => {
    const row = /** @type {HTMLButtonElement} */ (el('button', 'stime-cat'))
    row.type = 'button'
    row.dataset.cat = String(cat.id)
    row.append(el('span', `cu-dot is-m${slotOf(cat.id)}`), el('span', 'cu-row-name', cat.name),
      el('span', 'cu-num is-dim', formatTime(cat.time)), el('span', 'cu-num is-share', formatPercent(cat.time / data.total)))
    return row
  }))
}

// ===== 每段時間的堆疊長條 =====

/** 刻度：最多四格，數字要好讀 @param {number} max 秒 */
function timeStep(max) {
  const steps = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 28800, 43200, 86400]
  const rough = max / 4
  const day = 86400
  return steps.find((step) => step >= rough) || Math.ceil(rough / day) * day
}

const tickText = (sec, step) => (sec === 0 ? '0' : step < 3600 && sec % 3600 ? `${Math.round(sec / 60)} 分` : `${sec / 3600} 時`)

/**
 * @param {HTMLElement} host @param {any} data @param {(id: number) => number} slotOf
 * @param {{ picked: string, onPick: (key: string) => void }} options `picked`：選著的那一格（只有看一天時有）
 */
export function renderStack(host, data, slotOf, { picked, onPick }) {
  const { series, bucket } = data
  const totals = series.map((item) => item.mix.reduce((sum, cell) => sum + cell[1], 0))
  const step = timeStep(Math.max(...totals, 1))
  const top = Math.ceil(Math.max(...totals, 1) / step) * step
  const names = new Map(data.categories.map((cat) => [cat.id, cat.name]))

  const plot = el('div', 'cu-plot')
  for (let value = 0; value <= top; value += step) {
    const line = el('div', 'cu-gridline')
    line.style.bottom = `${(value / top) * 100}%`
    line.append(el('span', '', tickText(value, step)))
    plot.append(line)
  }
  const bars = el('div', 'cu-bars')
  bars.classList.toggle('has-pick', Boolean(picked))
  series.forEach((item, i) => {
    const col = /** @type {HTMLButtonElement} */ (el('button', 'cu-col'))
    col.type = 'button'
    col.dataset.i = String(i)
    col.disabled = !totals[i]
    col.classList.toggle('is-picked', item.key === picked)
    col.setAttribute('aria-label', `${bucketText(item.key, bucket)}：${formatTime(totals[i])}`)
    const bar = el('span', 'cu-bar')
    bar.style.height = `${(totals[i] / top) * 100}%`
    for (const [id, time] of [...item.mix].sort((a, b) => slotOf(a[0]) - slotOf(b[0]))) {
      const seg = el('span', `cu-seg is-m${slotOf(id)}`)
      seg.dataset.slot = String(id)
      seg.style.flexGrow = String(time / totals[i])
      bar.append(seg)
    }
    col.append(bar)
    bars.append(col)
  })
  plot.append(bars)

  const axis = el('div', 'cu-axis')
  axis.setAttribute('aria-hidden', 'true')
  const every = bucket === 'hour' ? 3 : Math.max(1, Math.ceil(series.length / 12))
  series.forEach((item, i) => {
    if (i % every) return
    const label = el('span', '', axisText(item.key, bucket) + (bucket === 'hour' ? ' 時' : ''))
    label.style.left = `${((i + 0.5) / series.length) * 100}%`
    axis.append(label)
  })
  host.replaceChildren(plot, axis)
  host.onclick = (event) => {
    const col = event.target instanceof Element ? event.target.closest('.cu-col') : null
    if (col) onPick(series[Number(col.dataset.i)].key)
  }
  bindTip(host, (i) => {
    const rows = [...series[i].mix].sort((a, b) => b[1] - a[1])
    const list = el('div', 'cu-tip-list')
    for (const [id, time] of rows) {
      list.append(el('span', `cu-dot is-m${slotOf(id)}`), el('span', '', names.get(id) || '未分類'),
        el('span', 'cu-tip-num', formatTime(time)), el('span', 'cu-tip-num', formatPercent(time / totals[i])))
    }
    return [...tipHead(bucketText(series[i].key, bucket), totals[i]), ...(rows.length ? [list] : [])]
  })
}

// ===== 什麼時候在用 =====

/** 一天的時間軸：一列一個應用，一格一小時，越滿越深 @param {HTMLElement} host */
export function renderLanes(host, data, slotOf) {
  const byId = new Map(data.list.map((row) => [row.id, row]))
  const grid = el('div', 'stime-lanes')
  data.lanes.forEach((lane, r) => {
    const row = byId.get(lane.id)
    const name = el('span', 'cu-row-name', row.name)
    name.title = row.name
    grid.append(name)
    lane.hours.forEach((sec, hour) => {
      const cell = heatCell(levelOf(sec, 3600), r * 24 + hour)
      cell.classList.add(`is-m${slotOf(row.cat)}`)
      grid.append(cell)
    })
  })
  grid.append(el('span'))
  for (const hour of [0, 6, 12, 18]) grid.append(el('span', 'cu-heat-label is-hour', `${hour} 時`))
  host.replaceChildren(grid)
  bindTip(host, (i) => {
    const lane = data.lanes[Math.floor(i / 24)]
    return [...tipHead(`${byId.get(lane.id).name} · ${i % 24}:00`, lane.hours[i % 24])]
  })
  return ''
}

/** 星期 × 小時 @returns {string} 最常用的時段 */
export function renderWeek(host, data) {
  const top = renderWeekHours(host, data.hours, (when, index) => tipHead(when, data.hours[index]))
  return top ? `最常在${top}` : ''
}

/** 最近一年，一格一天，點了看那天 @param {(day: string) => void} onPick */
export function renderYear(host, data, onPick) {
  const byTs = new Map(data.year.map(([day, sec]) => [dayOf(day).getTime(), sec]))
  renderYearDays(host, [...byTs], {
    from: dayOf(data.from).getTime(), to: dayOf(data.to).getTime() + 1,
    onPick,
    lines: (ts) => tipHead(new Date(ts).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short' }), byTs.get(ts) || 0)
  })
}
