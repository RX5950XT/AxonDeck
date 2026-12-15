/**
 * 用量統計（renderer）：工作區額度條上方抽屜的一塊，按條上「用量統計」開（quota-bar.js）。
 *
 * 跟工作區底下那條「訂閱額度」看的是兩件事：那邊是**還剩多少**（官方 API），
 * 這邊是**實際用掉多少 token、跑幾次、大概多少錢**（本機 session 記錄）。
 *
 * 版面：KPI 一列（花費／請求／Tokens／快取命中／主力模型）＋ token 組成條，
 * 底下三欄：趨勢（token 堆疊與各模型占比兩張圖共用時間軸）、依工具、依模型。
 * 單價由 main 自動從 models.dev 更新，這裡不給編輯。
 * 圖表是純 CSS／SVG，不引任何圖表套件；DOM 全程 `createElement` ＋ `textContent`，零 innerHTML。
 */

import '../styles/codeusage.css'

const electronAPI = window.electronAPI
const SVG_NS = 'http://www.w3.org/2000/svg'

let bound = false
let range = '7d'
/** 自訂範圍的起訖日（`YYYY-MM-DD`，含迄日當天） */
let customFrom = ''
let customTo = ''
/** @type {object | null} */
let latest = null
let syncing = false

/**
 * 四種 token 的顯示順序＝長條由下往上堆疊的順序，也是圖例與明細的順序。
 * 只顯示一個總數的話，「幾十億 token」看不出是真的在打模型還是在讀快取（價差 10 倍）。
 */
const TOKEN_PARTS = Object.freeze([
  { key: 'input', label: '輸入' },
  { key: 'output', label: '輸出' },
  { key: 'cacheRead', label: '快取讀' },
  { key: 'cacheWrite', label: '快取寫' }
])

// ===== 小工具 =====

/**
 * @param {string} tag
 * @param {string} className
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** @param {number} value */
function formatTokens(value) {
  const n = Number(value) || 0
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}

/** @param {number} value */
function formatMoney(value) {
  const n = Number(value) || 0
  if (n === 0) return '$0'
  if (n >= 1000) return `$${Math.round(n).toLocaleString()}`
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`
}

/** @param {number} ratio 0～1 */
function formatPercent(ratio) {
  const pct = (Number(ratio) || 0) * 100
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`
}

/**
 * @param {number} ts
 * @param {'hour'|'day'|'week'} bucket
 */
function formatBucket(ts, bucket) {
  const date = new Date(ts)
  const day = `${date.getMonth() + 1}/${date.getDate()}`
  if (bucket === 'hour') return `${day} ${String(date.getHours()).padStart(2, '0')}:00`
  return bucket === 'week' ? `${day} 起一週` : day
}

/** 時間軸上的短標籤：小時桶只寫幾點 */
function formatTick(ts, bucket) {
  const date = new Date(ts)
  return bucket === 'hour' ? `${String(date.getHours()).padStart(2, '0')}:00` : `${date.getMonth() + 1}/${date.getDate()}`
}

/** 一列的 token 總量（快取寫入 5m 與 1h 合成一項） */
function tokensOf(item) {
  return (item.input || 0) + (item.output || 0) + (item.cacheRead || 0) + (item.cacheWrite || 0) + (item.cacheWrite1h || 0)
}

/** 有沒有算到錢：沒有單價的不能當成 $0 */
function costText(item) {
  return item.uncosted && !item.costUsd ? '未計費' : formatMoney(item.costUsd)
}

/**
 * @template T
 * @param {Promise<{ ok: boolean, data?: T, error?: { message: string } }>} promise
 * @param {string} fallback
 * @returns {Promise<T>}
 */
async function call(promise, fallback) {
  const result = await promise
  const errorEl = document.getElementById('cuError')
  if (!result?.ok) {
    const message = result?.error?.message || fallback
    if (errorEl) {
      errorEl.textContent = message
      errorEl.classList.remove('hidden')
    }
    throw new Error(message)
  }
  errorEl?.classList.add('hidden')
  return result.data
}

