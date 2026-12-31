/**
 * 系統監控 ▸ 使用時長。選一段日期，底下全部一起換；圖在 screentime-charts.js。
 * 使用者字串一律 textContent，零 innerHTML。
 */

import '../styles/codeusage.css'
import '../styles/screentime.css'
import { electronAPI, openInFilesPage, showToast } from './app.js'
import { highlightSlot } from './code-usage-charts.js'
import { el, formatPercent } from './code-usage-format.js'
import { addDays, dayString, rangeLabel, toggleRangeCalendar } from './range-calendar.js'
import { categorySlots, dayText, formatTime, renderDonut, renderLanes, renderLegend, renderStack, renderWeek, renderYear } from './screentime-charts.js'

const $ = (id) => document.getElementById(id)
const today = () => dayString(new Date())

const state = {
  kind: 'app',
  /** 'day'|'week'|'month'|'year'；在日曆挑了別的範圍就是空的 */
  unit: 'day',
  from: today(),
  to: today(),
  /** 只看某一小時（看一天時才有），格式跟資料的 key 一樣：`YYYY-MM-DD HH` */
  hour: ''
}
let bound = false
let generation = 0
/** @type {any} */
let latest = null
/** 應用編號 → 圖示；空字串＝問過了，沒有 @type {Map<number, string>} */
const icons = new Map()

// ===== 日期範圍 =====

const parse = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d) }

/** 包含這一天的整週／整月／整年，結尾不超過今天 @param {string} unit @param {string} day @returns {[string, string]} */
function unitRange(unit, day) {
  const date = parse(day)
  let from = day
  let to = day
  if (unit === 'week') {
    from = addDays(day, -((date.getDay() + 6) % 7))
    to = addDays(from, 6)
  } else if (unit === 'month') {
    from = dayString(new Date(date.getFullYear(), date.getMonth(), 1))
    to = dayString(new Date(date.getFullYear(), date.getMonth() + 1, 0))
  } else if (unit === 'year') {
    from = `${date.getFullYear()}-01-01`
    to = `${date.getFullYear()}-12-31`
  }
  return [from, to > today() ? today() : to]
}

/** 在日曆挑到剛好一整天／週／月／年時，照那個單位翻頁 */
function unitOf(from, to) {
  return ['day', 'week', 'month', 'year'].find((unit) => {
    const [start, end] = unitRange(unit, from)
    return start === from && end === to
  }) || ''
}

/** @param {string} from @param {string} to @param {string} [unit] */
function setRange(from, to, unit = unitOf(from, to)) {
  Object.assign(state, { from, to, unit, hour: '' })
  void refresh()
}

/** @param {1 | -1} step */
function shift(step) {
  if (state.unit) {
    const edge = step < 0 ? addDays(state.from, -1) : addDays(state.to, 1)
    if (edge <= today()) setRange(...unitRange(state.unit, edge), state.unit)
    return
  }
  const days = Math.round((parse(state.to).getTime() - parse(state.from).getTime()) / 86400_000) + 1
  const to = addDays(state.to, step * days)
  setRange(addDays(state.from, step * days), to > today() ? today() : to, '')
}

/** 按鈕上寫的範圍：今天、昨天直接講，整月整年不列頭尾 */
function rangeText() {
  if (state.unit === 'day') {
    if (state.from === today()) return '今天'
    return state.from === addDays(today(), -1) ? '昨天' : dayText(state.from)
  }
  if (state.unit === 'month') return `${state.from.slice(0, 4)} 年 ${Number(state.from.slice(5, 7))} 月`
  return state.unit === 'year' ? `${state.from.slice(0, 4)} 年` : rangeLabel(state.from, state.to)
}

function openCalendar() {
  const max = Math.max(1, ...(latest?.year || []).map((day) => day[1]))
  toggleRangeCalendar({
    anchor: $('stimeDate'), from: state.from, to: state.to,
    used: new Map((latest?.year || []).map(([day, sec]) => [day, Math.sqrt(sec / max)])),
    onPick: (from, to) => setRange(from, to)
  })
}

// ===== 畫面 =====

function syncBar() {
  for (const [id, key] of [['stimeKind', 'kind'], ['stimeUnit', 'unit']]) {
    for (const btn of $(id).querySelectorAll('.sysmon-tab')) {
      const on = btn.dataset[key] === state[key]
      btn.classList.toggle('active', on)
      btn.setAttribute('aria-pressed', String(on))
    }
  }
  $('stimeDateText').textContent = rangeText()
  $('stimeNext').disabled = state.to >= today()
}

