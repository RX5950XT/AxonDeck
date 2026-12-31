/**
 * 用量統計的圖（renderer）：趨勢堆疊長條、星期×小時、每日活動、token 組成。純 CSS／SVG，不引圖表套件。
 *
 * 顏色全部來自主題（codeusage.css）：同一種量的深淺用主題強調色調濃淡，只有「哪一顆模型」用不同色相。
 * 浮動數字整頁共用一個（`showTip`），畫在 top layer，不會被抽屜的捲動範圍切掉。
 */

import { METRICS, el, formatBucket, formatDay, formatPercent, formatTokens, formatMoney } from './code-usage-format.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const DAY_MS = 86400_000
/** 有自己顏色的模型數，其餘合成「其他」 */
export const COLOR_SLOTS = 6
const OTHER = COLOR_SLOTS

/** 四種 token，照單價由貴到便宜排，顏色也由深到淺 */
export const TOKEN_KINDS = [
  { key: 'output', label: '輸出' },
  { key: 'cacheWrite', label: '快取寫' },
  { key: 'input', label: '輸入' },
  { key: 'cacheRead', label: '快取讀' }
]

// ===== 浮動數字 =====

/** @type {HTMLElement | null} */
let tip = null

function hideTip() {
  if (tip?.matches(':popover-open')) tip.hidePopover()
}

/** @param {Node[]} lines @param {DOMRect} box 指到的那一格 */
function showTip(lines, box) {
  if (!tip) {
    tip = el('div', 'cu-root cu-tip')
    tip.setAttribute('popover', 'manual')
    tip.setAttribute('aria-hidden', 'true')
    document.body.append(tip)
  }
  tip.replaceChildren(...lines)
  if (!tip.matches(':popover-open')) tip.showPopover()
  const left = box.left + box.width / 2 - tip.offsetWidth / 2
  const above = box.top - tip.offsetHeight - 8
  tip.style.left = `${Math.round(Math.max(8, Math.min(left, window.innerWidth - tip.offsetWidth - 8)))}px`
  tip.style.top = `${Math.round(above > 8 ? above : box.bottom + 8)}px`
}

/** 三種量一行寫完；正在看的那種放大 @param {number[]} cell `[tokens, 花費, 請求]` */
function tipHead(title, cell, metric) {
  const rest = Object.entries(METRICS).filter(([key]) => key !== metric)
    .map(([key, m]) => (key === 'costUsd' ? m.format(cell[m.at]) : `${m.format(cell[m.at])} ${key === 'tokens' ? 'tokens' : '次'}`))
  const main = METRICS[metric]
  return [
    el('span', 'cu-tip-title', title),
    el('strong', 'cu-tip-main', `${main.format(cell[main.at])}${metric === 'requests' ? ' 次' : metric === 'tokens' ? ' tokens' : ''}`),
    el('span', 'cu-tip-sub', rest.join(' · '))
  ]
}

/**
 * 滑過 `[data-i]` 的格子就顯示那一格的數字。一個容器只綁一次，格子重畫不用重綁。
 * @param {HTMLElement} host
 * @param {(index: number) => Node[]} linesOf
 */
export function bindTip(host, linesOf) {
  host.cuLines = linesOf
  if (host.dataset.tip) return
  host.dataset.tip = '1'
  const over = (event) => {
    const cell = event.target instanceof Element ? event.target.closest('[data-i]') : null
    if (!cell) hideTip()
    else showTip(host.cuLines(Number(cell.dataset.i)), cell.getBoundingClientRect())
  }
  host.addEventListener('pointerover', over)
  host.addEventListener('focusin', over)
  host.addEventListener('pointerleave', hideTip)
  host.addEventListener('focusout', hideTip)
}

// ===== 趨勢 =====

/** 刻度取整數：最多四格 @param {number} max */
function niceStep(max) {
  const rough = max / 4
  const base = 10 ** Math.floor(Math.log10(rough))
  return [1, 2, 2.5, 5, 10].find((n) => n * base >= rough) * base
}

