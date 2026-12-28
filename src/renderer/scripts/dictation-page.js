/**
 * AxonDeck - 語音輸入（跟轉錄、字幕同一頁：設定、狀態、轉錄紀錄、個人字典）
 *
 * 錄音與整條管線在 `dictation.js`（renderer 常駐）與 main 那一側；
 * 這一支只管畫面：開關、兩個選單、目前狀態、紀錄與字典的增刪。
 *
 * 「要用哪一顆模型」跟其他頁一樣是既有 store key 的扁平視圖，沒有第三份狀態。
 * 這一頁的模型跟檔案轉錄／即時字幕**各存各的**：
 *   語音辨識 → `dictationAsr`（選單由 `stt-page.js` 統一填，三頁同一支）
 *   文字整理 → `dictationLlm`（''／`local:<key>`／`cloud:<供應商 id>:<模型 id>`）
 */

import { electronAPI, showToast, getSettings } from './app.js'
import { syncCustomSelects } from './custom-select.js'
import { pressTwice } from './press-twice.js'
import { cloudSetupHint } from './model-picker.js'
import { keyHint } from './key-hint.js'
import { setIcon } from './ws-tool-icons.js'

let bound = false

/**
 * @param {string} id
 * @returns {HTMLElement | null}
 */
const $ = (id) => document.getElementById(id)

/**
 * 整理模型的選項：不整理 ＋ 每個供應商的每一顆模型（含 Local SI 的本機模型）
 * @param {{ chatProviders?: Array<{ id: string, name?: string, apiUrl?: string, apiKey?: string, models?: string[] }> }} settings
 * @returns {{ value: string, label: string, ready: boolean }[]}
 */
function cleanupOptions(settings) {
  const options = [{ value: '', label: '不整理（只套個人字典）', ready: true }]
  const providers = Array.isArray(settings?.chatProviders) ? settings.chatProviders : []
  for (const provider of providers) {
    const ready = Boolean(provider?.apiUrl && provider?.apiKey)
    for (const model of provider?.models || []) {
      if (provider.imageModels?.includes(model)) continue
      options.push({
        value: `cloud:${provider.id}:${model}`,
        label: `雲端 · ${provider.name || '未命名'} / ${model}${cloudSetupHint(provider)}`,
        ready
      })
    }
  }
  return options
}

/**
 * @param {HTMLSelectElement | null} select
 * @param {{ value: string, label: string, ready: boolean }[]} options
 * @param {string} current
 */
function fillSelect(select, options, current) {
  if (!select) return
  select.replaceChildren()
  for (const opt of options) {
    const el = document.createElement('option')
    el.value = opt.value
    el.textContent = opt.label
    if (!opt.ready) el.dataset.notReady = '1'
    select.appendChild(el)
  }
  select.value = options.some((o) => o.value === current) ? current : ''
}

/**
 * @param {number} at
 * @returns {string}
 */

/**
 * Linux／Wayland 熱鍵限制提示（main status.note）；Windows 通常空白。
 * @param {{ note?: string, display?: string, canGlobalHook?: boolean, mode?: string } | null} data
 */
function paintHotkeyNote(data) {
  const el = $('dictationHotkeyNote')
  const tip = $('dictationHotkeyTipLinux')
  const display = String(data?.display || '')
  const linux = display === 'wayland' || display === 'x11' || display === 'unknown'
  if (tip) {
    tip.hidden = !linux
    tip.classList.toggle('is-warn', display === 'wayland' || data?.canGlobalHook === false)
  }
  if (!el) return
  const note = String(data?.note || '').trim()
  el.hidden = !note
  el.textContent = note
  el.classList.toggle('is-warn', display === 'wayland' || data?.canGlobalHook === false || (display === 'darwin' && Boolean(note)))
}

