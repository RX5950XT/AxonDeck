/**
 * AxonDeck - 設定頁「語音輸入」：開關、模型、字典、紀錄
 *
 * 錄音與整條管線在 `dictation.js`（renderer 常駐）與 main 那一側；這一支只管畫面。
 * 模型跟檔案轉錄／即時字幕**各存各的**：語音辨識 `dictationAsr`、文字整理 `dictationLlm`。
 *
 * 字典在畫面上是一張表，底下有兩種：只填正確寫法＝常用詞（讓模型認得），
 * 兩格都填＝糾正（聽成 A 就改成 B）。
 */

import { electronAPI, showToast, getSettings } from './app.js'
import { syncCustomSelects } from './custom-select.js'
import { pressTwice } from './press-twice.js'
import { asrOptions, fillSelect, readScope, writeScope, readinessHint, paintReadiness, warnNotReady, cloudSetupHint } from './model-picker.js'
import { keyHint } from './key-hint.js'
import { setIcon } from './ws-tool-icons.js'

/** 一次多列幾筆紀錄（main 最多留 500 筆） */
const PAGE = 30
const MAX_RECORDS = 500
const WORD_NOTES = {
  mine: '',
  auto: '聽到 2 次就會收進來。只差大小寫或空格的會直接改，其他的只給整理模型參考；你自己加的一定照改',
  pending: '只聽到一次，再出現就會自動收進字典；按 ✓ 現在就收'
}

let bound = false
/** 目前的選項清單（判斷選到的裝好了沒） */
const options = { asr: [], llm: [] }
const wordBuckets = { mine: [], auto: [], pending: [] }
let wordTab = 'mine'
let records = []
let shown = PAGE

/** @param {string} id */
const $ = (id) => document.getElementById(id)
/** 讀清單；失敗就當作空的 */
const read = async (promise) => {
  const res = await promise.catch(() => null)
  return res?.ok && Array.isArray(res.data) ? res.data : []
}

/** 整理模型的選項：不整理＋每個雲端供應商的每一顆模型 */
function cleanupOptions(settings) {
  const list = [{ value: '', label: '不整理（只套字典）', ready: true }]
  for (const provider of Array.isArray(settings?.chatProviders) ? settings.chatProviders : []) {
    const ready = Boolean(provider?.apiUrl && provider?.apiKey)
    for (const model of provider?.models || []) {
      if (provider.imageModels?.includes(model)) continue
      list.push({ value: `cloud:${provider.id}:${model}`, label: `雲端 · ${provider.name || '未命名'} / ${model}${cloudSetupHint(provider)}`, ready })
    }
  }
  return list
}

// ── 開關與狀態 ──

/** 這個平台的熱鍵限制（main 的 status.note）；Windows 通常空白 */
function paintHotkeyNote(data) {
  const display = String(data?.display || '')
  const note = String(data?.note || '').trim()
  $('dictationHotkeyTipLinux').hidden = !['wayland', 'x11', 'unknown'].includes(display)
  $('dictationHotkeyNote').hidden = !note
  $('dictationHotkeyNote').textContent = note
}

/** @param {{ state: string, message?: string, enabled?: boolean }} detail */
function renderState(detail) {
  const box = $('dictationStatus')
  const idle = detail.enabled === false ? '未啟用' : '待命中'
  box.textContent = { off: '未啟用', recording: '正在聽…', processing: '轉成文字中…', error: detail.message || '出了點問題', result: '已貼上' }[detail.state] || idle
  box.dataset.state = detail.state
  if (detail.state !== 'recording') $('dictationLevel').style.width = '0%'
}

async function toggleEnabled(input) {
  await electronAPI.store.set('dictationEnabled', input.checked)
  // main 收到這個 key 就會掛上／拔掉全域熱鍵；renderer 這邊負責麥克風
  const { refreshDictationRuntime } = await import('./dictation.js')
  await refreshDictationRuntime()
  const status = await electronAPI.dictation.status().catch(() => null)
  const data = status?.ok ? status.data : null
  paintHotkeyNote(data)
  renderState({ state: input.checked ? 'idle' : 'off' })
  if (input.checked && data && data.listening !== true) {
    showToast(data.display === 'darwin' && data.note ? data.note : data.note ? '熱鍵沒有掛上（見下方說明）' : '熱鍵沒有掛上，請重開 AxonDeck', 'error')
  } else showToast(input.checked ? keyHint('語音輸入已啟用，按住右 Alt 說話') : '語音輸入已停用')
}

