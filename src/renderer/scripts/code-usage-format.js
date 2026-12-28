/** 用量統計共用的小工具：數字怎麼寫、時間怎麼寫、建節點（code-usage-page.js、code-usage-charts.js）。 */

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

/** 可以看的三種量：每一格資料都照 `[tokens, 花費, 請求]` 這個順序存 */
export const METRICS = {
  costUsd: { label: '花費', at: 1, format: formatMoney },
  tokens: { label: 'Tokens', at: 0, format: formatTokens },
  requests: { label: '請求', at: 2, format: formatCount }
}

/** @param {string} tag @param {string} className @param {string} [text] @returns {HTMLElement} */
export function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** @param {number} value */
export function formatTokens(value) {
  const n = Number(value) || 0
  if (n >= 999.5e6) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}K`
  return String(Math.round(n))
}

/** @param {number} value */
export function formatMoney(value) {
  const n = Number(value) || 0
  if (n === 0) return '$0'
  if (n >= 1000) return `$${Math.round(n).toLocaleString()}`
  return n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`
}

/** @param {number} value */
export function formatCount(value) {
  return Math.round(Number(value) || 0).toLocaleString()
}

/** @param {number} ratio 0～1 */
export function formatPercent(ratio) {
  const pct = (Number(ratio) || 0) * 100
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`
}

const hourText = (hour) => `${String(hour).padStart(2, '0')}:00`

/** @param {number} ts */
export function formatDay(ts) {
  const date = new Date(ts)
  return `${date.getMonth() + 1}/${date.getDate()}（${WEEKDAYS[date.getDay()]}）`
}

/** 一格代表的時間 @param {number} ts @param {'hour'|'h6'|'day'|'week'} bucket */
export function formatBucket(ts, bucket) {
  const hour = new Date(ts).getHours()
  if (bucket === 'hour') return `${formatDay(ts)} ${hourText(hour)}`
  if (bucket === 'h6') return `${formatDay(ts)} ${hour}–${hour + 6} 時`
  return bucket === 'week' ? `${formatDay(ts)} 起一週` : formatDay(ts)
}

/** 沒有單價的不能當成 $0 @param {{ costUsd: number, uncosted?: boolean }} item */
export function costText(item) {
  return item.uncosted && !item.costUsd ? '未計費' : formatMoney(item.costUsd)
}
