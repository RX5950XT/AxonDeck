/**
 * 系統監控「推論占用」卡片：
 * 一眼同看 CPU、記憶體、每張顯卡（含 CUDA0／CUDA1 等後端編號、使用率與 VRAM）
 * 以及目前載在顯卡上的本地模型。
 *
 * 只在系統監控頁可見且停在「總覽」分頁時輪詢 `hfmodels.dashboard()`，
 * 第一輪還沒回來前先用系統監控自己的即時取樣補上 CPU／記憶體／GPU，避免閃「—」。
 */

import { electronAPI, openSettingsPage } from './app.js'

const POLL_MS = 2000
const $ = (id) => document.getElementById(id)

/** @type {ReturnType<typeof setTimeout> | null} */
let timer = null
let active = false
let generation = 0
let bound = false
/** @type {any} */
let lastDash = null
/** @type {any} */
let lastSample = null

function el(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

function fmtInt(n) {
  return n == null ? '—' : Math.round(Number(n)).toLocaleString('zh-TW')
}

function fmtGb(mib) {
  const gb = Number(mib) / 1024
  return gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)
}

function meterRow({ label, badge = '', value, pct }) {
  const row = el('div', 'sysmon-infer-row')
  const head = el('div', 'sysmon-infer-row-head')
  const name = el('strong', 'sysmon-infer-name', label)
  name.title = label
  head.appendChild(name)

  const right = el('span', 'sysmon-infer-meta')
  if (badge) right.appendChild(el('span', 'sysmon-infer-badge', badge))
  right.appendChild(el('span', 'sysmon-infer-val', value))
  head.appendChild(right)
  row.appendChild(head)

  const clamped = Math.max(0, Math.min(100, Number(pct) || 0))
  const track = el('div', 'sysmon-track sysmon-infer-track')
  track.setAttribute('role', 'meter')
  track.setAttribute('aria-valuemin', '0')
  track.setAttribute('aria-valuemax', '100')
  track.setAttribute('aria-valuenow', String(Math.round(clamped)))
  track.setAttribute('aria-label', `${label} ${badge ? `${badge} ` : ''}${value}`)
  const fill = el('b')
  fill.style.width = `${clamped.toFixed(1)}%`
  fill.classList.toggle('is-hot', clamped > 80)
  track.appendChild(fill)
  row.appendChild(track)
  return row
}

function resolveHostMetrics(dash, sample) {
  const occ = dash?.occupancy
  let cpu = occ?.cpu
  if (cpu == null && sample?.cpu?.total != null) cpu = Math.round(sample.cpu.total)

  let usedMiB = occ?.memory?.usedMiB
  let totalMiB = occ?.memory?.totalMiB
  if ((!(totalMiB > 0) || usedMiB == null) && sample?.totalMemory > 0) {
    totalMiB = Math.round(sample.totalMemory / 1048576)
    const avail = sample.memory?.available ?? 0
    usedMiB = Math.max(0, Math.round((sample.totalMemory - avail) / 1048576))
  }
  return { cpu, usedMiB, totalMiB }
}

function resolveGpus(dash, sample) {
  if (dash?.devices?.length) return dash.devices
  const occGpus = (dash?.occupancy?.gpus || []).filter((gpu) => gpu?.totalMiB)
  if (occGpus.length) {
    return occGpus.map((gpu) => ({
      id: `GPU${gpu.index}`,
      name: gpu.name,
      totalMiB: gpu.totalMiB,
      freeMiB: gpu.usedMiB == null ? null : Math.max(0, gpu.totalMiB - gpu.usedMiB),
      utilization: gpu.utilization
    }))
  }
  return (sample?.gpu?.cards || []).filter((card) => card?.memoryTotal > 0).map((card, i) => ({
    id: `GPU${i}`,
    name: card.name,
    totalMiB: card.memoryTotal,
    freeMiB: card.memoryUsed == null ? null : Math.max(0, card.memoryTotal - card.memoryUsed),
    utilization: card.utilization ?? null
  }))
}