// ── 模型 ──

function paintModelHint() {
  paintReadiness($('dictationHint'), [readinessHint($('dictationAsrModel'), options.asr), readinessHint($('dictationLlmSelect'), options.llm)])
}

/** @param {'asr'|'llm'} kind @param {HTMLSelectElement} select */
async function pickModel(kind, select) {
  await writeScope('dictation', kind, select.value)
  // main 會把不合法的值收斂掉，寫完讀回來對齊畫面
  const saved = (await readScope('dictation'))[kind]
  if (saved !== select.value) {
    select.value = saved
    syncCustomSelects()
    showToast('這個模型已經不在清單裡了', 'error')
  }
  paintModelHint()
  warnNotReady(readinessHint(select, options[kind]))
}

// ── 字典 ──

function iconButton(icon, label, action) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'btn-icon'
  btn.dataset.action = action
  btn.title = label
  btn.setAttribute('aria-label', label)
  setIcon(btn, icon)
  return btn
}

/** @param {{ from?: string, to: string, count?: number, pending?: boolean }} word */
function chip(word) {
  const row = document.createElement('li')
  row.className = 'dict-chip'
  if (word.from) {
    row.dataset.from = word.from
    const from = document.createElement('span')
    from.className = 'dict-chip-from'
    from.textContent = word.from
    const arrow = document.createElement('span')
    arrow.className = 'dict-chip-arrow'
    arrow.textContent = '→'
    row.append(from, arrow)
  }
  row.dataset.to = word.to
  const to = document.createElement('span')
  to.textContent = word.to
  row.append(to)
  if (word.count) {
    const count = document.createElement('span')
    count.className = 'dict-chip-count'
    count.textContent = `${word.count} 次`
    row.append(count)
  }
  const name = word.from ? `${word.from} → ${word.to}` : word.to
  if (word.pending) row.append(iconButton('check', `收進字典：${name}`, 'keep'))
  row.append(iconButton('close', `移除：${name}`, 'remove'))
  return row
}

function paintWordTabs() {
  for (const btn of $('dictationWordTabs').children) {
    const on = btn.dataset.tab === wordTab
    btn.classList.toggle('active', on)
    btn.setAttribute('aria-selected', String(on))
  }
}

function renderWords() {
  const total = wordBuckets.mine.length + wordBuckets.auto.length + wordBuckets.pending.length
  $('dictationMineCount').textContent = String(wordBuckets.mine.length)
  $('dictationAutoCount').textContent = String(wordBuckets.auto.length)
  $('dictationPendingCount').textContent = String(wordBuckets.pending.length)
  $('dictationWordBar').hidden = $('dictationWordPanel').hidden = !total
  const note = total ? WORD_NOTES[wordTab] : ''
  $('dictationWordNote').textContent = note
  $('dictationWordNote').hidden = !note
  if (!total) return
  paintWordTabs()
  const q = $('dictationWordSearch').value.trim().toLowerCase()
  const list = wordBuckets[wordTab]
  const hits = q ? list.filter((w) => `${w.from || ''} ${w.to}`.toLowerCase().includes(q)) : list
  $('dictationWords').replaceChildren(...hits.map((item) => chip(wordTab === 'pending' ? { ...item, pending: true } : item)))
  $('dictationWords').hidden = !hits.length
  const empty = $('dictationWordEmpty')
  empty.hidden = hits.length > 0
  if (!hits.length) empty.textContent = q ? '找不到符合的詞彙' : '這一類目前沒有詞彙'
}

async function refreshWords() {
  const [vocabulary, terms] = await Promise.all([read(electronAPI.dictation.vocabulary()), read(electronAPI.dictation.dictionary())])
  wordBuckets.mine = [...vocabulary.map((to) => ({ to })), ...terms.filter((t) => t.active && t.manual).map(({ from, to }) => ({ from, to }))]
  wordBuckets.auto = terms.filter((t) => t.active && !t.manual)
  wordBuckets.pending = terms.filter((t) => !t.active)
  if (!wordBuckets[wordTab].length) {
    const first = ['mine', 'auto', 'pending'].find((k) => wordBuckets[k].length)
    if (first) wordTab = first
  }
  renderWords()
}

