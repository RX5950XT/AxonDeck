/** 設定頁「匯出與匯入」：勾要帶走的 → 設密碼 → 匯出成一個檔；另一台選檔 → 輸入密碼 → 勾要放進來的 → 重新啟動。 */

import { showToast } from './app.js'
import { formatBytes } from './disk-treemap.js'
import { pressTwice } from './press-twice.js'

const api = window.electronAPI.transfer
const byId = (id) => document.getElementById(id)
/** 太大的預設不勾，要帶再自己勾 */
const HUGE = 5 * 1024 ** 3
const MIN_PASSWORD = 8

const make = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

let bound = false
let scanned = false
/** 正在跑的是哪一邊：進度與取消鈕只出現在那一邊 @type {'' | 'export' | 'import'} */
let busy = ''

async function call(request, title) {
  const result = await request.catch(() => null)
  if (result?.ok) return { ok: true, data: result.data }
  if (result?.error?.code !== 'CANCELLED') showToast(`${title}：${result?.error?.message || '再試一次。'}`, 'error', 6000)
  return { ok: false, data: null }
}

export async function showTransferSetting() {
  if (!bound) bind()
  const status = await call(api.status(), '讀不到狀態')
  if (status.ok) renderStatus(status.data)
  if (scanned) return
  scanned = true
  const items = await call(api.scan(), '沒有算出大小')
  if (!items.ok) { scanned = false; return }
  renderItems('transferItems', items.data)
  paintExport()
}

function bind() {
  bound = true
  const section = byId('set-transfer')
  // 冒泡出去會讓設定頁以為供應商表單被改過
  for (const type of ['change', 'input']) section.addEventListener(type, (event) => event.stopPropagation())
  byId('transferItems').addEventListener('change', paintExport)
  byId('transferInItems').addEventListener('change', paintImport)
  for (const id of ['transferPass', 'transferPass2']) byId(id).addEventListener('input', paintExport)
  byId('transferExportForm').addEventListener('submit', (event) => { event.preventDefault(); void startExport() })
  byId('transferUnlockForm').addEventListener('submit', (event) => { event.preventDefault(); void unlock() })
  byId('transferChoose').addEventListener('click', () => void choose())
  byId('transferImport').addEventListener('click', () => void startImport())
  byId('transferReveal').addEventListener('click', () => void api.reveal())
  byId('transferRestart').addEventListener('click', () => void api.restart())
  byId('transferDiscard').addEventListener('click', async () => { await api.cancel(); await showTransferSetting() })
  byId('transferOpenOld').addEventListener('click', () => void api.openOld())
  byId('transferClearOld').addEventListener('click', async (event) => {
    if (!pressTwice(event.currentTarget, '確定刪掉？', '刪掉後就換不回匯入前的樣子')) return
    if ((await call(api.clearOld(), '沒有刪掉')).ok) await showTransferSetting()
  })
  for (const side of ['export', 'import']) byId(`transfer-${side}-cancel`).addEventListener('click', () => void api.cancel())
  api.onProgress(({ done, total }) => paintProgress(done, total))
}

function itemRow(item) {
  const row = make('label', 'setting-row')
  const text = make('span', 'setting-row-text')
  text.append(make('span', 'setting-row-title', item.title), make('span', 'setting-row-desc', item.note))
  const control = make('span', 'setting-row-control')
  const box = /** @type {HTMLInputElement} */ (make('input', 'switch'))
  box.type = 'checkbox'
  box.value = item.id
  box.dataset.bytes = String(item.bytes)
  box.checked = item.always || item.bytes < HUGE
  box.disabled = item.always
  control.append(make('span', 'setting-row-desc', formatBytes(item.bytes)), box)
  row.append(text, control)
  return row
}

function renderItems(id, items) {
  byId(id).replaceChildren(...items.filter((item) => item.files || item.always).map(itemRow))
}

const checked = (id) => [...byId(id).querySelectorAll('input:checked')]
const idsOf = (id) => checked(id).map((box) => box.value)
const sizeOf = (id) => formatBytes(checked(id).reduce((sum, box) => sum + Number(box.dataset.bytes), 0))