/**
 * 一列的 token 與花費明細（浮動提示、title 用）。沒有量的那一項不列。
 * @param {object} item
 */
function partsText(item) {
  const lines = TOKEN_PARTS
    .filter((part) => (item[part.key] || 0) > 0)
    .map((part) => {
      const cost = item.costParts?.[part.key] || 0
      return `${part.label} ${formatTokens(item[part.key])}${cost > 0.00005 ? `（${formatMoney(cost)}）` : ''}`
    })
  return lines.join(' · ')
}

/**
 * 迷你折線（KPI 裡的走勢）：只看形狀，不標數字。
 * @param {number[]} values
 * @returns {SVGSVGElement | null}
 */
function sparkline(values) {
  if (values.length < 2 || !values.some((v) => v > 0)) return null
  const max = Math.max(...values)
  const step = 100 / (values.length - 1)
  const points = values.map((v, i) => `${(i * step).toFixed(2)},${(22 - (v / max) * 20).toFixed(2)}`)
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'cu-spark')
  svg.setAttribute('viewBox', '0 0 100 24')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const area = document.createElementNS(SVG_NS, 'path')
  area.setAttribute('class', 'cu-spark-area')
  area.setAttribute('d', `M0,24 L${points.join(' L')} L100,24 Z`)
  const line = document.createElementNS(SVG_NS, 'polyline')
  line.setAttribute('class', 'cu-spark-line')
  line.setAttribute('points', points.join(' '))
  svg.append(area, line)
  return svg
}

// ===== 渲染：KPI 與組成 =====

/**
 * @param {string} label
 * @param {string} value
 * @param {string} [sub]
 * @param {Node | null} [extra]
 */
function kpi(label, value, sub, extra) {
  const node = el('div', 'cu-kpi')
  node.append(el('span', 'cu-kpi-label', label), el('span', 'cu-kpi-value', value))
  if (sub) node.append(el('span', 'cu-kpi-sub', sub))
  if (extra) node.append(extra)
  return node
}

