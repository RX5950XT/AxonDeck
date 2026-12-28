/**
 * 瀏覽器 webview 的第一個網址，以及還沒網址時蓋在上面的起始畫面。
 *
 * 新分頁是擴充功能 Infinity 的頁面。它還沒裝好（全新安裝要先下載）、被停用、被移除時開了只有一片白，
 * 所以先問 main 它在不在：在才設 `src`；不在就讓 webview 空著、露出起始畫面，等擴充功能有變動再問一次。
 *
 * 等的時候**不可以**先放 about:blank：那一頁會留在上一頁紀錄裡，按「上一頁」又是一片白；
 * webview 還在建立時改 src 也會被 Electron 吞掉（v1.93.0 新分頁全白）。沒設過 src 就兩個問題都沒有。
 */

import { electronAPI } from './app.js'
import { keyHint } from './key-hint.js'
import { isInternalBrowserUrl } from '../../shared/browser-url.mjs'

/** 首頁與新分頁：Infinity New Tab Pro（main 的 `NEWTAB_EXTENSION_ID` 是同一個 ID） */
export const NEWTAB_URL = 'chrome-extension://nnnkddnnlpamobajfibfdgfnbcnkgngh/newtab/index.html'

/** 已經確定載入的擴充功能；有變動就整個重問 @type {Set<string>} */
const loaded = new Set()
/** 還在等擴充功能的 webview @type {Map<HTMLElement, { url: string, wanted: () => boolean }>} */
const waiting = new Map()
let watching = false

/** 管理頁不屬於任何擴充功能，回 '' */
const extensionOf = (url) => /^chrome-extension:\/\/([a-p]{32})\//.exec(url)?.[1] || ''

/** @param {string} url */
async function canOpen(url) {
  const id = extensionOf(url)
  // 管理頁只要擴充功能的 session 起來就行；問哪個 ID 都會先等它
  const ready = await electronAPI.workspace.extensionReady(id || extensionOf(NEWTAB_URL))
  if (ready && id) loaded.add(id)
  return ready || !id
}

/** @param {HTMLElement} guest */
async function tryOpen(guest) {
  const target = waiting.get(guest)
  if (!target) return
  const stale = () => !guest.isConnected || guest.hasAttribute('src') || !target.wanted()
  const ok = !stale() && await canOpen(target.url).catch(() => false)
  if (waiting.get(guest) !== target) return
  if (stale()) waiting.delete(guest)
  else if (ok) {
    waiting.delete(guest)
    guest.setAttribute('src', target.url)
  }
}

/**
 * 在 webview 插進文件**之前**呼叫。
 * @param {HTMLElement} guest
 * @param {string} url
 * @param {() => boolean} wanted 換網址前再確認一次（分頁還在、目標沒變）
 */
export function setInitialGuestSrc(guest, url, wanted) {
  if (!isInternalBrowserUrl(url) || loaded.has(extensionOf(url))) {
    guest.setAttribute('src', url)
    return
  }
  if (!watching) {
    watching = true
    electronAPI.workspace.onExtensionsChanged(() => {
      loaded.clear()
      for (const item of [...waiting.keys()]) void tryOpen(item)
    })
  }
  waiting.set(guest, { url, wanted })
  // 等呼叫端把它插進文件
  queueMicrotask(() => void tryOpen(guest))
}

const START_KEYS = [
  ['focus-url', '輸入網址或搜尋', 'Ctrl+L'],
  ['new-tab', '新分頁', 'Ctrl+T'],
  ['next-tab', '下一個分頁', 'Ctrl+Tab'],
  ['close-tab', '關閉分頁', 'Ctrl+W']
]

/**
 * 起始畫面：看得見的那顆 webview 還沒有網址時由 CSS 顯示（`.browser-start`）。每一列都能直接點。
 * @param {Element | null | undefined} frame
 * @param {(action: string) => void} run 跟快捷鍵同一組動作
 */
export function mountStartScreen(frame, run) {
  if (!frame) return
  const box = document.createElement('div')
  box.className = 'browser-start'
  for (const [action, label, combo] of START_KEYS) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'browser-start-row'
    const key = document.createElement('kbd')
    key.className = 'keycap'
    key.textContent = keyHint(combo)
    row.append(label, key)
    row.addEventListener('click', () => run(action))
    box.append(row)
  }
  frame.append(box)
}
