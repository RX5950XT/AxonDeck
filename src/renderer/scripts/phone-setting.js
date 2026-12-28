/** 設定頁「手機連線」：開關、配對用的 QR、配對過的手機、中繼站。 */

import qrcode from 'qrcode-generator'
import { showToast } from './app.js'
import { editInline, isInlineEditing } from './inline-edit.js'
import { pressTwice } from './press-twice.js'

const api = window.electronAPI.remote
const byId = (id) => document.getElementById(id)
const STATES = {
  off: '關著，手機連不進來。',
  unset: '還沒設定中繼站。',
  connecting: '正在連中繼站…',
  ready: '開著，手機隨時連得進來。',
  offline: '連不上中繼站，會自己重試。',
  denied: '中繼站不收這組通行碼，請檢查下面的通行碼。'
}

/** @type {any} */
let current = null
let bound = false
let countdown = 0

async function run(request, title) {
  const result = await request.catch(() => null)
  if (result?.ok) { render(result.data); return true }
  showToast(`${title}：${result?.error?.message || '再試一次。'}`, 'error', 6000)
  render(current)
  return false
}

export async function showPhoneSetting() {
  if (!bound) bind()
  const result = await api.status()
  if (result?.ok) render(result.data)
}

function bind() {
  bound = true
  const section = byId('set-phone')
  // 這區自己存檔；冒泡出去會讓設定頁以為供應商表單被改過
  for (const type of ['change', 'input']) section.addEventListener(type, (event) => event.stopPropagation())
  byId('phoneEnabled').addEventListener('change', (event) => void run(api.configure({ enabled: event.target.checked }), '開關沒有改成'))
  byId('phoneRelayHost').addEventListener('change', (event) => { if (event.target.value.trim()) void run(api.configure({ address: event.target.value }), '中繼站位址沒有存成') })
  byId('phoneRelayKey').addEventListener('change', async (event) => {
    if (event.target.value.trim() && await run(api.configure({ relayKey: event.target.value }), '通行碼沒有存成')) event.target.value = ''
  })
  byId('phonePairBtn').addEventListener('click', () => void run(api.pair(), '現在不能配對'))
  byId('phonePairCancel').addEventListener('click', () => void run(api.cancelPair(), '沒有取消成'))
  byId('phoneCopyBtn').addEventListener('click', async (event) => {
    if (!current?.pairing) return
    await window.electronAPI.terminal.clipboardWrite(current.pairing.code)
    event.target.textContent = '已複製'
    setTimeout(() => { event.target.textContent = '複製配對碼' }, 1600)
  })
  api.onStatus(render)
  api.onPaired(({ name }) => showToast(`配對好了，「${name}」可以連到這台電腦了`))
}

function render(status) {
  if (!status) return
  current = status
  byId('phoneEnabled').checked = status.enabled
  byId('phoneState').textContent = STATES[status.state] || ''
  if (document.activeElement !== byId('phoneRelayHost')) byId('phoneRelayHost').value = status.address
  byId('phoneRelayKey').placeholder = status.hasKey ? '已填好，要換再打新的' : '至少 24 個字'
  renderPairing(status.pairing)
  // 正在改名、或正等第二下確認：先別把那一列換掉
  if (isInlineEditing() || byId('phoneDevices').querySelector('.is-armed')) return
  byId('phoneDevices').replaceChildren(...(status.devices.length ? status.devices.map(deviceRow) : [emptyRow()]))
}

function renderPairing(pairing) {
  clearInterval(countdown)
  byId('phonePair').classList.toggle('hidden', !pairing)
  byId('phonePairBtn').classList.toggle('hidden', Boolean(pairing))
  if (!pairing) { byId('phoneQr').replaceChildren(); return }
  const code = qrcode(0, 'L')
  code.addData(pairing.code)
  code.make()
  byId('phoneQr').innerHTML = code.createSvgTag({ cellSize: 4, margin: 0, scalable: true })
  const tick = () => {
    const left = Math.max(0, Math.round((pairing.until - Date.now()) / 1000))
    byId('phonePairLeft').textContent = `還有 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 有效，只能配一支。`
    if (!left) void showPhoneSetting()
  }
  tick()
  countdown = window.setInterval(tick, 1000)
}

const make = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function emptyRow() {
  const row = make('div', 'setting-row')
  row.append(make('span', 'setting-row-desc', '還沒有手機。按「配對新手機」，再用手機掃 QR 碼。'))
  return row
}

const when = (time) => new Date(time).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

function describe(device) {
  const info = device.info || {}
  const now = device.online
    ? ['連著', Number.isFinite(info.battery) ? `電量 ${info.battery}%${info.charging ? '（充電中）' : ''}` : '', info.network]
    : [`上次連線 ${when(device.seenAt)}`]
  return [...now, device.model !== device.name ? device.model : '', device.android ? `Android ${device.android}` : ''].filter(Boolean).join('，')
}

function deviceRow(device) {
  const row = make('div', 'setting-row')
  const text = make('span', 'setting-row-text')
  const title = make('span', 'setting-row-title phone-device-name', device.name)
  title.classList.toggle('is-online', device.online)
  text.append(title, make('span', 'setting-row-desc', describe(device)))
  const control = make('span', 'setting-row-control')
  const button = (label, onClick) => {
    const node = make('button', 'btn btn-secondary btn-sm', label)
    node.type = 'button'
    node.addEventListener('click', () => void onClick(node))
    control.append(node)
  }
  if (device.online) button('讓它響', async () => {
    const result = await api.ringDevice(device.id)
    if (!result?.ok) showToast(`手機沒有響：${result?.error?.message || '再試一次。'}`, 'error', 6000)
  })
  button('改名', async () => {
    const name = await editInline(title, { value: device.name, label: '手機名稱' })
    if (name) await run(api.renameDevice(device.id, name), '沒有改成')
    else render(current)
  })
  button('解除', async (node) => {
    if (pressTwice(node, '確定解除？', '解除後會馬上斷線，要重新配對才連得進來')) await run(api.removeDevice(device.id), '沒有解除成')
  })
  row.append(text, control)
  return row
}