function vramInfo(device) {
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

function renderStatus(dash) {
  const box = $('sysmonInferStatus')
  if (!box) return
  if (!dash?.running) {
    box.replaceChildren()
    box.hidden = true
    return
  }
  box.hidden = false
  box.replaceChildren(
    el('span', 'sysmon-infer-dot', ''),
    el('span', '', `推論服務執行中 · 埠 ${dash.port}`)
  )
}

function renderHost(dash, sample) {
  const box = $('sysmonInferHost')
  if (!box) return
  const { cpu, usedMiB, totalMiB } = resolveHostMetrics(dash, sample)
  const memValue = totalMiB > 0 && usedMiB != null ? `${fmtGb(usedMiB)} / ${fmtGb(totalMiB)} GB` : '—'
  const memPct = totalMiB > 0 && usedMiB != null ? (usedMiB / totalMiB) * 100 : 0
  box.replaceChildren(
    meterRow({ label: 'CPU', value: cpu == null ? '—' : `${cpu}%`, pct: cpu ?? 0 }),
    meterRow({ label: '記憶體', value: memValue, pct: memPct })
  )
}

function renderGpus(dash, sample) {
  const box = $('sysmonInferGpus')
  if (!box) return
  const rows = resolveGpus(dash, sample)
  if (!rows.length) {
    box.replaceChildren(el('p', 'setting-hint', dash ? '沒有可用的 GPU 後端。' : '讀取顯示卡…'))
    return
  }
  box.replaceChildren(...rows.map((device) => {
    const name = device.name || device.id || 'GPU'
    const vram = vramInfo(device)
    const util = device.utilization == null ? '' : `${Math.round(device.utilization)}%`
    const value = [util, vram.text].filter(Boolean).join(' · ') || '—'
    const badge = device.id && device.id !== name ? device.id : ''
    const pct = vram.text ? vram.pct : (device.utilization ?? 0)
    return meterRow({ label: name, badge, value, pct })
  }))
}

function renderModels(dash) {
  const box = $('sysmonInferModels')
  if (!box) return
  const rows = Array.isArray(dash?.gpuModels) ? dash.gpuModels : []
  const label = el('span', 'sysmon-infer-models-label', '顯卡上的模型')
  if (!rows.length) {
    box.replaceChildren(label, el('span', 'setting-hint', '沒有'))
    return
  }
  box.replaceChildren(label, ...rows.map((row) => el(
    'span',
    `sysmon-infer-chip ${row.partial ? 'is-warn' : 'is-good'}`,
    row.partial ? `${row.label}（部分在顯卡）` : row.label
  )))
}

function paint() {
  renderStatus(lastDash)
  renderHost(lastDash, lastSample)
  renderGpus(lastDash, lastSample)
  renderModels(lastDash)
}

async function fetchOnce(seq) {
  let result
  try {
    result = await electronAPI.hfmodels.dashboard()
  } catch {
    return
  }
  if (!active || seq !== generation) return
  if (result?.ok && result.data) {
    lastDash = result.data
    paint()
  }
}

function tick() {
  clearTimeout(timer)
  if (!active) return
  const seq = generation
  const work = document.hidden ? Promise.resolve() : fetchOnce(seq)
  work.finally(() => {
    if (active && seq === generation) timer = setTimeout(tick, POLL_MS)
  })
}

function bindOnce() {
  if (bound) return
  bound = true
  $('sysmonGoLocalSi')?.addEventListener('click', () => openSettingsPage('hfmodels'))
}

export function updateInferSample(sample) {
  lastSample = sample
  if (active) paint()
}

export function startInferOccupancy() {
  bindOnce()
  if (active) return
  active = true
  paint()
  tick()
}

export function stopInferOccupancy() {
  active = false
  generation += 1
  clearTimeout(timer)
  timer = null
}
