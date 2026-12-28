'use strict'
/**
 * 工作區／Browser 內建瀏覽器的快捷鍵（焦點在 <webview> 裡時 main 透過 before-input-event 接住）。
 * - 網頁自己就能處理的（上一頁、下一頁、重整、開發人員工具、縮放）直接在 guest WebContents 執行；
 * - 要動到外殼 UI 的（網址列、頁內尋找、開關分頁、切分頁、指令面板）送回宿主頁面處理，必要時把焦點拉回宿主。
 */

const browserKeys = require('../shared/browser-keys.mjs')

/** @param {Electron.Input} input @param {string} [plat] */
const matchBrowserShortcut = (input, plat = process.platform) => browserKeys.matchBrowserShortcut(input, plat)

/** @param {Electron.WebContents} contents @param {string} action */
function runPageShortcut(contents, action) {
  if (!contents || contents.isDestroyed()) return
  const nav = contents.navigationHistory
  if (action === 'reload') contents.reload()
  else if (action === 'reload-hard') contents.reloadIgnoringCache()
  else if (action === 'back' && nav.canGoBack()) nav.goBack()
  else if (action === 'forward' && nav.canGoForward()) nav.goForward()
  else if (action === 'devtools') {
    if (contents.isDevToolsOpened()) contents.closeDevTools()
    else contents.openDevTools()
  } else if (action === 'zoom-in') {
    contents.setZoomLevel(Math.min(3, Math.round((contents.getZoomLevel() + 0.5) * 2) / 2))
  } else if (action === 'zoom-out') {
    contents.setZoomLevel(Math.max(-3, Math.round((contents.getZoomLevel() - 0.5) * 2) / 2))
  } else if (action === 'zoom-reset') {
    contents.setZoomLevel(0)
  }
}

/**
 * @param {Electron.WebContents} contents
 * @param {{ shouldSkip?: (input: Electron.Input, url: string) => boolean,
 *   onHostAction?: (matched: { scope: string, action: string, focusHost?: boolean }, contents: Electron.WebContents) => void }} [opts]
 */

/**
 * 工作區瀏覽器分頁是一顆 <webview>；擴充功能選項頁裡的 sandbox iframe
 * 常是另一個 webContents。快捷鍵要以最外層那顆 webview 當分頁，IPC 則送給
 * 它的宿主（工作區 renderer），不能送給 iframe 的 host（那是 webview 自己）。
 * @param {Electron.WebContents | null | undefined} contents
 * @returns {Electron.WebContents | null}
 */
function resolveShortcutGuest(contents) {
  if (!contents || contents.isDestroyed?.()) return null
  let current = contents
  let guest = contents
  const seen = new Set()
  while (current && !current.isDestroyed?.() && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.getType?.() === 'webview') guest = current
    const parent = current.hostWebContents
    if (!parent || parent.isDestroyed?.() || parent === current) break
    current = parent
  }
  return guest
}

/** @param {Electron.WebContents | null | undefined} contents */
function resolveShortcutHost(contents) {
  const guest = resolveShortcutGuest(contents)
  const host = guest?.hostWebContents
  return host && !host.isDestroyed?.() ? host : null
}

/** @param {Electron.WebContents | null | undefined} contents */
function resolveShortcutGuestId(contents) {
  const guest = resolveShortcutGuest(contents)
  return guest && !guest.isDestroyed?.() ? guest.id : null
}

function attachBrowserShortcuts(contents, { shouldSkip, onHostAction } = {}) {
  contents.on('before-input-event', (event, input) => {
    if (shouldSkip?.(input, contents.getURL())) return
    const matched = matchBrowserShortcut(input)
    if (!matched) return
    event.preventDefault()
    if (matched.scope === 'page') runPageShortcut(contents, matched.action)
    else onHostAction?.(matched, contents)
  })
}

module.exports = { matchBrowserShortcut, runPageShortcut, attachBrowserShortcuts, resolveShortcutGuest, resolveShortcutHost, resolveShortcutGuestId }