/** 時間軸上哪幾格要寫字 */
function tickLabels(series, bucket) {
  const date = (item) => new Date(item.ts)
  const short = (item) => `${date(item).getMonth() + 1}/${date(item).getDate()}`
  const marks = bucket === 'h6'
    ? series.map((item, i) => (date(item).getHours() === 0 ? [i, short(item)] : null)).filter(Boolean)
    : bucket === 'hour'
      ? series.map((item, i) => (date(item).getHours() % 3 === 0 ? [i, `${date(item).getHours()} 時`] : null)).filter(Boolean)
      : series.map((item, i) => [i, short(item)])
  const every = Math.max(1, Math.ceil(marks.length / 9))
  return marks.filter((_, i) => i % every === 0)
}

/**
 * 每格依模型堆疊的長條。
 * @param {HTMLElement} host
 * @param {{ series: any[], bucket: 'hour'|'h6'|'day'|'week', metric: keyof typeof METRICS, share: boolean,
 *   slotOf: (index: number) => number, nameOf: (index: number) => string, onPick: (ts: number) => void }} options
 *   `slotOf`：第幾顆模型 → 第幾個顏色（6＝其他）；`share`：每格都畫滿，只看占比
 */
export function renderTrend(host, { series, bucket, metric, share, slotOf, nameOf, onPick }) {
  const { at, format } = METRICS[metric]
  const totals = series.map((item) => item.mix.reduce((sum, cell) => sum + cell[at + 1], 0))
  const peak = Math.max(...totals, 0)
  if (!peak) {
    host.replaceChildren(el('p', 'cu-empty', '這段時間沒有用量'))
    return
  }
  const step = share ? 0.5 : niceStep(peak)
  const top = share ? 1 : Math.ceil(peak / step) * step

  const plot = el('div', 'cu-plot')
  for (let value = 0; value <= top + step / 2; value += step) {
    const line = el('div', 'cu-gridline')
    line.style.bottom = `${(value / top) * 100}%`
    line.append(el('span', '', share ? formatPercent(value) : value ? format(value).replace(/\.0+(?=\D|$)/, '') : '0'))
    plot.append(line)
  }
  const bars = el('div', 'cu-bars')
  series.forEach((item, i) => {
    const col = /** @type {HTMLButtonElement} */ (el('button', 'cu-col'))
    col.type = 'button'
    col.dataset.i = String(i)
    col.setAttribute('aria-label', `${formatBucket(item.ts, bucket)}：${format(totals[i])}`)
    const bar = el('span', 'cu-bar')
    bar.style.height = `${share ? (totals[i] ? 100 : 0) : (totals[i] / top) * 100}%`
    const slots = new Array(COLOR_SLOTS + 1).fill(0)
    for (const cell of item.mix) slots[slotOf(cell[0])] += cell[at + 1]
    slots.forEach((value, slot) => {
      if (!value) return
      const seg = el('span', `cu-seg is-m${slot}`)
      seg.dataset.slot = String(slot)
      seg.style.flexGrow = String(value / totals[i])
      bar.append(seg)
    })
    col.append(bar)
    bars.append(col)
  })
  plot.append(bars)

  const axis = el('div', 'cu-axis')
  axis.setAttribute('aria-hidden', 'true')
  for (const [i, text] of tickLabels(series, bucket)) {
    const label = el('span', '', text)
    label.style.left = `${((i + 0.5) / series.length) * 100}%`
    axis.append(label)
  }
  host.replaceChildren(plot, axis)

  host.onclick = (event) => {
    const col = event.target instanceof Element ? event.target.closest('.cu-col') : null
    if (col && bucket !== 'hour') onPick(series[Number(col.dataset.i)].ts)
  }
  bindTip(host, (i) => {
    const item = series[i]
    const cell = item.mix.reduce((sum, row) => [sum[0] + row[1], sum[1] + row[2], sum[2] + row[3]], [0, 0, 0])
    const rows = [...item.mix].sort((a, b) => b[at + 1] - a[at + 1]).filter((row) => row[at + 1] > 0)
    const list = el('div', 'cu-tip-list')
    for (const row of rows.slice(0, 8)) {
      list.append(el('span', `cu-dot is-m${slotOf(row[0])}`), el('span', '', nameOf(row[0])),
        el('span', 'cu-tip-num', format(row[at + 1])), el('span', 'cu-tip-num', formatPercent(row[at + 1] / totals[i])))
    }
    if (rows.length > 8) {
      const rest = rows.slice(8).reduce((sum, row) => sum + row[at + 1], 0)
      list.append(el('span', `cu-dot is-m${OTHER}`), el('span', '', `另外 ${rows.length - 8} 個`),
        el('span', 'cu-tip-num', format(rest)), el('span', 'cu-tip-num', formatPercent(rest / totals[i])))
    }
    return [...tipHead(formatBucket(item.ts, bucket), cell, metric), ...(rows.length ? [list] : [])]
  })
}