/** 快取命中率的小量表 */
function meter(ratio) {
  const track = el('div', 'cu-meter')
  const fill = el('div', 'cu-meter-fill')
  fill.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`
  track.append(fill)
  return track
}

function renderKpis() {
  const host = document.getElementById('cuKpis')
  if (!host || !latest) return
  const s = latest.summary
  const series = latest.series || []
  const total = tokensOf(s)
  const prompt = (s.input || 0) + (s.cacheRead || 0) + (s.cacheWrite || 0) + (s.cacheWrite1h || 0)
  const hit = prompt ? (s.cacheRead || 0) / prompt : 0
  const costed = s.requests - (s.uncostedRequests || 0)
  const top = [...(latest.models || [])].sort((a, b) => (b.costUsd || 0) - (a.costUsd || 0))[0]

  host.replaceChildren(
    kpi('花費（估）', formatMoney(s.costUsd), `平均 ${formatMoney(costed > 0 ? s.costUsd / costed : 0)}／次`,
      sparkline(series.map((item) => item.costUsd || 0))),
    kpi('請求', s.requests.toLocaleString(), `${series.filter((item) => item.requests > 0).length}／${series.length} 段有用量`,
      sparkline(series.map((item) => item.requests || 0))),
    kpi('Tokens', formatTokens(total), `輸出 ${formatTokens(s.output)}`, sparkline(series.map((item) => item.tokens || 0))),
    kpi('快取命中', formatPercent(hit), `讀 ${formatTokens(s.cacheRead)}`, meter(hit)),
    kpi('主力模型', top?.key || '—', top ? `${formatMoney(top.costUsd)} · ${formatPercent(s.costUsd ? top.costUsd / s.costUsd : 0)}` : '')
  )
}

/** token 組成：一條 100% 堆疊條＋圖例（名稱、量、占比），顏色跟趨勢圖同一組 */
function renderMix() {
  const host = document.getElementById('cuMix')
  if (!host || !latest) return
  const s = latest.summary
  const values = TOKEN_PARTS.map((part) => ({
    ...part,
    value: part.key === 'cacheWrite' ? (s.cacheWrite || 0) + (s.cacheWrite1h || 0) : (s[part.key] || 0)
  }))
  const total = values.reduce((sum, part) => sum + part.value, 0)
  const bar = el('div', 'cu-mix-bar')
  const legend = el('div', 'cu-mix-legend')
  for (const part of values) {
    if (part.value > 0) {
      const seg = el('div', `cu-mix-seg is-${part.key}`)
      seg.style.flexGrow = String(part.value)
      seg.title = `${part.label} ${formatTokens(part.value)}（${formatPercent(part.value / total)}）`
      bar.append(seg)
    }
    const item = el('span', 'cu-legend-item')
    item.append(el('span', `cu-legend-dot is-${part.key}`), el('span', 'cu-legend-label', part.label),
      el('span', 'cu-legend-value', `${formatTokens(part.value)} · ${total ? formatPercent(part.value / total) : '0%'}`))
    legend.append(item)
  }
  bar.setAttribute('role', 'img')
  bar.setAttribute('aria-label', values.map((part) => `${part.label} ${formatTokens(part.value)}`).join('，'))
  host.replaceChildren(bar, legend)
}

function renderNotes() {
  const s = latest.summary
  const note = document.getElementById('cuUncosted')
  if (note) {
    const models = latest.uncostedModels || []
    // 沒有單價的模型不能當成 0 塊，否則總花費會少一截而且看不出來
    note.classList.toggle('hidden', !models.length)
    if (models.length) {
      note.textContent = `${models.length} 個模型查不到公開單價（${s.uncostedRequests} 次請求未計費）：${models.join('、')}`
    }
  }

  // 條上那顆按鈕順便帶目前範圍的花費，下次不用打開也看得到
  const chip = document.getElementById('quotaStatsValue')
  const rangeLabel = range === 'custom'
    ? [customFrom, customTo].map((day) => day.slice(5).split('-').map(Number).join('/')).join('～')
    : document.querySelector(`#cuRangeGroup [data-cu-range="${range}"]`)?.textContent?.trim() || ''
  if (chip) chip.textContent = `${rangeLabel} ${formatMoney(s.costUsd)}`.trim()

  const syncedAt = document.getElementById('cuSyncedAt')
  if (syncedAt) {
    syncedAt.textContent = latest.syncedAt ? `掃描於 ${new Date(latest.syncedAt).toLocaleString()}` : '尚未掃描'
  }
  const foot = document.getElementById('cuFootnote')
  if (foot) {
    const priced = latest.pricesUpdatedAt
      ? `單價每 12 小時自動從 models.dev 更新（上次 ${new Date(latest.pricesUpdatedAt).toLocaleString()}）`
      : '單價暫用內建表（還沒連上 models.dev）'
    foot.textContent = `花費依 API 公開單價估算，訂閱方案扣的是額度不是這筆錢；${priced}。`
  }
}

// ===== 渲染：趨勢 =====

/**
 * 一欄的浮動提示。純 CSS 顯隱（`:hover`）：原生 `title` 要等一秒、也排不了多行。
 * @param {object} item
 */
function barTip(item) {
  const tip = el('div', 'cu-bar-tip')
  tip.append(el('span', 'cu-bar-tip-time', formatBucket(item.ts, latest.bucket)))
  tip.append(el('span', 'cu-bar-tip-main', `${item.requests} 次 · ${formatTokens(item.tokens)} tokens · ${costText(item)}`))
  const detail = partsText(item)
  if (detail) tip.append(el('span', 'cu-bar-tip-parts', detail))
  return tip
}