function paintExport() {
  const [first, second] = [byId('transferPass').value, byId('transferPass2').value]
  const ready = byId('transferItems').childElementCount > 0
  byId('transferExport').textContent = ready ? `匯出 ${sizeOf('transferItems')}` : '匯出'
  byId('transferExport').disabled = Boolean(busy) || !ready || first.length < MIN_PASSWORD || first !== second
  byId('transferPassHint').textContent = second && first !== second ? '兩次打的不一樣' : `至少 ${MIN_PASSWORD} 個字。忘了就打不開，沒有人能救`
}

function paintImport() {
  byId('transferImport').textContent = `匯入 ${sizeOf('transferInItems')}`
  byId('transferImport').disabled = Boolean(busy)
}

function setBusy(side) {
  busy = side
  for (const name of ['export', 'import']) byId(`transfer-${name}-progress`).hidden = side !== name
  byId('transferChoose').disabled = Boolean(side)
  for (const box of byId('set-transfer').querySelectorAll('.setting-row .switch')) box.disabled = Boolean(side) || box.value === 'settings'
  if (side) paintProgress(0, 0)
  paintExport()
  paintImport()
}

function paintProgress(done, total) {
  if (!busy) return
  const bar = /** @type {HTMLProgressElement} */ (byId(`transfer-${busy}-bar`))
  if (total) { bar.max = total; bar.value = done } else bar.removeAttribute('value')
  byId(`transfer-${busy}-text`).textContent = total ? `${formatBytes(done)}／${formatBytes(total)}` : '準備中…'
}

async function startExport() {
  if (byId('transferExport').disabled) return
  byId('transferDone').hidden = true
  setBusy('export')
  const result = await call(api.exportTo(idsOf('transferItems'), byId('transferPass').value), '沒有匯出')
  setBusy('')
  if (!result.data) return
  const { name, bytes, skipped } = result.data
  for (const id of ['transferPass', 'transferPass2']) byId(id).value = ''
  paintExport()
  byId('transferDoneTitle').textContent = `匯出好了：${name}`
  byId('transferDoneText').textContent = [formatBytes(bytes), skipped.length ? `有 ${skipped.length} 個檔案正在被別的程式用，沒有帶到` : ''].filter(Boolean).join('，')
  byId('transferDone').hidden = false
}

async function choose() {
  const result = await call(api.choose(), '沒有選到檔案')
  if (!result.data) return
  byId('transferFile').textContent = `${result.data.name}，${formatBytes(result.data.bytes)}`
  byId('transferInItems').replaceChildren()
  byId('transferInActions').hidden = true
  byId('transferUnlockForm').hidden = false
  byId('transferInPass').value = ''
  byId('transferInPass').focus()
}

async function unlock() {
  const button = byId('transferUnlock')
  button.disabled = true
  const result = await call(api.inspect(byId('transferInPass').value), '打不開')
  button.disabled = false
  if (!result.data) { byId('transferInPass').select(); return }
  const { host, createdAt, items } = result.data
  byId('transferFile').textContent = `來自「${host}」，${new Date(createdAt).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short', hour12: false })}`
  byId('transferUnlockForm').hidden = true
  byId('transferInPass').value = ''
  renderItems('transferInItems', items)
  byId('transferInActions').hidden = false
  paintImport()
}

async function startImport() {
  setBusy('import')
  const result = await call(api.importFrom(idsOf('transferInItems')), '沒有匯入')
  setBusy('')
  if (!result.data) return
  byId('transferInItems').replaceChildren()
  byId('transferInActions').hidden = true
  byId('transferFile').textContent = ''
  await showTransferSetting()
}

function renderStatus({ ready, result }) {
  byId('transferReady').hidden = !ready
  byId('transferPick').hidden = ready
  byId('transferResult').hidden = !result || ready
  if (!result) return
  byId('transferResultText').textContent = [
    `「${result.from}」的資料已經換上`,
    result.failed.length ? `有 ${result.failed.length} 個檔案正在被用，沒有換到` : '',
    '手機要重新配對；有些網站會要你再登入一次'
  ].filter(Boolean).join('。')
  byId('transferOpenOld').hidden = !result.hasOld
  byId('transferClearOld').textContent = result.hasOld ? '刪掉舊檔' : '知道了'
}
