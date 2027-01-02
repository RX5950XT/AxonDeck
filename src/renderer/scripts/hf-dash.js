/**
 * Local SI 服務狀態輪詢：本機 API 端點、即時吞吐指標、llama-server log、推薦模型運行燈。
 * 硬體與顯卡占用已移至系統監控（sysmon-infer.js）。金鑰不出 renderer；端點只顯示 127.0.0.1 與埠。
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

  renderApi(data)
  const m = data.metrics || {}
  fillSpecs('hfUsageSpecs', data.running && data.metrics ? [
    ['處理中 / 排隊', `${fmtInt(m.requestsProcessing)} / ${fmtInt(m.requestsDeferred)}`],
    ['預填充速度', fmtTps(m.promptTps)],
    ['解碼速度', fmtTps(m.predictedTps)],
    ['輸入 tokens', fmtInt(m.promptTokens)],
    ['輸出 tokens', fmtInt(m.predictedTokens)]
  ] : null)
  renderLog(data.logTail)
  paintRunning(data.models)
}

function tick() {
  clearTimeout(timer)
  if (!on) return
  const seq = generation
  const work = document.hidden ? Promise.resolve() : refresh(seq)
  work.finally(() => {
    if (on && seq === generation) timer = setTimeout(tick, POLL_MS)
  })
}

export function startDash() {
  if (on) return
  on = true
  tick()
}

export function stopDash() {
  on = false
  generation++
  clearTimeout(timer)
  timer = null
}