/**
 * 第 i 顆模型的顏色：色盤 8 格依序用，用完再換淡一階、深一階（模型多時也每顆都列出來）。
 * @param {number} i
 */
function mixColor(i) {
  const base = `var(--cu-m${i % 8})`
  const round = Math.floor(i / 8) % 3
  if (round === 0) return base
  return `color-mix(in srgb, ${base} 55%, ${round === 1 ? '#fff' : '#000'})`
}

/** 色點（顏色由 `mixColor` 給） */
function mixDot(i) {
  const dot = el('span', 'cu-legend-dot')
  dot.style.backgroundColor = mixColor(i)
  return dot
}

/**
 * 模型占比那一欄的浮動提示：各模型占這格 token 的幾成（由大到小）。
 * @param {object} item
 * @param {string[]} names `mixModels`
 */
function mixTip(item, names) {
  const tip = el('div', 'cu-bar-tip')
  tip.append(el('span', 'cu-bar-tip-time', formatBucket(item.ts, latest.bucket)))
  const total = (item.mix || []).reduce((sum, value) => sum + value, 0)
  const rows = (item.mix || []).map((value, i) => ({ value, i })).filter((row) => row.value > 0).sort((a, b) => b.value - a.value)
  for (const row of rows) {
    const line = el('span', 'cu-bar-tip-mix')
    line.append(mixDot(row.i), el('span', '', `${names[row.i]} ${formatPercent(row.value / total)} · ${formatTokens(row.value)}`))
    tip.append(line)
  }
  if (!rows.length) tip.append(el('span', 'cu-bar-tip-parts', '沒有用量'))
  return tip
}

function renderTrend() {
  const tokenHost = document.getElementById('cuChart')
  const mixHost = document.getElementById('cuMixChart')
  const axis = document.getElementById('cuAxis')
  const peak = document.getElementById('cuPeak')
  if (!tokenHost || !mixHost || !axis || !latest) return
  const series = latest.series || []
  const names = latest.mixModels || []
  const maxTokens = Math.max(1, ...series.map((item) => item.tokens))
  tokenHost.replaceChildren()
  mixHost.replaceChildren()

  for (const item of series) {
    // token：四段堆疊，段高用 flex-grow 給比例（四段加起來一定填滿）
    const col = el('div', 'cu-bar-col')
    const bar = el('div', 'cu-bar')
    bar.style.height = `${(item.tokens / maxTokens) * 100}%`
    for (const part of TOKEN_PARTS) {
      const value = item[part.key] || 0
      if (!value) continue
      const seg = el('div', `cu-bar-seg is-${part.key}`)
      seg.style.flexGrow = String(value)
      bar.append(seg)
    }
    col.append(bar, barTip(item))
    col.setAttribute('aria-label', `${formatBucket(item.ts, latest.bucket)}：${item.requests} 次，${formatTokens(item.tokens)} tokens，${costText(item)}`)
    tokenHost.append(col)

    // 模型占比：每格都是滿的（100%），沒有用量的格留空
    const mixCol = el('div', 'cu-bar-col')
    const mixBar = el('div', 'cu-bar is-mix')
    mixBar.style.height = item.tokens > 0 ? '100%' : '0'
    ;(item.mix || []).forEach((value, i) => {
      if (!value) return
      const seg = el('div', 'cu-bar-seg')
      seg.style.flexGrow = String(value)
      seg.style.backgroundColor = mixColor(i)
      mixBar.append(seg)
    })
    mixCol.append(mixBar, mixTip(item, names))
    mixHost.append(mixCol)
  }
  if (!series.length) tokenHost.append(el('p', 'cc-empty', '這段時間沒有資料。'))

  // 時間軸只標頭、中、尾三格，夠看出範圍又不擠
  axis.replaceChildren()
  if (series.length) {
    const picks = [...new Set([0, Math.floor((series.length - 1) / 2), series.length - 1])]
    for (const index of picks) axis.append(el('span', '', formatTick(series[index].ts, latest.bucket)))
  }
  if (peak) {
    const top = series.reduce((best, item) => (item.tokens > (best?.tokens || 0) ? item : best), null)
    peak.textContent = top ? `峰值 ${formatTokens(top.tokens)} · ${formatBucket(top.ts, latest.bucket)}` : ''
  }

  // 模型占比的圖例：只列這段時間真的有出現的
  const legend = document.getElementById('cuMixLegend')
  if (legend) {
    const used = names.map((name, i) => ({ name, i })).filter(({ i }) => series.some((item) => (item.mix?.[i] || 0) > 0))
    legend.replaceChildren(...used.map(({ name, i }) => {
      const item = el('span', 'cu-legend-item')
      item.append(mixDot(i), el('span', 'cu-legend-label', name))
      return item
    }))
  }
}