function formatTime(at) {
  const d = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * @param {{ state: string, message?: string, level?: number, ms?: number }} detail
 */
function renderState(detail) {
  const box = $('dictationStatus')
  const level = $('dictationLevel')
  if (!box) return
  const label = box.querySelector('.dict-status-text')
  const map = {
    off: '未啟用',
    idle: detail.enabled === false ? '未啟用' : '待命中',
    recording: '錄音中…',
    processing: '轉文字與整理中…',
    error: detail.message || '出了點問題',
    result: '完成'
  }
  if (label) label.textContent = map[detail.state] || map.idle
  box.classList.toggle('is-active', detail.state === 'recording' || detail.state === 'processing')
  box.classList.toggle('is-error', detail.state === 'error')
  if (level && detail.state !== 'level') level.style.width = detail.state === 'recording' ? level.style.width : '0%'
}

async function refreshRecords() {
  const host = $('dictationRecords')
  if (!host) return
  const res = await electronAPI.dictation.records({ limit: 50 }).catch(() => null)
  const records = res?.ok ? res.data : []
  host.replaceChildren()
  if (!records.length) {
    const empty = document.createElement('p')
    empty.className = 'dict-empty'
    empty.textContent = '還沒有紀錄。'
    host.appendChild(empty)
    return
  }
  for (const record of records) {
    const row = document.createElement('div')
    row.className = 'dict-record'
    row.dataset.id = record.id

    const head = document.createElement('div')
    head.className = 'dict-record-head'
    const time = document.createElement('span')
    time.className = 'dict-record-time'
    time.textContent = `${formatTime(record.at)} · ${(record.durationMs / 1000).toFixed(1)}s · ${record.llm || '未整理'}`
    const actions = document.createElement('div')
    actions.className = 'dict-record-actions'
    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'btn-icon'
    copy.dataset.action = 'copy'
    copy.title = '複製'
    copy.setAttribute('aria-label', '複製')
    setIcon(copy, 'copy')
    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'btn-icon'
    del.dataset.action = 'delete'
    del.title = '刪除'
    del.setAttribute('aria-label', '刪除')
    setIcon(del, 'trash')
    actions.append(copy, del)
    head.append(time, actions)

    const body = document.createElement('p')
    body.className = 'dict-record-text'
    body.textContent = record.text

    row.append(head, body)
    if (record.raw && record.raw !== record.text) {
      const raw = document.createElement('p')
      raw.className = 'dict-record-raw'
      raw.textContent = `原文：${record.raw}`
      row.appendChild(raw)
    }
    host.appendChild(row)
  }
}

async function refreshVocabulary() {
  const host = $('dictationVocabList')
  if (!host) return
  const res = await electronAPI.dictation.vocabulary().catch(() => null)
  const words = res?.ok && Array.isArray(res.data) ? res.data : []
  host.replaceChildren()
  if (!words.length) {
    const empty = document.createElement('p')
    empty.className = 'dict-empty'
    empty.textContent = '尚無常用詞'
    host.appendChild(empty)
    return
  }
  for (const word of words) {
    const chip = document.createElement('span')
    chip.className = 'dict-vocab-chip'
    chip.dataset.word = word
    const textEl = document.createElement('span')
    textEl.className = 'dict-vocab-word'
    textEl.textContent = word
    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'dict-vocab-del'
    del.dataset.action = 'delete-vocab'
    del.title = `移除 ${word}`
    del.setAttribute('aria-label', `移除 ${word}`)
    del.textContent = '×'
    chip.append(textEl, del)
    host.appendChild(chip)
  }
}

async function refreshTerms() {
  const host = $('dictationTerms')
  if (!host) return
  const res = await electronAPI.dictation.dictionary().catch(() => null)
  const terms = res?.ok ? res.data : []
  host.replaceChildren()
  if (!terms.length) {
    const empty = document.createElement('p')
    empty.className = 'dict-empty'
    empty.textContent = '還沒有詞'
    host.appendChild(empty)
    return
  }
  for (const term of terms) {
    const row = document.createElement('div')
    row.className = 'dict-term'
    row.dataset.from = term.from
    if (!term.active) row.classList.add('is-pending')

    const pair = document.createElement('span')
    pair.className = 'dict-term-pair'
    pair.textContent = `${term.from} → ${term.to}`
    const meta = document.createElement('span')
    meta.className = 'dict-term-meta'
    meta.textContent = term.active ? `${term.count}次` : `觀察 ${term.count}次`
    meta.title = term.active ? `已啟用 · ${term.count} 次` : `觀察中 · ${term.count} 次`
    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'btn-icon'
    del.dataset.action = 'delete-term'
    del.title = '刪除'
    del.setAttribute('aria-label', '刪除')
    setIcon(del, 'trash')

    row.append(pair, meta, del)
    host.appendChild(row)
  }
}

function bindOnce() {
  if (bound) return
  bound = true

  const enabledInput = /** @type {HTMLInputElement | null} */ ($('dictationEnabledInput'))
  enabledInput?.addEventListener('change', async () => {
    await electronAPI.store.set('dictationEnabled', enabledInput.checked)
    // main 收到這個 key 就會掛上／拔掉全域熱鍵；renderer 這邊負責麥克風
    const { refreshDictationRuntime } = await import('./dictation.js')
    await refreshDictationRuntime()
    const status = await electronAPI.dictation.status().catch(() => null)
    paintHotkeyNote(status?.ok ? status.data : null)
    if (enabledInput.checked && status?.ok && status.data?.listening !== true) {
      const tip = status.data.display === 'darwin' && status.data.note ? status.data.note : status?.data?.note ? '熱鍵沒有掛上（見下方平台說明）' : '熱鍵沒有掛上，請重開 AxonDeck'
      showToast(tip, 'error')
    } else {
      showToast(enabledInput.checked ? keyHint('語音輸入已啟用，按住右 Alt 說話') : '語音輸入已停用')
    }
  })

  // Mac：去系統設定打開權限再回來，提示要自己消失
  window.addEventListener('focus', async () => {
    if ($('dictationHotkeyNote')?.hidden !== false) return
    const status = await electronAPI.dictation.status().catch(() => null)
    if (status?.ok) paintHotkeyNote(status.data)
  })

  const llmSelect = /** @type {HTMLSelectElement | null} */ ($('dictationLlmSelect'))
  llmSelect?.addEventListener('change', async () => {
    await electronAPI.store.set('dictationLlm', llmSelect.value)
    // main 會把不合法的值收斂掉，所以寫完再讀回來對齊畫面
    const saved = await electronAPI.store.get('dictationLlm', '')
    if (saved !== llmSelect.value) {
      llmSelect.value = saved
      syncCustomSelects()
      showToast('這個模型已經不在清單裡了', 'error')
    }
    updateHint()
  })

  const rawMicInput = /** @type {HTMLInputElement | null} */ ($('dictationRawMicInput'))
  rawMicInput?.addEventListener('change', async () => {
    await electronAPI.store.set('dictationRawMic', rawMicInput.checked)
    const { refreshDictationRuntime } = await import('./dictation.js')
    await refreshDictationRuntime()
    showToast(rawMicInput.checked ? '已切換為原音收音' : '已切換為預設降噪收音')
  })

  $('dictationVocabForm')?.addEventListener('submit', async (event) => {
    event.preventDefault()
    const input = /** @type {HTMLInputElement} */ ($('dictationVocabInput'))
    const res = await electronAPI.dictation.addVocabulary(input.value)
    if (!res?.ok || res.data?.ok === false) {
      showToast(res?.data?.error === 'FULL' ? '常用詞已滿，先刪幾個再加' : '請輸入有效的字詞（不含換行，每詞最多 32 字）', 'error')
      return
    }
    input.value = ''
    await refreshVocabulary()
  })

  $('dictationVocabList')?.addEventListener('click', async (event) => {
    const btn = /** @type {HTMLElement} */ (event.target).closest('[data-action="delete-vocab"]')
    if (!btn) return
    const word = btn.closest('.dict-vocab-chip')?.dataset.word
    if (!word) return
    await electronAPI.dictation.removeVocabulary(word)
    await refreshVocabulary()
  })

  $('dictationClearBtn')?.addEventListener('click', async (event) => {
    if (!pressTwice(event.currentTarget, '確定清空？', '清空後找不回來')) return
    await electronAPI.dictation.clearRecords()
    await refreshRecords()
    showToast('紀錄已清空')
  })

  $('dictationRecords')?.addEventListener('click', async (event) => {
    const btn = /** @type {HTMLElement} */ (event.target).closest('[data-action]')
    if (!btn) return
    const row = btn.closest('.dict-record')
    const id = row?.dataset.id
    if (!id) return
    if (btn.dataset.action === 'copy') {
      await navigator.clipboard.writeText(row.querySelector('.dict-record-text')?.textContent || '')
      showToast('已複製')
      return
    }
    // 就地二次確認（跟其他刪除一樣）：第一下只變紅，3 秒內再按才刪
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1'
      btn.classList.add('is-armed')
      setIcon(btn, 'check')
      btn.title = '再按一次刪除'
      setTimeout(() => {
        btn.dataset.armed = ''
        btn.classList.remove('is-armed')
        setIcon(btn, 'trash')
        btn.title = '刪除'
      }, 3000)
      return
    }
    await electronAPI.dictation.deleteRecord(id)
    await refreshRecords()
  })

  $('dictationTerms')?.addEventListener('click', async (event) => {
    const btn = /** @type {HTMLElement} */ (event.target).closest('[data-action="delete-term"]')
    if (!btn) return
    const from = btn.closest('.dict-term')?.dataset.from
    if (!from) return
    await electronAPI.dictation.deleteTerm(from)
    await refreshTerms()
  })

  $('dictationTermForm')?.addEventListener('submit', async (event) => {
    event.preventDefault()
    const fromInput = /** @type {HTMLInputElement} */ ($('dictationTermFrom'))
    const toInput = /** @type {HTMLInputElement} */ ($('dictationTermTo'))
    const res = await electronAPI.dictation.saveTerm({ from: fromInput.value, to: toInput.value })
    if (!res?.ok || res.data?.ok === false) {
      showToast(res?.data?.error === 'FULL' ? '字典已滿，先刪掉幾條再加' : '這組詞不能用：只收沒有標點的短詞', 'error')
      return
    }
    fromInput.value = ''
    toInput.value = ''
    await refreshTerms()
  })

  document.addEventListener('dictation-state', (event) => {
    const detail = /** @type {CustomEvent} */ (event).detail || {}
    if (detail.state === 'level') {
      const level = $('dictationLevel')
      if (level) level.style.width = `${Math.min(100, (detail.level || 0) * 400)}%`
      return
    }
    renderState(detail)
    if (detail.state === 'result') {
      refreshRecords()
      refreshTerms()
    }
  })
}