async function addWord(event) {
  event.preventDefault()
  const word = $('dictationWord')
  const heard = $('dictationHeard')
  const to = word.value.trim()
  const from = heard.value.trim()
  if (!to) { word.focus(); return }
  const res = from ? await electronAPI.dictation.saveTerm({ from, to }) : await electronAPI.dictation.addVocabulary(to)
  if (!res?.ok || res.data?.ok === false) {
    const why = from ? '聽成和正確寫法都要是 16 字內、沒有標點的短詞' : '每個詞最多 32 字，不能換行'
    showToast(res?.data?.error === 'FULL' ? '字典滿了，先刪幾個再加' : why, 'error')
    return
  }
  word.value = ''
  heard.value = ''
  wordTab = 'mine'
  $('dictationWordSearch').value = ''
  word.focus()
  await refreshWords()
}

async function onWordClick(event) {
  const btn = event.target.closest('[data-action]')
  const row = btn?.closest('.dict-chip')
  if (!row) return
  const { from, to } = row.dataset
  if (btn.dataset.action === 'keep') await electronAPI.dictation.saveTerm({ from, to })
  else if (from) await electronAPI.dictation.deleteTerm(from)
  else await electronAPI.dictation.removeVocabulary(to)
  await refreshWords()
}

// ── 紀錄 ──

function dayLabel(at) {
  const day = new Date(at)
  const today = new Date()
  const diff = Math.round((new Date(today).setHours(0, 0, 0, 0) - new Date(day).setHours(0, 0, 0, 0)) / 86400000)
  if (diff === 0) return '今天'
  if (diff === 1) return '昨天'
  return `${day.getFullYear() === today.getFullYear() ? '' : `${day.getFullYear()}/`}${day.getMonth() + 1}/${day.getDate()}`
}

function recordRow(record) {
  const row = document.createElement('div')
  row.className = 'dict-entry'
  row.dataset.id = record.id
  const body = document.createElement('div')
  body.className = 'dict-entry-body'
  const text = document.createElement('p')
  text.className = 'dict-entry-text'
  text.textContent = record.text
  const meta = document.createElement('p')
  meta.className = 'dict-entry-meta'
  const time = new Date(record.at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })
  meta.textContent = [time, `${(record.durationMs / 1000).toFixed(1)} 秒`, record.llm || '未整理'].join(' · ')
  body.append(text, meta)
  if (record.raw && record.raw !== record.text) {
    const raw = document.createElement('details')
    raw.className = 'dict-entry-raw'
    const summary = document.createElement('summary')
    summary.textContent = '看整理前的原文'
    const original = document.createElement('p')
    original.textContent = record.raw
    raw.append(summary, original)
    body.append(raw)
  }
  row.append(body, iconButton('copy', '複製', 'copy'), iconButton('trash', '刪除', 'delete'))
  return row
}

function renderRecords() {
  const query = $('dictationSearch').value.trim().toLowerCase()
  const hits = query ? records.filter((r) => `${r.text}\n${r.raw || ''}`.toLowerCase().includes(query)) : records
  const nodes = []
  let day = ''
  for (const record of hits.slice(0, shown)) {
    const label = dayLabel(record.at)
    if (label !== day) {
      day = label
      const head = document.createElement('p')
      head.className = 'dict-day'
      head.textContent = label
      nodes.push(head)
    }
    nodes.push(recordRow(record))
  }
  if (!nodes.length) {
    const empty = document.createElement('p')
    empty.className = 'setting-row-desc'
    empty.textContent = query ? '找不到符合的紀錄' : '說過的話會留在這裡，只存在這台電腦'
    nodes.push(empty)
  }
  $('dictationRecordsWrap').classList.toggle('is-empty', !hits.length)
  $('dictationRecordsCount').textContent = !records.length ? '' : query ? `${hits.length} / ${records.length} 筆` : `${records.length} 筆`
  $('dictationRecords').replaceChildren(...nodes)
  const left = hits.length - shown
  const more = $('dictationMoreBtn')
  more.hidden = left <= 0
  if (left > 0) more.textContent = `顯示更多（還有 ${left} 筆）`
  $('dictationClearBtn').hidden = $('dictationSearch').hidden = !records.length
}

