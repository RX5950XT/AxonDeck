/**
 * 額度條右邊的「資源」：這個 App 各部分吃掉的 CPU／記憶體（renderer）。
 *
 * 資料在 main 算好（`src/main/app-resources.js`）：條看得到時每 5 秒問一次，
 * 按鈕上顯示總計，抽屜打開時列出每一部分。DOM 全程 `textContent`，零 innerHTML。
 */

import { electronAPI } from './app.js'
import { formatBytes } from './disk-treemap.js'

const POLL_MS = 5000
/** 直接列出的列數，其餘收進「其他」 */
const TOP_ROWS = 6

let open = false
let restOpen = false
let timer = 0
/** @type {any} */
let last = null

const byId = (id) => document.getElementById(id)

/** @param {number} value 佔整台機器的 % */
function formatCpu(value) {
  const n = Math.max(0, Number(value) || 0)
  return `${n < 10 ? n.toFixed(1) : Math.round(n)}%`
}

function paintButton() {
  const value = byId('quotaResValue')
  if (!value) return
  value.textContent = last ? `${formatCpu(last.total.cpu)} · ${formatBytes(last.total.memory)}` : ''
}

/** 一列一部分：底色的長短就是記憶體占比；CPU 有在動才寫。 */
function row(group, maxMemory) {
  const item = document.createElement('div')
  item.className = 'res-row'
  item.title = `${group.label}：${group.count} 個程序`
  item.style.setProperty('--fill', `${maxMemory > 0 ? Math.max(1, group.memory / maxMemory * 100) : 0}%`)
  const name = document.createElement('span')
  name.className = 'res-name'
  name.textContent = group.label
  const cpu = document.createElement('span')
  cpu.className = 'res-cpu'
  cpu.textContent = group.cpu >= 0.1 ? formatCpu(group.cpu) : ''
  const mem = document.createElement('span')
  mem.className = 'res-mem'
  mem.textContent = formatBytes(group.memory)
  item.append(name, cpu, mem)
  return item
}

/** 前幾名直接列，零碎的收起來 */
function restRows(groups, maxMemory) {
  const box = document.createElement('details')
  box.className = 'mon-more'
  box.open = restOpen
  box.addEventListener('toggle', () => { restOpen = box.open })
  const summary = document.createElement('summary')
  summary.textContent = '其他'
  const count = document.createElement('span')
  count.className = 'mon-count'
  count.textContent = formatBytes(groups.reduce((sum, g) => sum + g.memory, 0))
  summary.append(count)
  box.append(summary, ...groups.map((g) => row(g, maxMemory)))
  return box
}

/** @param {string} label @param {string} value */
function stat(label, value) {
  const item = document.createElement('span')
  item.textContent = label
  const strong = document.createElement('strong')
  strong.textContent = value
  item.append(strong)
  return item
}

function paintList() {
  const list = byId('resList')
  if (!list || !last) return
  const maxMemory = Math.max(0, ...last.groups.map((g) => g.memory))
  const rest = last.groups.slice(TOP_ROWS)
  list.replaceChildren(...last.groups.slice(0, TOP_ROWS).map((g) => row(g, maxMemory)), ...(rest.length ? [restRows(rest, maxMemory)] : []))
  const total = byId('resTotal')
  if (!total) return
  total.replaceChildren(stat('CPU', formatCpu(last.total.cpu)), stat('記憶體', formatBytes(last.total.memory)))
  total.title = `${last.total.count} 個程序。CPU 是占整台電腦的比例；記憶體不重複算共用的部分。`
}

async function refresh() {
  try {
    const res = await electronAPI.sysmon.appResources()
    if (!res?.ok) throw new Error(res?.error?.message || '讀不到資源佔用')
    last = res.data
  } catch (error) {
    const note = byId('resNote')
    if (note && open) {
      note.hidden = false
      note.textContent = error.message || '讀不到資源佔用'
    }
    return
  }
  const note = byId('resNote')
  if (note) note.hidden = true
  paintButton()
  if (open) paintList()
}

/** @param {() => boolean} isVisible 額度條看得到才問 */
export function initResourcesBar(isVisible) {
  if (timer) return
  void refresh()
  timer = window.setInterval(() => { if (isVisible()) void refresh() }, POLL_MS)
}

/** @param {boolean} next 抽屜切到／離開「資源」 */
export function setResourcesOpen(next) {
  open = next
  if (!open) return
  paintList()
  void refresh()
}