// ===== 渲染：排行 =====

/**
 * 一列：名稱｜長條｜量與錢｜占比。明細（各種 token 與各自的錢）放 title。
 * @param {object} row
 * @param {{ label: string, bar: HTMLElement, value: string, share: string, note?: string }} cells
 */
function rankRow(row, cells) {
  const item = el('div', 'cu-rank-row')
  item.append(el('span', 'cu-rank-name', cells.label), cells.bar, el('span', 'cu-rank-value', cells.value),
    el('span', 'cu-rank-share', cells.share))
  item.title = [cells.label, partsText(row), cells.note].filter(Boolean).join('\n')
  return item
}

/** 分段長條：同一列裡看得出這些 token 有多少是快取 */
function stackedTrack(row, max) {
  const track = el('div', 'cu-rank-track')
  for (const part of TOKEN_PARTS) {
    const amount = part.key === 'cacheWrite' ? (row.cacheWrite || 0) + (row.cacheWrite1h || 0) : (row[part.key] || 0)
    if (!amount) continue
    const fill = el('div', `cu-rank-fill is-${part.key}`)
    fill.style.width = `${(amount / max) * 100}%`
    track.append(fill)
  }
  return track
}

function renderProviders() {
  const host = document.getElementById('cuProviders')
  if (!host || !latest) return
  const rows = (latest.providers || []).filter((row) => row.requests > 0)
  const totalCost = rows.reduce((sum, row) => sum + (row.costUsd || 0), 0)
  // 全部都沒算到錢時改用 token 占比，長條才不會整排空白
  const byCost = totalCost > 0
  const total = byCost ? totalCost : rows.reduce((sum, row) => sum + row.tokens, 0)
  host.replaceChildren(...[...rows].sort((a, b) => (byCost ? b.costUsd - a.costUsd : b.tokens - a.tokens)).map((row) => {
    const share = total ? (byCost ? row.costUsd : row.tokens) / total : 0
    const track = el('div', 'cu-rank-track')
    const fill = el('div', 'cu-rank-fill is-share')
    fill.style.width = `${share * 100}%`
    track.append(fill)
    // 例如 Antigravity 只統計得到經過反代的那段，不講的話數字看起來像完整的
    return rankRow(row, {
      label: row.note ? `${row.label} *` : row.label,
      bar: track,
      value: `${formatTokens(row.tokens)} · ${costText(row)}`,
      share: formatPercent(share),
      note: row.note
    })
  }))
  if (!rows.length) host.append(el('p', 'cc-empty', '沒有資料。'))
}

function renderModels() {
  const host = document.getElementById('cuModels')
  if (!host || !latest) return
  const rows = latest.models || []
  const max = Math.max(1, ...rows.map((row) => row.tokens))
  const totalCost = latest.summary.costUsd || 0
  host.replaceChildren(...rows.map((row) => rankRow(row, {
    label: row.key,
    bar: stackedTrack(row, max),
    value: `${formatTokens(row.tokens)} · ${costText(row)}`,
    share: totalCost ? formatPercent((row.costUsd || 0) / totalCost) : ''
  })))
  if (!rows.length) host.append(el('p', 'cc-empty', '沒有資料。'))
}