async function refresh() {
  const mine = ++generation
  syncBar()
  void renderStatus()
  const res = await electronAPI.screentime.insight({ kind: state.kind, from: state.from, to: state.to })
  if (mine !== generation) return
  if (!res?.ok) {
    showToast(res?.error?.message || '讀取使用時長失敗', 'error')
    return
  }
  latest = res.data
  render()
}

async function renderStatus() {
  const res = await electronAPI.screentime.status()
  const status = res?.ok ? res.data : null
  const note = $('stimeNote')
  const problem = !status ? '讀取狀態失敗'
    : status.supported === false ? status.note || '此平台尚未支援應用時長自動記錄。'
      : status.webError === 'in-use' ? '網站時長沒在記：8908 埠被別的程式佔用' : ''
  note.textContent = problem || (status.sleeping ? '閒置中，暫停計時' : status.activeLabel ? `正在記 ${status.activeLabel}` : '')
  note.classList.toggle('is-problem', Boolean(problem))
}

function render() {
  const data = latest
  const empty = !data?.total
  $('stimeBody').hidden = empty
  $('stimeEmpty').hidden = !empty
  $('stimeYearCard').hidden = !data?.year.length
  if (data?.year.length) renderYear($('stimeYear'), data, (ts) => { const day = dayString(new Date(ts)); setRange(day, day, 'day') })
  if (empty) return
  const slotOf = categorySlots(state.kind, data.categories)
  renderDonut($('stimeDonut'), data, slotOf)
  renderFacts(data)
  renderLegend($('stimeCats'), data, slotOf)
  $('stimeChartTitle').textContent = { hour: '每小時', day: '每天', week: '每週', month: '每月' }[data.bucket]
  renderStack($('stimeChart'), data, slotOf, { picked: state.hour, onPick })
  const oneDay = data.days === 1
  $('stimeWhenTitle').textContent = oneDay ? '時間軸' : '時段'
  $('stimeWhenHint').textContent = (oneDay ? renderLanes : renderWeek)($('stimeWhen'), data, slotOf)
  void renderList(slotOf)
}

function renderFacts(data) {
  const change = data.before ? data.total / data.before - 1 : null
  const busiest = data.series.map((item) => [item.key, item.mix.reduce((sum, cell) => sum + cell[1], 0)]).sort((a, b) => b[1] - a[1])[0]
  const facts = [
    ['比前一段', change === null ? '—' : `${change >= 0 ? '▲' : '▼'} ${change > 9.99 ? '>999%' : formatPercent(Math.abs(change))}`],
    data.days === 1 ? ['最忙', `${Number(busiest[0].slice(11))} 時`] : ['每天平均', formatTime(data.total / Math.max(1, data.activeDays))],
    [state.kind === 'web' ? '網站' : '應用', `${data.count.toLocaleString()} 個`]
  ]
  $('stimeFacts').replaceChildren(...facts.map(([label, value]) => {
    const item = el('div', 'stime-fact')
    item.append(el('span', '', label), el('strong', '', value))
    return item
  }))
}

/** 點一根長條：看一天時只看那一小時，看長一點的就走進那一天／週／月 @param {string} key */
function onPick(key) {
  if (latest.bucket === 'hour') {
    state.hour = state.hour === key ? '' : key
    render()
    return
  }
  const unit = latest.bucket
  setRange(...unitRange(unit, key), unit)
}

async function rowsOf() {
  if (!state.hour) return latest.list
  const res = await electronAPI.screentime.drill({ kind: state.kind, stamp: `${state.hour}:00:00` })
  const cats = new Map(latest.list.map((row) => [row.id, row.cat]))
  return (res?.ok ? res.data : []).map((row) => ({ id: row.id, name: row.display, detail: row.domain || row.name, time: row.time, cat: cats.get(row.id) ?? 0 }))
}

