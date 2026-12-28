/**
 * HF 模型儀表板：GPU VRAM、用量、本機端點、llama-server log。
 * 金鑰不出 renderer；端點只顯示 127.0.0.1 與埠。
 */

import { electronAPI } from './app.js'
import { paintRunning } from './hf-recommend.js'

const POLL_MS = 2000
const $ = (id) => document.getElementById(id)

/** @type {ReturnType<typeof setTimeout> | null} */
let timer = null
let on = false
let generation = 0

function el(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

function fmtInt(n) {
  return n == null ? '—' : Math.round(Number(n)).toLocaleString('zh-TW')
}

function fmtTps(n) {
  const v = Number(n)
  return v > 0 ? `${v.toFixed(1)} tok/s` : '—'
}

function spec(dl, rows) {
  if (!dl) return
  dl.replaceChildren()
  for (const [label, value] of rows) {
    const group = el('div')
    group.appendChild(el('dt', '', label))
    group.appendChild(el('dd', '', value || '—'))
    dl.appendChild(group)
  }
}

/** 複製鈕：先走 main（沒焦點也寫得進去），不行才退回 renderer 那條 */
async function copyText(text, button) {
  if (!text) return
  try {
    const result = await electronAPI?.terminal?.clipboardWrite?.(text)
    if (result?.ok) { flashCopied(button); return }
  } catch { /* 退回 renderer 那條 */ }
  try {
    await navigator.clipboard.writeText(text)
    flashCopied(button)
  } catch { /* 剪貼簿拒絕就不打擾使用者 */ }
}

function flashCopied(button) {
  if (!button) return
  const prev = button.textContent
  button.textContent = '已複製'
  button.disabled = true
  setTimeout(() => { button.textContent = prev; button.disabled = false }, 1200)
}

function apiRow(label, text, copyValue) {
  const group = el('div')
  group.appendChild(el('dt', '', label))
  const dd = el('dd', '', text || '—')
  if (copyValue) {
    const button = el('button', 'btn btn-secondary btn-sm', '複製')
    button.type = 'button'
    button.setAttribute('aria-label', `複製${label}`)
    button.addEventListener('click', () => void copyText(copyValue, button))
    dd.appendChild(document.createTextNode(' '))
    dd.appendChild(button)
  }
  group.appendChild(dd)
  return group
}

/** 聊天頁連的就是這組位址：執行中才展開，沒跑時收起來不佔位 */
function renderApi(data) {
  const dl = $('hfServerSpecs')
  if (!dl) return
  if (!data?.running) {
    dl.classList.add('hidden')
    dl.replaceChildren()
    return
  }
  dl.classList.remove('hidden')
  const loaded = (data.models || []).find((row) => row.status === 'loaded')
  dl.replaceChildren(
    apiRow('OpenAI', data.openaiBaseUrl, data.openaiBaseUrl),
    apiRow('Anthropic', data.anthropicBaseUrl, data.anthropicBaseUrl),
    apiRow('模型', loaded?.id || '—', loaded?.id)
  )
}

/** 沒有資料就收起來，避免一排破折號跟旁邊的狀態列講同一件事 */
function fillSpecs(id, rows) {
  const dl = $(id)
  if (!dl) return
  dl.classList.toggle('hidden', !rows)
  if (rows) spec(dl, rows)
  else dl.replaceChildren()
}

function meterCard(label, value, pct) {
  const card = el('div', 'hf-gpu')
  const head = el('div', 'hf-gpu-head')
  head.appendChild(el('b', '', label))
  head.appendChild(el('span', '', value))
  card.appendChild(head)
  const meter = el('div', 'hf-meter')
  meter.setAttribute('role', 'meter')
  meter.setAttribute('aria-valuemin', '0')
  meter.setAttribute('aria-valuemax', '100')
  meter.setAttribute('aria-valuenow', String(Math.round(pct)))
  meter.setAttribute('aria-label', `${label} ${value}`)
  const fill = el('i')
  fill.style.width = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`
  if (pct > 80) fill.dataset.hot = 'true'
  meter.appendChild(fill)
  card.appendChild(meter)
  return card
}

function fmtGb(mib) {
  const gb = Number(mib) / 1024
  return gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)
}

function renderOccupancy(occ) {
  const box = $('hfOccupancy')
  if (!box) return
  const cpu = occ?.cpu
  const mem = occ?.memory
  const memValue = mem?.totalMiB > 0 && mem.usedMiB != null
    ? `${fmtGb(mem.usedMiB)} / ${fmtGb(mem.totalMiB)} GB`
    : '—'
  const memPct = mem?.totalMiB > 0 && mem.usedMiB != null
    ? (mem.usedMiB / mem.totalMiB) * 100
    : 0
  box.replaceChildren(
    meterCard('CPU', cpu == null ? '—' : `${cpu}%`, cpu == null ? 0 : cpu),
    meterCard('記憶體', memValue, memPct)
  )
}

function gpuRows(devices, gpus) {
  if (devices?.length) return devices
  return (gpus || []).filter((gpu) => gpu?.totalMiB).map((gpu) => ({
    id: String(gpu.index),
    name: gpu.name,
    totalMiB: gpu.totalMiB,
    freeMiB: gpu.usedMiB == null ? null : Math.max(0, gpu.totalMiB - gpu.usedMiB),
    utilization: gpu.utilization
  }))
}

function vramLabel(device) {
  const total = Number(device.totalMiB)
  // null 不能交給 Number()：會變成 0，畫成整張卡用滿
  const free = device.freeMiB == null ? NaN : Number(device.freeMiB)
  if (!total || !Number.isFinite(free)) return { text: '', pct: 0 }
  const used = Math.max(0, total - free)
  return {
    text: `${fmtInt(used)} / ${fmtInt(total)} MiB`,
    pct: Math.min(100, (used / total) * 100)
  }
}

function renderGpus(devices, gpus) {
  const box = $('hfGpuMeters')
  if (!box) return
  const rows = gpuRows(devices, gpus)
  if (!rows.length) {
    box.replaceChildren(el('p', 'setting-hint', '沒有可用的 GPU 後端。'))
    return
  }
  box.replaceChildren(...rows.map((device) => {
    const name = device.name || device.id || 'GPU'
    const vram = vramLabel(device)
    const util = device.utilization == null ? '' : `${Math.round(device.utilization)}%`
    const value = [util, vram.text].filter(Boolean).join(' · ') || '—'
    const id = device.id && device.id !== name ? `${device.id}　${value}` : value
    const pct = vram.text ? vram.pct : (device.utilization ?? 0)
    return meterCard(name, id, pct)
  }))
}

function renderGpuModels(list) {
  const box = $('hfGpuModels')
  if (!box) return
  const rows = Array.isArray(list) ? list : []
  box.replaceChildren(el('span', 'settings-subsection-title', '顯卡上的模型'), ...(rows.length
    ? rows.map((row) => el('span', `hf-chip ${row.partial ? 'is-warn' : 'is-good'}`,
      row.partial ? `${row.label}（部分在顯卡）` : row.label))
    : [el('span', 'setting-hint', '沒有')]))
}

function renderLog(lines) {
  const pre = $('hfServerLog')
  if (!pre) return
  const text = (lines || []).join('\n') || '還沒有 log。'
  if (pre.textContent === text) return
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24
  pre.textContent = text
  if (atBottom) pre.scrollTop = pre.scrollHeight
}

async function refresh(seq) {
  let result
  try {
    result = await electronAPI.hfmodels.dashboard()
  } catch {
    return
  }
  const data = result?.ok ? result.data : null
  if (!data || !on || seq !== generation) return

  // 跑沒跑、埠號在大按鈕旁邊那一行。位址列帶複製（聊天頁連的就是這組）。
  renderApi(data)
  const m = data.metrics || {}
  // 有載入模型才有 `/metrics`：速度與 token 數是那顆模型從啟動到現在的累計
  fillSpecs('hfUsageSpecs', data.running && data.metrics ? [
    ['處理中 / 排隊', `${fmtInt(m.requestsProcessing)} / ${fmtInt(m.requestsDeferred)}`],
    ['預填充速度', fmtTps(m.promptTps)],
    ['解碼速度', fmtTps(m.predictedTps)],
    ['輸入 tokens', fmtInt(m.promptTokens)],
    ['輸出 tokens', fmtInt(m.predictedTokens)]
  ] : null)
  renderOccupancy(data.occupancy)
  renderGpus(data.devices, data.occupancy?.gpus)
  renderGpuModels(data.gpuModels)
  renderLog(data.logTail)
  paintRunning(data.models)
}

function tick() {
  clearTimeout(timer)
  if (!on) return
  const seq = generation
  // 視窗看不到就不查，計時器留著，回來最多等一輪
  const work = document.hidden ? Promise.resolve() : refresh(seq)
  work.finally(() => {
    if (on && seq === generation) timer = setTimeout(tick, POLL_MS)
  })
}

export function startDash() {
  if (on) return // 切回「執行環境」子分頁會再叫一次；不擋就多一條輪詢鏈，停不乾淨
  on = true
  tick()
}

export function stopDash() {
  on = false
  generation++
  clearTimeout(timer)
  timer = null
}
