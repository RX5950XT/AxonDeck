/**
 * 瀏覽器 webview 的第一個網址。
 *
 * 擴充功能是惰性載入（main 第一次被問 `extensionActions` 才載入已安裝的 CRX），
 * `chrome-extension://`（新分頁頁面）與擴充管理頁要等載完才開得起來，所以先放 about:blank 再換。
 * 換網址要等兩件事都完成：擴充載好＋webview 已掛上（`did-attach`）。
 * webview 還在建立時改 src 會被 Electron 吞掉，分頁就永遠停在白畫面——
 * 擴充早就載好時 Promise 立刻 resolve，正好落在這個空窗（v1.93.0 新分頁全白就是這樣）。
 */

import { electronAPI } from './app.js'
import { isInternalBrowserUrl } from '../../shared/browser-url.mjs'

let ready = false
/** @type {Promise<void> | null} */
let loading = null

/** 確保擴充功能已載入；同一個頁面只問 main 一次 */
export function ensureBrowserExtensions() {
  if (!loading) {
    loading = Promise.resolve(electronAPI.workspace?.extensionActions?.(-1))
      .catch(() => [])
      .then(() => { ready = true })
  }
  return loading
}

/**
 * 在 webview 插進文件**之前**呼叫。
 * @param {HTMLElement} guest
 * @param {string} url
 * @param {() => boolean} wanted 換網址前再確認一次（分頁還在、目標沒變）
 */
export function setInitialGuestSrc(guest, url, wanted) {
  if (ready || !isInternalBrowserUrl(url)) {
    guest.setAttribute('src', url)
    return
  }
  guest.setAttribute('src', 'about:blank')
  const attached = new Promise((resolve) => guest.addEventListener('did-attach', resolve, { once: true }))
  void Promise.all([ensureBrowserExtensions(), attached]).then(() => {
    if (guest.isConnected && wanted() && guest.getAttribute('src') === 'about:blank') guest.setAttribute('src', url)
  })
}