/** @param {(id: number) => number} slotOf */
async function renderList(slotOf) {
  const mine = generation
  const hour = state.hour
  const rows = await rowsOf()
  if (mine !== generation || hour !== state.hour) return
  $('stimeListTitle').textContent = hour ? `${Number(hour.slice(11))}:00 – ${Number(hour.slice(11)) + 1}:00` : '最常使用'
  $('stimeListAll').hidden = !hour
  const top = rows[0]?.time || 1
  const total = rows.reduce((sum, row) => sum + row.time, 0) || 1
  $('stimeList').replaceChildren(...rows.map((row) => {
    const item = el('div', `stime-row is-m${slotOf(row.cat)}`)
    item.title = row.detail && row.detail !== row.name ? `${row.name}\n${row.detail}` : row.name
    item.style.setProperty('--fill', `${(row.time / top) * 100}%`)
    const mark = el('span', 'stime-icon', [...row.name][0]?.toUpperCase() || '?')
    mark.dataset.app = String(row.id)
    item.append(mark, el('span', 'cu-row-name', row.name), el('span', 'cu-num', formatTime(row.time)),
      el('span', 'cu-num is-share', formatPercent(row.time / (hour ? total : latest.total))), el('i', 'stime-meter'))
    return item
  }))
  if (state.kind === 'app') await paintIcons(rows.map((row) => row.id))
}

/** 圖示晚一點補上，不擋數字 @param {number[]} ids */
async function paintIcons(ids) {
  const missing = ids.filter((id) => !icons.has(id))
  if (missing.length) {
    const res = await electronAPI.screentime.icons(missing)
    if (res?.ok) for (const id of missing) icons.set(id, res.data[id] || '')
  }
  if (state.kind !== 'app') return
  for (const mark of $('stimeList').querySelectorAll('.stime-icon')) {
    const src = icons.get(Number(mark.dataset.app))
    if (!src) continue
    const img = document.createElement('img')
    img.src = src
    img.alt = ''
    mark.classList.add('has-image')
    mark.replaceChildren(img)
  }
}

// ===== 按鈕 =====

async function exportCsv() {
  const res = await electronAPI.screentime.exportCsv({ kind: state.kind, from: state.from, to: state.to })
  // 檔案被 Excel 開著、副檔名不對：要講，不然像按了沒反應
  if (!res?.ok) showToast(res?.error?.message || '匯出失敗', 'error')
  else if (res.data?.saved) showToast(`已匯出 ${res.data.fileName}（${res.data.rows} 列）`, 'success')
}

async function openFolder() {
  const res = await electronAPI.screentime.openFolder()
  if (res?.ok) openInFilesPage(res.data?.dir)
  else showToast(res?.error?.message || '打不開資料夾', 'error')
}

/** 滑過圖例或環形圖的一段，其他分類變淡 */
function bindHighlight() {
  const paint = (id) => { for (const host of [$('stimeChart'), $('stimeDonut')]) highlightSlot(host, id) }
  const over = (event) => {
    const cat = event.target instanceof Element ? event.target.closest('[data-cat]') : null
    paint(cat ? cat.dataset.cat : null)
  }
  const legend = $('stimeCats')
  legend.addEventListener('pointerover', over)
  legend.addEventListener('focusin', over)
  legend.addEventListener('pointerleave', () => paint(null))
  legend.addEventListener('focusout', () => paint(null))
}

function bind() {
  if (bound) return
  bound = true
  $('stimeKind').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-kind]')
    if (!btn || btn.dataset.kind === state.kind) return
    Object.assign(state, { kind: btn.dataset.kind, hour: '' })
    void refresh()
  })
  $('stimeUnit').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-unit]')
    if (btn) setRange(...unitRange(btn.dataset.unit, state.to), btn.dataset.unit)
  })
  $('stimePrev').addEventListener('click', () => shift(-1))
  $('stimeNext').addEventListener('click', () => shift(1))
  $('stimeDate').addEventListener('click', openCalendar)
  $('stimeListAll').addEventListener('click', () => { state.hour = ''; render() })
  $('stimeExport').addEventListener('click', () => void exportCsv())
  $('stimeFolder').addEventListener('click', () => void openFolder())
  bindHighlight()
}

/** App 常駐過夜：上次停在「到今天為止」的，進頁時跟著新的一天走 */
let shownOn = today()

export function showScreentimePanel() {
  bind()
  if (state.to === shownOn && shownOn !== today() && state.unit) [state.from, state.to] = unitRange(state.unit, today())
  shownOn = today()
  void refresh()
}

export function hideScreentimePanel() {
  generation += 1
}
