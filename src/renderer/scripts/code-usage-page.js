/**
 * 用量統計（renderer）：額度條上方抽屜的一塊，按條上那串花費打開（quota-bar.js）。
 *
 * 跟條上的「訂閱額度」看的是兩件事：那邊是**還剩多少**（官方 API），
 * 這邊是**實際用掉多少 token、跑幾次、大概多少錢**（本機 session 記錄）。
 *
 * 版面：最上面選時間與要看哪種量，底下每張圖一起換；數字一列、趨勢＋模型、時段＋組成＋工具、每日活動。
 * 圖在 code-usage-charts.js。打開時先畫上次掃描的數字，同時在背景掃一次，有變才重畫。
 * DOM 全程 `createElement` ＋ `textContent`，零 innerHTML。
 */

import '../styles/codeusage.css'
import { COLOR_SLOTS, TOKEN_KINDS, highlightSlot, renderDays, renderHours, renderKinds, renderTrend, sparkline } from './code-usage-charts.js'
import { METRICS, costText, el, formatCount, formatDay, formatMoney, formatPercent, formatTokens } from './code-usage-format.js'
import { addDays, dayString, rangeLabel, shortDay, toggleRangeCalendar } from './range-calendar.js'
import { toolIcon } from './ws-tool-icons.js'

const electronAPI = window.electronAPI
const DAY_MS = 86400_000
/** 統計裡的家名 → 圖示名 */
const PROVIDER_ICONS = { antigravity: 'agy' }

let bound = false
let range = '7d'
/** 自訂範圍的起訖日（`YYYY-MM-DD`，含迄日當天） */
let customFrom = ''
let customTo = ''
/** @type {keyof typeof METRICS} */
let metric = 'costUsd'
/** 趨勢每格畫滿，只看各模型占比 */
let share = false
/** @type {any} */
let latest = null
let syncing = false
let refreshSeq = 0
/**
 * 模型 → 第幾個顏色（這個範圍的）。
 * @type {Map<string, number>}
 */
let colors = new Map()
/**
 * 每顆模型第一次拿到的顏色。換到別的範圍再換回來要是同一色，不然剛記住的又對不起來。
 * @type {Map<string, number>}
 */
let firstColors = new Map()

const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id))
const tokensOf = (item) => (item.input || 0) + (item.output || 0) + (item.cacheRead || 0) + (item.cacheWrite || 0) + (item.cacheWrite1h || 0)

/**
 * @template T
 * @param {Promise<{ ok: boolean, data?: T, error?: { message: string } }>} promise
 * @param {string} fallback
 * @returns {Promise<T>}
 */
async function call(promise, fallback) {
  const result = await promise
  const errorEl = byId('cuError')
  if (!result?.ok) {
    const message = result?.error?.message || fallback
    errorEl.textContent = message
    errorEl.classList.remove('hidden')
    throw new Error(message)
  }
  errorEl.classList.add('hidden')
  return result.data
}

// ===== 條上那顆按鈕 =====

function rangeText() {
  if (range === 'custom') return rangeLabel(customFrom, customTo)
  return document.querySelector(`#cuRangeGroup [data-cu-range="${range}"]`)?.textContent?.trim() || ''
}

/** 範圍、花費、token 數 */
function renderButton() {
  const btn = byId('quotaStatsBtn')
  if (!btn || !latest) return
  const { summary, syncedAt } = latest
  const parts = [rangeText(), formatMoney(summary.costUsd), `${formatTokens(tokensOf(summary))} tokens`]
  btn.replaceChildren(...parts.map((text, i) => el('span', i === 1 ? 'quota-stats-cost' : '', text)))
  btn.setAttribute('aria-label', `用量統計：${parts.join('，')}`)
  btn.title = syncedAt ? `花費依 API 單價估算，掃描於 ${new Date(syncedAt).toLocaleString()}` : '還沒掃描過本機記錄，點開就會掃描'
}

// ===== 數字一列 =====

