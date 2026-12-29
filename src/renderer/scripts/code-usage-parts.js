/**
 * 用量統計的數字與清單：電腦的抽屜（code-usage-page.js）與手機的用量頁（mobile/web）共用。
 * 這裡只管「把資料畫進哪個節點」；選了什麼範圍、什麼時候重抓由各自的頁面決定。
 */

import { COLOR_SLOTS, TOKEN_KINDS, sparkline } from './code-usage-charts.js'
import { METRICS, costText, el, formatCount, formatDay, formatMoney, formatPercent, formatTokens } from './code-usage-format.js'
import { dayString, shortDay } from './range-calendar.js'
import { toolIcon } from './ws-tool-icons.js'

const DAY_MS = 86400_000
/** 統計裡的家名 → 圖示名 */
const PROVIDER_ICONS = { antigravity: 'agy' }

export const tokensOf = (item) => (item.input || 0) + (item.output || 0) + (item.cacheRead || 0) + (item.cacheWrite || 0) + (item.cacheWrite1h || 0)

// ===== 數字一列 =====

/** 跟上一段同樣長的時間比 */
function delta(now, before) {
  if (!before) return null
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

/** @param {HTMLElement} host @param {any} data `codeusage:stats` 的回應 */
export function renderKpis(host, data) {
  const { summary: s, series, before } = data
  const total = tokensOf(s)
  const prompt = total - (s.output || 0)
  const hit = prompt ? s.cacheRead / prompt : 0
  const costed = s.requests - (s.uncostedRequests || 0)
  const inRange = data.days.filter((day) => day[0] + DAY_MS > data.from && day[0] < data.to)
  const top = inRange.reduce((best, day) => (day[2] > (best?.[2] || 0) ? day : best), null)
  const spark = (key) => sparkline(series.map((item) => item[key] || 0))
  host.replaceChildren(
    kpi('花費', formatMoney(s.costUsd), before ? `前期 ${formatMoney(before.costUsd)}` : '依 API 單價估算', { delta: delta(s.costUsd, before?.costUsd), extra: spark('costUsd') }),
    kpi('Tokens', formatTokens(total), `輸出 ${formatTokens(s.output)}`, { delta: delta(total, before?.tokens), extra: spark('tokens') }),
    kpi('請求', formatCount(s.requests), `一次 ${formatTokens(s.requests ? total / s.requests : 0)} tokens`, { delta: delta(s.requests, before?.requests), extra: spark('requests') }),
    kpi('快取命中', formatPercent(hit), `省下 ${formatMoney(Math.max(0, s.cacheSavedUsd))}`, { extra: meter(hit) }),
    kpi('每次請求', formatMoney(costed > 0 ? s.costUsd / costed : 0), s.uncostedRequests ? `${formatCount(s.uncostedRequests)} 次沒有單價` : '平均'),
    kpi('每天平均', formatMoney(inRange.length ? s.costUsd / inRange.length : 0), top ? `最高 ${shortDay(dayString(new Date(top[0])))} ${formatMoney(top[2])}` : `用了 ${inRange.length} 天`)
  )
}

// ===== 模型的顏色 =====

/**
 * 哪一顆模型用第幾個顏色。每頁各拿一份：它記得每顆模型第一次拿到的顏色，
 * 換到別的範圍再換回來還是同一色，不然剛記住的又對不起來。
 */
export function createPalette() {
  /** @type {Map<string, number>} */
  let colors = new Map()
  /** @type {Map<string, number>} */
  let firstColors = new Map()
  return {
    /** 花費與 token 各占幾成加起來最多的六顆有顏色：換看哪種量都不會重新上色 @param {any} data */
    assign(data) {
      const cost = data.summary.costUsd || 1
      const tokens = tokensOf(data.summary) || 1
      const weight = (item) => item.costUsd / cost + item.tokens / tokens
      const top = [...data.models].sort((a, b) => weight(b) - weight(a)).slice(0, COLOR_SLOTS).map((item) => item.key)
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
    },
    /** @param {string} key 沒有自己顏色的都是「其他」 */
    slotOf: (key) => colors.get(key) ?? COLOR_SLOTS
  }
}

// ===== 模型、工具 =====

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
function rowNumbers(item, metric) {
  const first = metric === 'costUsd' ? costText(item) : METRICS[metric].format(item[metric])
  const second = metric === 'costUsd' ? formatTokens(item.tokens) : costText(item)
  return [el('span', 'cu-num', first), el('span', 'cu-num is-dim', second)]
}

/**
 * @param {HTMLElement} host @param {any} data @param {keyof typeof METRICS} metric @param {(key: string) => number} slotOf
 * @returns {number} 有幾個模型
 */
export function renderModels(host, data, metric, slotOf) {
  const { at } = METRICS[metric]
  const total = data.models.reduce((sum, item) => sum + item[metric], 0)
  const rows = data.models.map((item, index) => ({ item, index })).sort((a, b) => b.item[metric] - a.item[metric] || b.item.tokens - a.item.tokens)
  host.replaceChildren(...rows.map(({ item, index }) => {
    const row = el('div', 'cu-row')
    const ratio = total ? item[metric] / total : 0
    fillRow(row, ratio)
    row.dataset.slot = String(slotOf(item.key))
    row.title = `${item.key}\n${formatCount(item.requests)} 次\n${partsText(item)}`
    row.append(el('span', `cu-dot is-m${slotOf(item.key)}`), el('span', 'cu-row-name', item.key),
      sparkline(data.series.map((slot) => slot.mix.find((cell) => cell[0] === index)?.[at + 1] || 0)),
      ...rowNumbers(item, metric), el('span', 'cu-num is-share', formatPercent(ratio)))
    return row
  }))
  if (!rows.length) host.append(el('p', 'cu-empty', '這段時間沒有用量'))
  return rows.length
}

/** @param {HTMLElement} host @param {any} data @param {keyof typeof METRICS} metric */
export function renderProviders(host, data, metric) {
  const rows = data.providers.filter((item) => item.requests > 0).sort((a, b) => b[metric] - a[metric])
  const total = rows.reduce((sum, item) => sum + item[metric], 0)
  host.replaceChildren(...rows.map((item) => {
    const row = el('div', 'cu-row is-provider')
    const ratio = total ? item[metric] / total : 0
    fillRow(row, ratio)
    // 例如 Antigravity 只統計得到一部分，不講的話數字看起來像完整的
    row.title = [`${item.label}：${formatCount(item.requests)} 次`, partsText(item), item.note].filter(Boolean).join('\n')
    const mark = el('span', 'cu-row-icon')
    const icon = toolIcon(PROVIDER_ICONS[item.key] || item.key)
    if (icon) mark.append(icon)
    row.append(mark, el('span', 'cu-row-name', item.note ? `${item.label} *` : item.label),
      ...rowNumbers(item, metric), el('span', 'cu-num is-share', formatPercent(ratio)))
    return row
  }))
  if (!rows.length) host.append(el('p', 'cu-empty', '這段時間沒有用量'))
}

/** 四種 token 各自的錢加總 @param {any} data @returns {[Record<string, number>, Record<string, number>]} 量、錢（給 `renderKinds`） */
export function kindTotals(data) {
  const costs = Object.fromEntries(TOKEN_KINDS.map(({ key }) => [key, data.models.reduce((sum, item) => sum + (item.costParts?.[key] || 0), 0)]))
  return [{ ...data.summary, cacheWrite: data.summary.cacheWrite + data.summary.cacheWrite1h }, costs]
}

// ===== 每日活動旁邊的四個數字 =====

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

/** @param {HTMLElement} host @param {number[][]} days @param {keyof typeof METRICS} metric */
export function renderRecord(host, days, metric) {
  const { at, format } = METRICS[metric]
  const top = days.reduce((best, day) => (day[at + 1] > (best?.[at + 1] || 0) ? day : best), null)
  const facts = [
    ['一年累計', format(days.reduce((sum, day) => sum + day[at + 1], 0))],
    ['最高一天', top ? format(top[at + 1]) : '—', top ? formatDay(top[0]) : ''],
    ['用了', `${days.length} 天`],
    ['最長連續', `${longestStreak(days)} 天`]
  ]
  host.replaceChildren(...facts.map(([label, value, hint]) => {
    const item = el('div', 'cu-fact')
    item.append(el('span', 'cu-kpi-label', label), el('strong', '', value))
    if (hint) item.append(el('span', 'cu-kpi-sub', hint))
    return item
  }))
}

// ===== 最下面的說明 =====

/** @param {any} data @returns {{ missing: string[], note: string }} 沒有單價的模型、花費怎麼來的 */
export function footOf(data) {
  const priced = data.pricesUpdatedAt ? `，單價 ${shortDay(dayString(new Date(data.pricesUpdatedAt)))} 更新` : ''
  return { missing: data.uncostedModels || [], note: `花費依 API 公開單價估算${priced}；訂閱方案扣的是額度，不是這筆錢` }
}