function updateHint() {
  const hint = $('dictationHint')
  const select = /** @type {HTMLSelectElement | null} */ ($('dictationLlmSelect'))
  if (!hint || !select) return
  const option = select.selectedOptions[0]
  const notReady = option?.dataset.notReady === '1'
  hint.textContent = notReady
    ? '模型還沒準備好：本地到 Local SI → 推薦下載，雲端確認 API URL 與 API Key。'
    : ''
  hint.classList.toggle('is-warning', notReady)
  hint.classList.toggle('hidden', !notReady)
}

/**
 * 進子分頁時重讀（模型可能剛下載完、設定可能剛改過）
 */
export async function refreshDictationPage() {
  bindOnce()
  const [settings, state] = await Promise.all([
    getSettings(),
    electronAPI.dictation.status().catch(() => null)
  ])

  const enabledInput = /** @type {HTMLInputElement | null} */ ($('dictationEnabledInput'))
  if (enabledInput) enabledInput.checked = settings.dictationEnabled === true

  const llmSelect = /** @type {HTMLSelectElement | null} */ ($('dictationLlmSelect'))
  fillSelect(llmSelect, cleanupOptions(settings), settings.dictationLlm || '')

  const rawMicInput = /** @type {HTMLInputElement | null} */ ($('dictationRawMicInput'))
  if (rawMicInput) rawMicInput.checked = settings.dictationRawMic === true

  syncCustomSelects()
  updateHint()
  renderState({ state: settings.dictationEnabled === true ? (state?.data?.recording ? 'recording' : 'idle') : 'off' })
  paintHotkeyNote(state?.ok ? state.data : null)
  await Promise.all([refreshRecords(), refreshTerms(), refreshVocabulary()])
}
