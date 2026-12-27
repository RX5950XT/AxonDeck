/** 用量統計：各家 CLI 花的 token 與換算的金額。 */
import { desk } from './bridge.js'
import { attempt, button, el, haptic, listRow, skeleton } from './ui.js'

const RANGES = [['24h', '今天'], ['7d', '7 天'], ['30d', '30 天'], ['all', '全部']]
const compact = new Intl.NumberFormat('zh-TW', { notation: 'compact', maximumFractionDigits: 1 })
const money = (value) => `US$${value >= 100 ? Math.round(value).toLocaleString('en-US') : value.toFixed(2)}`
const when = (ts, bucket) => (bucket === 'hour' ? `${new Date(ts).getHours()} 時` : `${bucket === 'week' ? '週 ' : ''}${new Date(ts).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' })}`)

/** 一根一根的長條；手指按著滑過去看每一格的數字 */
function bars(series, bucket) {
  const box = el('div', 'chart')
  const read = el('p', 'chart-read')
  const plot = el('div', 'chart-plot')
  plot.dataset.noDrawer = ''
  const top = Math.max(1, ...series.map((row) => row.costUsd))
  const nodes = series.map((row) => { const bar = el('span', 'chart-bar'); const fill = el('i'); fill.style.height = `${(row.costUsd / top) * 100}%`; bar.append(fill); return bar })
  plot.append(...nodes)
  let at = -1
  const pick = (index) => {
    if (index === at || !series[index]) return
    nodes[at]?.classList.remove('is-on')
    if (at >= 0) haptic('tick')
    at = index
    nodes[at].classList.add('is-on')
    const row = series[at]
    read.replaceChildren(el('strong', '', money(row.costUsd)), el('span', '', `${when(row.ts, bucket)} · ${compact.format(row.tokens)} tokens · ${row.requests} 次`))
  }
  const touch = (event) => { const area = plot.getBoundingClientRect(); pick(Math.min(series.length - 1, Math.max(0, Math.floor(((event.clientX - area.left) / area.width) * series.length)))) }
  plot.addEventListener('pointerdown', (event) => { plot.setPointerCapture(event.pointerId); touch(event) })
  plot.addEventListener('pointermove', (event) => { if (event.buttons) touch(event) })
  const axis = el('div', 'chart-axis')
  axis.append(el('span', '', when(series[0].ts, bucket)), el('span', '', when(series.at(-1).ts, bucket)))
  box.append(read, plot, axis)
  pick(series.length - 1)
  return box
}

function share(rows, total) {
  const list = el('div', 'rows is-card')
  for (const row of rows) {
    const node = listRow({ label: row.label || row.key, note: `${compact.format(row.tokens)} tokens · ${row.requests} 次`, value: row.uncosted ? '沒有定價' : money(row.costUsd) })
    const bar = el('span', 'share')
    bar.style.width = `${total ? Math.max(1, (row.costUsd / total) * 100) : 0}%`
    node.append(bar)
    list.append(node)
  }
  return list
}

export async function usageStats(box) {
  let range = '7d'
  const tabs = el('div', 'tabs')
  const body = el('div', 'stack')
  for (const [key, label] of RANGES) {
    const node = button({ label, className: 'tab', run: () => { range = key; void load() } })
    node.dataset.key = key
    tabs.append(node)
  }
  box.replaceChildren(tabs, body)
  async function load(fresh = false) {
    for (const node of tabs.children) node.setAttribute('aria-selected', String(node.dataset.key === range))
    if (!fresh) body.replaceChildren(skeleton(6))
    const mine = range
    const data = await attempt(desk('codeusage:stats', { range }))
    if (!data || mine !== range) return
    const total = el('div', 'total')
    total.append(el('strong', '', money(data.summary.costUsd)), el('span', '', '照 API 價格換算，不是帳單'))
    const chart = data.series.length > 1 ? [bars(data.series, data.bucket)] : []
    body.replaceChildren(total, ...chart,
      el('h3', 'section', '模型'), share(data.models.slice(0, 12), data.summary.costUsd),
      el('h3', 'section', '來源'), share(data.providers.filter((row) => row.requests), data.summary.costUsd))
  }
  await load()
  // 先給現成的數字，背後再掃一次新的
  if (await attempt(desk('codeusage:sync')) !== undefined && box.contains(body)) await load(true)
}
