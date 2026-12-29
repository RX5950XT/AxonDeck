/**
 * 用量統計（renderer）：額度條上方抽屜的一塊，按條上那串花費打開（quota-bar.js）。
 *
 * 跟條上的「訂閱額度」看的是兩件事：那邊是**還剩多少**（官方 API），
 * 這邊是**實際用掉多少 token、跑幾次、大概多少錢**（本機 session 記錄）。
 *
 * 版面：最上面選時間與要看哪種量，底下每張圖一起換；數字一列、趨勢＋模型、時段＋組成＋工具、每日活動。
 * 圖在 code-usage-charts.js，數字與清單在 code-usage-parts.js。打開時先畫上次掃描的數字，同時在背景掃一次，有變才重畫。
 * DOM 全程 `createElement` ＋ `textContent`，零 innerHTML。
 */

import '../styles/codeusage.css'
import { highlightSlot, renderDays, renderHours, renderKinds, renderTrend } from './code-usage-charts.js'
import { METRICS, el, formatMoney, formatTokens } from './code-usage-format.js'
import { createPalette, footOf, kindTotals, renderKpis, renderModels, renderProviders, renderRecord, tokensOf } from './code-usage-parts.js'
import { addDays, dayString, rangeLabel, toggleRangeCalendar } from './range-calendar.js'

const electronAPI = window.electronAPI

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
const palette = createPalette()

const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id))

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
    slotOf: (index) => palette.slotOf(latest.models[index].key),
    nameOf: (index) => latest.models[index].key,
    onPick: (ts) => pickDays(ts, latest.bucket === 'week' ? 7 : 1)
  })
}

function renderFoot() {
  const { missing, note: text } = footOf(latest)
  const note = byId('cuUncosted')
  // 沒有單價的模型不能當成 0 塊，否則總花費會少一截而且看不出來
  note.classList.toggle('hidden', !missing.length)
  note.textContent = `${missing.length} 個模型沒有單價，沒算進花費`
  note.title = missing.join('\n')
  byId('cuFootnote').textContent = text
}

function renderSynced() {
  byId('cuSyncedAt').textContent = syncing ? '掃描中…'
    : latest?.syncedAt ? `${new Date(latest.syncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 掃描` : '尚未掃描'
  byId('cuSyncBtn').classList.toggle('is-spinning', syncing)
}

function render() {
  if (!latest) return
  palette.assign(latest)
  renderControls()
  renderKpis(byId('cuKpis'), latest)
  renderTrendCard()
  const count = renderModels(byId('cuModels'), latest, metric, palette.slotOf)
  byId('cuModelCount').textContent = count ? `${count} 個` : ''
  byId('cuPeakHour').textContent = renderHours(byId('cuHours'), latest.hours, metric)
  renderKinds(byId('cuMix'), ...kindTotals(latest))
  renderProviders(byId('cuProviders'), latest, metric)
  renderDays(byId('cuDays'), latest.days, metric, { from: range === 'all' ? Infinity : latest.from, to: latest.to, onPick: (ts) => pickDays(ts) })
  renderRecord(byId('cuRecord'), latest.days, metric)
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
