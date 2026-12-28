/**
 * 「Port」面板（renderer）：額度條右邊那顆按鈕打開的抽屜上半部。
 *
 * 開得起來的網頁一個一大塊，整塊點下去就用內建瀏覽器開；其他服務照程式歸在一起、預設收合。
 * 抽屜打開時查一次並定時更新，收起來就停。網頁標題是外部字串：DOM 全程 `textContent`，零 innerHTML。
 */

import { electronAPI, showToast } from './app.js'
import { openBrowserTab } from './ws-tabs.js'
import { setIcon } from './ws-tool-icons.js'

const POLL_MS = 5000
let open = false
let timer = 0
let lastKey = ''
let othersOpen = false

/** @param {string} tag @param {string} className @param {string} [text] */
function node(tag, className, text) {
  const item = document.createElement(tag)
  item.className = className
  if (text !== undefined) item.textContent = text
  return item
}

const processName = (item) => item.process.replace(/\.exe$/i, '') || (item.pid ? `PID ${item.pid}` : '')

/** @param {{ port: number, pid: number, process: string, title: string }} item */
function webTile(item) {
  const url = `http://localhost:${item.port}`
  const tile = node('div', 'port-tile')
  const main = /** @type {HTMLButtonElement} */ (node('button', 'port-open'))
  main.type = 'button'
  main.title = `開啟 ${url}`
  const text = node('span', 'port-text')
  const name = processName(item)
  const title = item.title || name || url
  text.append(node('span', 'port-title', title))
  if (name && name.toLowerCase() !== title.toLowerCase()) text.append(node('span', 'port-sub', name))
  const arrow = node('span', 'port-go')
  setIcon(arrow, 'open')
  main.append(node('span', 'port-num', String(item.port)), text, arrow)
  main.addEventListener('click', () => void openBrowserTab(url))
  const copy = /** @type {HTMLButtonElement} */ (node('button', 'btn-icon port-copy'))
  copy.type = 'button'
  copy.title = '複製網址'
  copy.setAttribute('aria-label', `複製 ${url}`)
  setIcon(copy, 'copy')
  copy.addEventListener('click', () => {
    navigator.clipboard.writeText(url).then(() => showToast('已複製網址'), () => showToast('複製失敗', 'error'))
  })
  tile.append(main, copy)
  return tile
}

/** 其他服務：同一支程式的埠排在同一列 */
function otherServices(rows) {
  /** @type {Map<string, number[]>} */
  const groups = new Map()
  for (const item of rows) {
    const name = processName(item) || '系統'
    groups.set(name, [...(groups.get(name) || []), item.port])
  }
  const box = /** @type {HTMLDetailsElement} */ (node('details', 'mon-more'))
  box.open = othersOpen
  box.addEventListener('toggle', () => { othersOpen = box.open })
  const summary = node('summary', '', '其他服務')
  summary.append(node('span', 'mon-count', String(rows.length)))
  const list = node('dl', 'port-others')
  for (const [name, ports] of groups) {
    const chips = node('dd', '')
    chips.append(...ports.map((port) => node('span', 'port-chip', String(port))))
    list.append(node('dt', '', name), chips)
  }
  box.append(summary, list)
  return box
}

function emptyState(text, icon) {
  const box = node('p', 'port-empty', text)
  setIcon(box, icon)
  return box
}

async function refresh() {
  const host = document.getElementById('wsPortList')
  if (!host) return
  let ports
  try {
    const res = await electronAPI.workspace.listPorts()
    if (!res?.ok) throw new Error(res?.error?.message || '查不到 Port')
    ports = res.data
  } catch (error) {
    // 已經有清單就留著舊的，下一輪再試
    if (!lastKey) host.replaceChildren(emptyState(error.message || '查不到 Port', 'info'))
    return
  }
  const key = JSON.stringify(ports)
  if (key === lastKey) return
  lastKey = key
  const web = ports.filter((item) => item.web)
  const others = ports.filter((item) => !item.web)
  host.replaceChildren(
    ...(web.length ? web.map(webTile) : [emptyState('沒有網頁在執行', 'browser')]),
    ...(others.length ? [otherServices(others)] : [])
  )
}

/** @param {boolean} next 抽屜切到／離開這一塊 */
export function setPortsOpen(next) {
  open = Boolean(next)
  window.clearInterval(timer)
  timer = 0
  if (!open) return
  void refresh()
  timer = window.setInterval(() => { if (open && !document.hidden) void refresh() }, POLL_MS)
}