/** 把某個顏色以外的都變淡；傳 null 還原 @param {HTMLElement} host @param {number | null} slot */
export function highlightSlot(host, slot) {
  for (const seg of host.querySelectorAll('.cu-seg')) seg.classList.toggle('is-dim', slot !== null && seg.dataset.slot !== String(slot))
}

/**
 * 迷你走勢：只看形狀，不標數字。
 * @param {number[]} values
 * @returns {SVGSVGElement}
 */
export function sparkline(values) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'cu-spark')
  svg.setAttribute('viewBox', '0 0 100 24')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const max = Math.max(...values, 0)
  if (values.length < 2 || !max) return svg
  const points = values.map((v, i) => `${((i * 100) / (values.length - 1)).toFixed(1)},${(22.5 - (v / max) * 21).toFixed(1)}`)
  const area = document.createElementNS(SVG_NS, 'path')
  area.setAttribute('class', 'cu-spark-area')
  area.setAttribute('d', `M0,24 L${points.join(' L')} L100,24 Z`)
  const line = document.createElementNS(SVG_NS, 'polyline')
  line.setAttribute('class', 'cu-spark-line')
  line.setAttribute('points', points.join(' '))
  svg.append(area, line)
  return svg
}

// ===== 深淺格 =====

/** 深淺照開根號給：少數幾格特別高時，其他格才不會全部糊成一片 */
export const levelOf = (value, max) => (value > 0 && max > 0 ? Math.max(0.12, Math.sqrt(value / max)) : 0)

/** @param {number} level 0～1 @param {number} index */
export function heatCell(level, index) {
  const cell = el('span', 'cu-cell')
  if (level) cell.style.setProperty('--level', `${Math.round(level * 100)}%`)
  cell.dataset.i = String(index)
  return cell
}

/** 星期一排在最上面 */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]
const WEEK_NAMES = ['日', '一', '二', '三', '四', '五', '六']

/**
 * 星期 × 小時。
 * @param {HTMLElement} host
 * @param {number[]} values 168 格，星期日 0 點起
 * @param {(when: string, index: number) => Node[]} linesOf 滑過去的數字
 * @returns {string} 最多的那一格，例如「週三 21 時」
 */
export function renderWeekHours(host, values, linesOf) {
  const max = Math.max(...values)
  const grid = el('div', 'cu-hours')
  for (const day of WEEK_ORDER) {
    grid.append(el('span', 'cu-heat-label', WEEK_NAMES[day]))
    for (let hour = 0; hour < 24; hour += 1) {
      const index = day * 24 + hour
      grid.append(heatCell(levelOf(values[index], max), index))
    }
  }
  grid.append(el('span'))
  for (const hour of [0, 6, 12, 18]) {
    const label = el('span', 'cu-heat-label is-hour', `${hour} 時`)
    grid.append(label)
  }
  host.replaceChildren(grid)
  const when = (index) => `週${WEEK_NAMES[Math.floor(index / 24)]} ${index % 24} 時`
  bindTip(host, (index) => linesOf(when(index), index))
  return max ? when(values.indexOf(max)) : ''
}

/**
 * 用量統計的星期 × 小時。
 * @param {HTMLElement} host
 * @param {number[][]} hours 168 格 `[tokens, 花費, 請求]`，星期日 0 點起
 * @param {keyof typeof METRICS} metric
 * @returns {string} 最常用的時段
 */
export function renderHours(host, hours, metric) {
  const { at } = METRICS[metric]
  const top = renderWeekHours(host, hours.map((cell) => cell[at]), (when, index) => tipHead(when, hours[index], metric))
  return top && `最忙 ${top}`
}

/**
 * 一欄一週、一格一天，最近一年。
 * @param {HTMLElement} host
 * @param {[number, number][]} days `[當天零點, 量]`，由舊到新
 * @param {{ from: number, to: number, onPick: (ts: number) => void, lines: (ts: number) => Node[] }} options 目前選的範圍會框起來
 */