/** 跟上一段同樣長的時間比 */
function delta(now, before) {
  if (!latest.before || !before) return null
  const change = now / before - 1
  const node = el('span', 'cu-delta', `${change >= 0 ? '▲' : '▼'} ${change > 9.99 ? '>999%' : formatPercent(Math.abs(change))}`)
  node.title = '跟前一段同樣長的時間比'
  return node
}

/** @param {string} label @param {string} value @param {string} sub @param {{ delta?: Node | null, extra?: Node | null }} [more] */
function kpi(label, value, sub, more = {}) {
  const node = el('div', 'cu-kpi')
  const main = el('div', 'cu-kpi-main')
  main.append(el('span', 'cu-kpi-value', value))
  if (more.delta) main.append(more.delta)
  node.append(el('span', 'cu-kpi-label', label), main, el('span', 'cu-kpi-sub', sub))
  if (more.extra) node.append(more.extra)
  return node
}

function meter(ratio) {
  const track = el('div', 'cu-meter')
  const fill = el('div', 'cu-meter-fill')
  fill.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`
  track.append(fill)
  return track
}

function renderKpis() {
  const { summary: s, series, before } = latest
  const total = tokensOf(s)
  const prompt = total - (s.output || 0)
  const hit = prompt ? s.cacheRead / prompt : 0
  const costed = s.requests - (s.uncostedRequests || 0)
  const inRange = latest.days.filter((day) => day[0] + DAY_MS > latest.from && day[0] < latest.to)
  const top = inRange.reduce((best, day) => (day[2] > (best?.[2] || 0) ? day : best), null)
  const spark = (key) => sparkline(series.map((item) => item[key] || 0))
  byId('cuKpis').replaceChildren(
    kpi('花費', formatMoney(s.costUsd), before ? `前期 ${formatMoney(before.costUsd)}` : '依 API 單價估算', { delta: delta(s.costUsd, before?.costUsd), extra: spark('costUsd') }),
    kpi('Tokens', formatTokens(total), `輸出 ${formatTokens(s.output)}`, { delta: delta(total, before?.tokens), extra: spark('tokens') }),
    kpi('請求', formatCount(s.requests), `一次 ${formatTokens(s.requests ? total / s.requests : 0)} tokens`, { delta: delta(s.requests, before?.requests), extra: spark('requests') }),
    kpi('快取命中', formatPercent(hit), `省下 ${formatMoney(Math.max(0, s.cacheSavedUsd))}`, { extra: meter(hit) }),
    kpi('每次請求', formatMoney(costed > 0 ? s.costUsd / costed : 0), s.uncostedRequests ? `${formatCount(s.uncostedRequests)} 次沒有單價` : '平均'),
    kpi('每天平均', formatMoney(inRange.length ? s.costUsd / inRange.length : 0), top ? `最高 ${shortDay(dayString(new Date(top[0])))} ${formatMoney(top[2])}` : `用了 ${inRange.length} 天`)
  )
}

// ===== 模型 =====

/** 花費與 token 各占幾成加起來最多的六顆有顏色：換看哪種量都不會重新上色 */
function assignColors() {
  const cost = latest.summary.costUsd || 1
  const tokens = tokensOf(latest.summary) || 1
  const weight = (item) => item.costUsd / cost + item.tokens / tokens
  const top = [...latest.models].sort((a, b) => weight(b) - weight(a)).slice(0, COLOR_SLOTS).map((item) => item.key)
  const taken = new Map()
  // 兩顆模型在不同範圍先後拿過同一色時，讓用得多的那顆留著
  for (const key of top) {
    const slot = firstColors.get(key)
    if (slot !== undefined && !taken.has(slot)) taken.set(slot, key)
  }
  const kept = new Map([...taken].map(([slot, key]) => [key, slot]))
  const free = Array.from({ length: COLOR_SLOTS }, (_, i) => i).filter((slot) => !taken.has(slot))
  colors = new Map(top.map((key) => [key, kept.has(key) ? kept.get(key) : free.shift()]))
  firstColors = new Map([...colors, ...firstColors])
}

const slotOfKey = (key) => colors.get(key) ?? COLOR_SLOTS

/** 一列的底色長短＝占比 @param {HTMLElement} row @param {number} ratio */
function fillRow(row, ratio) {
  row.style.setProperty('--fill', `${Math.max(0, Math.min(1, ratio)) * 100}%`)
}

/** 各種 token 與各自的錢（滑鼠停著看） */
function partsText(item) {
  return TOKEN_KINDS.filter((kind) => item[kind.key] > 0)
    .map((kind) => `${kind.label} ${formatTokens(item[kind.key])}${item.costParts?.[kind.key] ? `（${formatMoney(item.costParts[kind.key])}）` : ''}`)
    .join('\n')
}

/** 正在看的量放前面，另一個放後面 */
function rowNumbers(item) {
  const first = metric === 'costUsd' ? costText(item) : METRICS[metric].format(item[metric])
  const second = metric === 'costUsd' ? formatTokens(item.tokens) : costText(item)
  return [el('span', 'cu-num', first), el('span', 'cu-num is-dim', second)]
}

function renderModels() {
  const { at } = METRICS[metric]
  const total = latest.models.reduce((sum, item) => sum + item[metric], 0)
  const rows = latest.models.map((item, index) => ({ item, index })).sort((a, b) => b.item[metric] - a.item[metric] || b.item.tokens - a.item.tokens)
  byId('cuModelCount').textContent = rows.length ? `${rows.length} 個` : ''
  byId('cuModels').replaceChildren(...rows.map(({ item, index }) => {
    const row = el('div', 'cu-row')
    const ratio = total ? item[metric] / total : 0
    fillRow(row, ratio)
    row.dataset.slot = String(slotOfKey(item.key))
    row.title = `${item.key}\n${formatCount(item.requests)} 次\n${partsText(item)}`
    row.append(el('span', `cu-dot is-m${slotOfKey(item.key)}`), el('span', 'cu-row-name', item.key),
      sparkline(latest.series.map((slot) => slot.mix.find((cell) => cell[0] === index)?.[at + 1] || 0)),
      ...rowNumbers(item), el('span', 'cu-num is-share', formatPercent(ratio)))
    return row
  }))
  if (!rows.length) byId('cuModels').append(el('p', 'cu-empty', '這段時間沒有用量'))
}

function renderProviders() {
  const rows = latest.providers.filter((item) => item.requests > 0).sort((a, b) => b[metric] - a[metric])
  const total = rows.reduce((sum, item) => sum + item[metric], 0)
  byId('cuProviders').replaceChildren(...rows.map((item) => {
    const row = el('div', 'cu-row is-provider')
    const ratio = total ? item[metric] / total : 0
    fillRow(row, ratio)
    // 例如 Antigravity 只統計得到一部分，不講的話數字看起來像完整的
    row.title = [`${item.label}：${formatCount(item.requests)} 次`, partsText(item), item.note].filter(Boolean).join('\n')
    const mark = el('span', 'cu-row-icon')
    const icon = toolIcon(PROVIDER_ICONS[item.key] || item.key)
    if (icon) mark.append(icon)
    row.append(mark, el('span', 'cu-row-name', item.note ? `${item.label} *` : item.label),
      ...rowNumbers(item), el('span', 'cu-num is-share', formatPercent(ratio)))
    return row
  }))
  if (!rows.length) byId('cuProviders').append(el('p', 'cu-empty', '這段時間沒有用量'))
}

// ===== 每日活動 =====

/** 最長連續用了幾天 */
function longestStreak(days) {
  let best = 0
  let run = 0
  days.forEach((day, i) => {
    // 差一天＝連著的；用四捨五入避開日光節約那天只有 23 小時
    run = i && Math.round((day[0] - days[i - 1][0]) / DAY_MS) === 1 ? run + 1 : 1
    best = Math.max(best, run)
  })
  return best
}

function renderRecord() {
  const { days } = latest
  const { at, format } = METRICS[metric]
  const top = days.reduce((best, day) => (day[at + 1] > (best?.[at + 1] || 0) ? day : best), null)
  const facts = [
    ['一年累計', format(days.reduce((sum, day) => sum + day[at + 1], 0))],
    ['最高一天', top ? format(top[at + 1]) : '—', top ? formatDay(top[0]) : ''],
    ['用了', `${days.length} 天`],
    ['最長連續', `${longestStreak(days)} 天`]
  ]
  byId('cuRecord').replaceChildren(...facts.map(([label, value, hint]) => {
    const item = el('div', 'cu-fact')
    item.append(el('span', 'cu-kpi-label', label), el('strong', '', value))
    if (hint) item.append(el('span', 'cu-kpi-sub', hint))
    return item
  }))
}

// ===== 整頁 =====

/** 看某一天（每日活動、趨勢長條點下去）；`count` 天一格的往後算 */
function pickDays(ts, count = 1) {
  const from = dayString(new Date(ts))
  const today = dayString(new Date())
  const to = addDays(from, count - 1)
  setCustom(from, to > today ? today : to)
}

function setCustom(from, to) {
  customFrom = from
  customTo = to
  range = 'custom'
  void refresh()
}

function renderControls() {
  for (const btn of document.querySelectorAll('#cuRangeGroup [data-cu-range]')) {
    const on = btn.dataset.cuRange === range
    btn.classList.toggle('is-active', on)
    btn.setAttribute('aria-pressed', String(on))
    if (btn.dataset.cuRange === 'custom') btn.textContent = on ? rangeText() : '自訂'
  }
  for (const btn of document.querySelectorAll('#cuMetricGroup [data-cu-metric]')) {
    const on = btn.dataset.cuMetric === metric
    btn.classList.toggle('is-active', on)
    btn.setAttribute('aria-pressed', String(on))
  }
  byId('cuShareBtn').setAttribute('aria-pressed', String(share))
}

function renderTrendCard() {
  renderTrend(byId('cuChart'), {
    series: latest.series, bucket: latest.bucket, metric, share,
    slotOf: (index) => slotOfKey(latest.models[index].key),
    nameOf: (index) => latest.models[index].key,
    onPick: (ts) => pickDays(ts, latest.bucket === 'week' ? 7 : 1)
  })
}

function renderFoot() {
  const missing = latest.uncostedModels || []
  const note = byId('cuUncosted')
  // 沒有單價的模型不能當成 0 塊，否則總花費會少一截而且看不出來
  note.classList.toggle('hidden', !missing.length)
  note.textContent = `${missing.length} 個模型沒有單價，沒算進花費`
  note.title = missing.join('\n')
  const priced = latest.pricesUpdatedAt ? `，單價 ${shortDay(dayString(new Date(latest.pricesUpdatedAt)))} 更新` : ''
  byId('cuFootnote').textContent = `花費依 API 公開單價估算${priced}；訂閱方案扣的是額度，不是這筆錢`
}

function renderSynced() {
  byId('cuSyncedAt').textContent = syncing ? '掃描中…'
    : latest?.syncedAt ? `${new Date(latest.syncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 掃描` : '尚未掃描'
  byId('cuSyncBtn').classList.toggle('is-spinning', syncing)
}

function render() {
  if (!latest) return
  assignColors()
  renderControls()
  renderKpis()
  renderTrendCard()
  renderModels()
  byId('cuPeakHour').textContent = renderHours(byId('cuHours'), latest.hours, metric)
  const costs = Object.fromEntries(TOKEN_KINDS.map(({ key }) => [key, latest.models.reduce((sum, item) => sum + (item.costParts?.[key] || 0), 0)]))
  renderKinds(byId('cuMix'), { ...latest.summary, cacheWrite: latest.summary.cacheWrite + latest.summary.cacheWrite1h }, costs)
  renderProviders()
  renderDays(byId('cuDays'), latest.days, metric, { from: range === 'all' ? Infinity : latest.from, to: latest.to, onPick: (ts) => pickDays(ts) })
  renderRecord()
  renderFoot()
  renderSynced()
  renderButton()
}

const query = () => (range === 'custom' ? { range, from: customFrom, to: customTo, fine: true } : { range, fine: true })

/** 除了時間戳，內容有沒有變 */
const fingerprint = (data) => data && JSON.stringify([data.range, data.bucket, data.summary, data.days.at(-1), data.pricesUpdatedAt, data.series[0]?.ts, data.series.length])

/** @param {{ quiet?: boolean }} [options] quiet：掃描完的更新，數字沒變就不重畫 */
async function refresh({ quiet = false } = {}) {
  const seq = ++refreshSeq
  try {
    const data = await call(electronAPI.codeusage.stats(query()), '讀取用量統計失敗')
    // 連點兩個範圍時，慢回來的舊範圍不能蓋掉新的
    if (seq !== refreshSeq) return
    const same = quiet && fingerprint(data) === fingerprint(latest)
    latest = data
    if (same) renderSynced()
    else render()
  } catch {
    // call() 已經顯示訊息
  }
}

/** 增量掃描，在 main 的另一條執行緒跑，畫面照常能用。規則改版時 main 會自己整份重讀 */
async function runSync() {
  if (syncing) return
  syncing = true
  renderSynced()
  try {
    await call(electronAPI.codeusage.sync(), '掃描本機記錄失敗')
    syncing = false
    await refresh({ quiet: true })
  } catch {
    // call() 已經顯示訊息
  } finally {
    syncing = false
    renderSynced()
  }
}

function openCalendar(anchor) {
  const at = METRICS.costUsd.at + 1
  const days = latest?.days || []
  const max = Math.max(...days.map((day) => day[at]), 0)
  const used = new Map(days.map((day) => [dayString(new Date(day[0])), max ? Math.sqrt(day[at] / max) : 0.3]))
  toggleRangeCalendar({
    anchor, used, onPick: setCustom,
    from: range === 'custom' ? customFrom : '', to: range === 'custom' ? customTo : ''
  })
}

function bindOnce() {
  if (bound) return
  bound = true
  byId('cuRangeGroup').addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('[data-cu-range]') : null
    if (!btn) return
    if (btn.dataset.cuRange === 'custom') {
      openCalendar(btn)
      return
    }
    range = btn.dataset.cuRange
    void refresh()
  })
  byId('cuMetricGroup').addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('[data-cu-metric]') : null
    if (!btn) return
    metric = btn.dataset.cuMetric
    render()
  })
  byId('cuShareBtn').addEventListener('click', () => {
    share = !share
    if (!latest) return
    renderControls()
    renderTrendCard()
  })
  const focusModel = (event) => {
    const row = event.target instanceof Element ? event.target.closest('.cu-row') : null
    highlightSlot(byId('cuChart'), row ? Number(row.dataset.slot) : null)
  }
  byId('cuModels').addEventListener('pointerover', focusModel)
  byId('cuModels').addEventListener('pointerleave', () => highlightSlot(byId('cuChart'), null))
  byId('cuSyncBtn').addEventListener('click', () => void runSync())
}

/** 額度條第一次出現時叫：只拿上次掃描存下的數字畫按鈕，不掃描 */
export async function refreshUsageButton() {
  const seq = ++refreshSeq
  try {
    const data = await call(electronAPI.codeusage.stats(query()), '讀取用量統計失敗')
    if (seq !== refreshSeq) return
    latest = data
    renderButton()
  } catch {
    // call() 已經顯示訊息
  }
}

/** 抽屜每次打開都叫：先畫手上有的，背景掃一次 */
export function refreshCodeUsagePage() {
  bindOnce()
  void refresh()
  void runSync()
}
