/**
 * 彈出成獨立視窗的瀏覽器分頁：這一頁只有工具列，網頁是 main 疊在下面的 WebContentsView
 * （main/browser-window.js）。按鈕與擴充功能都經 preload 的 browserWindowAPI，只能動自己這扇窗的網頁。
 */

import { createBrowserActions } from './browser-actions.js'

const api = /** @type {any} */ (window).browserWindowAPI
const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark'

/** @param {string} id */
const $ = (id) => /** @type {any} */ (document.getElementById(id))

/** 只收 http(s)；沒打協定就補 https:// */
function safeUrl(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  try {
    const u = new URL(/^[a-z][\w+.-]*:/i.test(text) ? text : `https://${text}`)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : ''
  } catch {
    return ''
  }
}

$('bwUrl').value = safeUrl(params.get('url'))
const refreshActions = createBrowserActions($('bwActions'), () => 0, api)

api.onState((state) => {
  $('bwCompatible').hidden = !state.compatible
  if (document.activeElement !== $('bwUrl') && state.url) $('bwUrl').value = state.url
  $('bwBack').disabled = !state.canGoBack
  $('bwFwd').disabled = !state.canGoForward
  $('bwReload').textContent = state.loading ? '✕' : '⟳'
  $('bwReload').title = state.loading ? '停止載入' : '重新整理 (F5)'
  if (!state.loading) refreshActions() // 徽章跟著網頁走
})

$('bwBack').addEventListener('click', () => api.navigate('back'))
$('bwFwd').addEventListener('click', () => api.navigate('forward'))
$('bwReload').addEventListener('click', () => api.navigate('reload'))
$('bwExternal').addEventListener('click', () => api.navigate('external'))
$('bwExt').addEventListener('click', (event) => {
  const { x, y, width, height } = event.currentTarget.getBoundingClientRect()
  void api.extensionsMenu(0, { x, y, width, height })
})
$('bwUrl').addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter') return
  event.preventDefault()
  // 有空白、或沒有 . : / 的字（localhost 除外）當搜尋，交給 Google AI Mode
  const text = $('bwUrl').value.trim()
  const isSearch = text && (/\s/.test(text) || !(/[.:/]/.test(text) || /^localhost/i.test(text)))
  const href = isSearch ? `https://www.google.com/search?udm=50&aep=11&q=${encodeURIComponent(text)}` : safeUrl(text)
  if (href) void api.navigate('go', href)
})
api.onShortcut?.((action) => {
  if (action === 'focus-url') {
    $('bwUrl').focus()
    $('bwUrl').select()
  } else if (action === 'close-tab') {
    window.close()
  } else if (action === 'find' || action === 'find-next' || action === 'find-prev') {
    handleFindShortcut(action)
  }
})

let findActive = false

function findInput() {
  return /** @type {HTMLInputElement | null} */ ($('bwFindInput'))
}

async function setFindOpen(open) {
  const bar = $('bwFind')
  if (!bar) return
  bar.hidden = !open
  await api.setFindOpen?.(open)
  if (open) {
    findInput()?.focus()
    findInput()?.select()
  }
}

/** @param {boolean} [forward] @param {boolean} [followUp] */
async function runFind(forward = true, followUp = false) {
  const query = findInput()?.value || ''
  const count = $('bwFindCount')
  if (!query) {
    findActive = false
    await api.stopFindInPage?.()
    if (count) count.textContent = ''
    return
  }
  const startNew = !followUp || !findActive
  findActive = true
  await api.findInPage?.(query, { forward, findNext: startNew })
}

async function closeFind() {
  findActive = false
  const count = $('bwFindCount')
  if (count) count.textContent = ''
  await api.stopFindInPage?.()
  await setFindOpen(false)
}

function handleFindShortcut(action) {
  const query = findInput()?.value
  const bar = $('bwFind')
  if (action === 'find') {
    void setFindOpen(true).then(() => { if (findInput()?.value) void runFind(true, false) })
  } else if (bar && !bar.hidden && query) {
    void runFind(action === 'find-next', true)
  } else {
    void setFindOpen(true)
  }
}

$('bwFindInput')?.addEventListener('input', () => { void runFind(true, false) })
$('bwFindInput')?.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter') {
    event.preventDefault()
    void runFind(!event.shiftKey, true)
  } else if (event.key === 'Escape') {
    event.preventDefault()
    void closeFind()
  }
})
$('bwFindPrev')?.addEventListener('click', () => void runFind(false, true))
$('bwFindNext')?.addEventListener('click', () => void runFind(true, true))
$('bwFindClose')?.addEventListener('click', () => void closeFind())

api.onFoundInPage?.((result) => {
  const bar = $('bwFind')
  const count = $('bwFindCount')
  if (!bar || bar.hidden || !count || !result) return
  count.textContent = result.matches > 0 ? `${result.activeMatchOrdinal} / ${result.matches}` : '找不到'
})