async function refreshRecords() {
  records = await read(electronAPI.dictation.records({ limit: MAX_RECORDS }))
  renderRecords()
}

async function onRecordClick(event) {
  const btn = event.target.closest('[data-action]')
  const record = records.find((r) => r.id === btn?.closest('.dict-entry')?.dataset.id)
  if (!record) return
  if (btn.dataset.action === 'copy') {
    await navigator.clipboard.writeText(record.text)
    showToast('已複製')
  } else if (pressTwice(btn, '再按一次刪除')) {
    await electronAPI.dictation.deleteRecord(record.id)
    await refreshRecords()
  }
}

// ── 接線 ──

function bindOnce() {
  if (bound) return
  bound = true
  const enabled = $('dictationEnabledInput')
  enabled.addEventListener('change', () => void toggleEnabled(enabled))
  for (const [kind, id] of [['asr', 'dictationAsrModel'], ['llm', 'dictationLlmSelect']]) {
    $(id).addEventListener('change', () => void pickModel(/** @type {'asr'|'llm'} */ (kind), $(id)))
  }
  const rawMic = $('dictationRawMicInput')
  rawMic.addEventListener('change', async () => {
    await electronAPI.store.set('dictationRawMic', rawMic.checked)
    const { refreshDictationRuntime } = await import('./dictation.js')
    await refreshDictationRuntime()
  })
  $('dictationWordForm').addEventListener('submit', (event) => void addWord(event))
  $('dictationWordTabs').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-tab]')
    if (!btn || btn.dataset.tab === wordTab) return
    wordTab = btn.dataset.tab
    renderWords()
  })
  $('dictationWordSearch').addEventListener('input', () => renderWords())
  $('dictationWords').addEventListener('click', (event) => void onWordClick(event))
  $('dictationSearch').addEventListener('input', () => { shown = PAGE; renderRecords() })
  $('dictationMoreBtn').addEventListener('click', () => { shown += PAGE; renderRecords() })
  $('dictationRecords').addEventListener('click', (event) => void onRecordClick(event))
  $('dictationClearBtn').addEventListener('click', async (event) => {
    if (!pressTwice(event.currentTarget, '確定清空？', '清空後找不回來')) return
    await electronAPI.dictation.clearRecords()
    await refreshRecords()
    showToast('紀錄已清空')
  })
  // Mac：去系統設定打開權限再回來，提示要自己消失
  window.addEventListener('focus', async () => {
    if ($('dictationHotkeyNote').hidden) return
    const status = await electronAPI.dictation.status().catch(() => null)
    if (status?.ok) paintHotkeyNote(status.data)
  })
  document.addEventListener('dictation-state', (event) => {
    const detail = /** @type {CustomEvent} */ (event).detail || {}
    if (detail.state === 'level') {
      $('dictationLevel').style.width = `${Math.min(100, (detail.level || 0) * 400)}%`
      return
    }
    renderState(detail)
    if (detail.state === 'result') { void refreshRecords(); void refreshWords() }
  })
}

/** 捲到這一區時重讀（模型可能剛下載完、設定可能剛改過） */
export async function refreshDictationPage() {
  bindOnce()
  const [settings, status, models, chosen] = await Promise.all([
    getSettings(),
    electronAPI.dictation.status().catch(() => null),
    electronAPI.models.status(),
    readScope('dictation')
  ])
  const on = settings.dictationEnabled === true
  $('dictationEnabledInput').checked = on
  $('dictationRawMicInput').checked = settings.dictationRawMic === true
  options.asr = asrOptions(models.models || {}, settings)
  options.llm = cleanupOptions(settings)
  fillSelect($('dictationAsrModel'), options.asr, chosen.asr)
  fillSelect($('dictationLlmSelect'), options.llm, chosen.llm)
  syncCustomSelects()
  paintModelHint()
  renderState({ state: !on ? 'off' : status?.data?.recording ? 'recording' : 'idle' })
  paintHotkeyNote(status?.ok ? status.data : null)
  await Promise.all([refreshRecords(), refreshWords()])
}