export function renderYearDays(host, days, { from, to, onPick, lines }) {
  const byTs = new Map(days)
  const max = Math.max(0, ...days.map((day) => day[1]))
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const monday = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7))
  const last = monday(today)
  const used = days.length ? Math.round((last.getTime() - monday(new Date(days[0][0])).getTime()) / (7 * DAY_MS)) + 1 : 0
  const weeks = Math.min(53, Math.max(26, used))
  const grid = el('div', 'cu-days')
  grid.style.setProperty('--weeks', String(weeks))
  const stamps = []
  let month = -1
  for (let week = 0; week < weeks; week += 1) {
    const start = new Date(last.getFullYear(), last.getMonth(), last.getDate() - (weeks - 1 - week) * 7)
    // 月份寫在那個月第一個整週上面；最後兩欄放不下字就不寫
    const label = el('span', 'cu-heat-label is-month', start.getMonth() !== month && start.getDate() <= 7 && week < weeks - 1 ? `${start.getMonth() + 1}月` : '')
    if (start.getDate() <= 7) month = start.getMonth()
    grid.append(label)
    for (let d = 0; d < 7; d += 1) {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + d)
      const ts = date.getTime()
      const cell = heatCell(levelOf(byTs.get(ts) || 0, max), stamps.length)
      stamps.push(ts)
      cell.classList.toggle('is-future', ts > today.getTime())
      cell.classList.toggle('is-picked', ts + DAY_MS > from && ts < to)
      grid.append(cell)
    }
  }
  host.replaceChildren(grid)
  host.onclick = (event) => {
    const cell = event.target instanceof Element ? event.target.closest('.cu-cell:not(.is-future)') : null
    if (cell) onPick(stamps[Number(cell.dataset.i)])
  }
  bindTip(host, (i) => lines(stamps[i]))
}

/**
 * 用量統計的每日活動。
 * @param {HTMLElement} host
 * @param {number[][]} days `[零點, tokens, 花費, 請求]`，由舊到新
 * @param {keyof typeof METRICS} metric
 * @param {{ from: number, to: number, onPick: (ts: number) => void }} options
 */
export function renderDays(host, days, metric, options) {
  const { at } = METRICS[metric]
  const byTs = new Map(days.map((day) => [day[0], day.slice(1)]))
  renderYearDays(host, days.map((day) => [day[0], day[at + 1]]), {
    ...options, lines: (ts) => tipHead(formatDay(ts), byTs.get(ts) || [0, 0, 0], metric)
  })
}

// ===== token 組成 =====

/**
 * 四種 token 各占多少量、多少錢：兩條並排，看得出「量大的不一定貴」。
 * @param {HTMLElement} host
 * @param {Record<string, number>} tokens
 * @param {Record<string, number>} costs
 */
export function renderKinds(host, tokens, costs) {
  const sum = (values) => TOKEN_KINDS.reduce((total, kind) => total + (values[kind.key] || 0), 0)
  const totalTokens = sum(tokens)
  const totalCost = sum(costs)
  const bar = (label, values, total) => {
    const row = el('div', 'cu-kind-bar')
    const track = el('div', 'cu-kind-track')
    for (const kind of TOKEN_KINDS) {
      if (!values[kind.key]) continue
      const seg = el('span', `is-${kind.key}`)
      seg.style.flexGrow = String(values[kind.key] / total)
      track.append(seg)
    }
    row.append(el('span', 'cu-heat-label', label), track)
    return row
  }
  const table = el('div', 'cu-kind-table')
  for (const kind of TOKEN_KINDS) {
    const amount = tokens[kind.key] || 0
    const cost = costs[kind.key] || 0
    table.append(el('span', `cu-dot is-${kind.key}`), el('span', '', kind.label),
      el('span', 'cu-num', formatTokens(amount)), el('span', 'cu-num is-dim', totalTokens ? formatPercent(amount / totalTokens) : ''),
      el('span', 'cu-num', formatMoney(cost)), el('span', 'cu-num is-dim', totalCost ? formatPercent(cost / totalCost) : ''))
  }
  host.replaceChildren(bar('量', tokens, totalTokens), bar('錢', costs, totalCost), table)
}