function render() {
  if (!latest) return
  renderKpis()
  renderMix()
  renderNotes()
  renderTrend()
  renderProviders()
  renderModels()

  document.querySelectorAll('#cuRangeGroup .agy-range-btn').forEach((btn) => {
    const on = btn.dataset.cuRange === range
    btn.classList.toggle('is-active', on)
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
  })
  renderCustomRange()
}

/** @param {Date} date */
function dayString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function renderCustomRange() {
  const box = document.getElementById('cuCustomRange')
  const fromInput = /** @type {HTMLInputElement | null} */ (document.getElementById('cuFrom'))
  const toInput = /** @type {HTMLInputElement | null} */ (document.getElementById('cuTo'))
  if (!box || !fromInput || !toInput) return
  box.hidden = range !== 'custom'
  const today = dayString(new Date())
  fromInput.value = customFrom
  toInput.value = customTo
  // 起日不能晚於迄日、兩邊都不能選未來
  fromInput.max = customTo || today
  toInput.min = customFrom
  toInput.max = today
}

function onCustomDateChange() {
  const fromValue = /** @type {HTMLInputElement} */ (document.getElementById('cuFrom')).value
  const toValue = /** @type {HTMLInputElement} */ (document.getElementById('cuTo')).value
  // 清空或起訖顛倒時不送，等使用者選完
  if (!fromValue || !toValue || fromValue > toValue) return
  customFrom = fromValue
  customTo = toValue
  void refresh()
}

// ===== 生命週期 =====

let refreshSeq = 0

async function refresh() {
  const seq = ++refreshSeq
  try {
    const query = range === 'custom' ? { range, from: customFrom, to: customTo } : { range }
    const data = await call(electronAPI.codeusage.stats(query), '讀取用量統計失敗')
    // 連點兩個範圍時，慢回來的舊範圍不能蓋掉新的
    if (seq !== refreshSeq) return
    latest = data
    render()
    if (latest?.needsRescan && !syncing) {
      void runSync()
    }
  } catch {
    // call() 已經顯示訊息
  }
}

/**
 * 只有一顆按鈕：增量掃描。「整份重讀」不另外給鈕——統計規則改版時 main 的
 * `sync()` 會自己先 reset 再重讀（`pricing.needsFullRescan`），使用者不必知道有這件事。
 */
async function runSync() {
  if (syncing) return
  syncing = true
  const btn = /** @type {HTMLButtonElement} */ (document.getElementById('cuSyncBtn'))
  const label = btn?.textContent || '掃描'
  if (btn) {
    btn.disabled = true
    btn.textContent = '掃描中…'
  }
  try {
    await call(electronAPI.codeusage.sync(), '掃描本機記錄失敗')
    await refresh()
  } catch {
    // call() 已經顯示訊息
  } finally {
    syncing = false
    if (btn) {
      btn.disabled = false
      btn.textContent = label
    }
  }
}

function bindOnce() {
  if (bound) return
  bound = true

  document.querySelectorAll('#cuRangeGroup .agy-range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      range = btn.dataset.cuRange || '7d'
      if (range === 'custom' && !customFrom) {
        // 第一次點自訂先給最近 30 天，使用者再從這裡改
        customTo = dayString(new Date())
        customFrom = dayString(new Date(Date.now() - 29 * 24 * 3600_000))
      }
      void refresh()
    })
  })
  document.getElementById('cuFrom')?.addEventListener('change', onCustomDateChange)
  document.getElementById('cuTo')?.addEventListener('change', onCustomDateChange)
  document.getElementById('cuSyncBtn')?.addEventListener('click', () => void runSync())
}

export function refreshCodeUsagePage() {
  bindOnce()
  void refresh()
}
