'use strict'

/**
 * 網站要 HTTP 帳密（Basic／Digest，或代理伺服器驗證）時跳的登入小窗，跟 Chrome 的「登入以存取此網站」一樣。
 * Electron 沒有內建這個視窗：`app` 的 `login` 事件沒人接就直接取消，網頁只會看到 401。
 * 外觀與回傳方式都在 `themed-prompt.js`。同一個網站同時來好幾個請求只開一個窗、結果一起回。
 */

const { BrowserWindow } = require('electron')
const { openPrompt, escapeHtml } = require('./themed-prompt')

/** @type {Map<string, Array<(username?: string, password?: string) => void>>} */
const pending = new Map()

function siteLabel(details, authInfo) {
  if (authInfo.isProxy) return `代理伺服器 ${authInfo.host}:${authInfo.port}`
  try { return new URL(details.url).origin } catch { return `${authInfo.host}:${authInfo.port}` }
}

function promptBody({ site, realm }) {
  return `<form style="display:contents"><h1>登入以存取此網站</h1><p>${escapeHtml(site)} 要求授權</p>
${realm ? `<p class="detail">這個網站表示：「${escapeHtml(realm)}」</p>` : ''}
<label>使用者名稱<input name="username" autocomplete="off" autofocus></label>
<label>密碼<input name="password" type="password" autocomplete="off"></label>
<div class="row"><button type="button" id="cancel">取消</button><button type="submit" class="primary">登入</button></div></form>`
}

function parentWindow(contents) {
  const host = contents && !contents.isDestroyed() ? (contents.hostWebContents || contents) : null
  const win = host && !host.isDestroyed() ? BrowserWindow.fromWebContents(host) : null
  return win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow()
}

/**
 * 接 `app` 的 `login` 事件（所有 webview、視窗、WebContentsView 都會走到這裡）
 * @param {Electron.App} app
 * @param {{ icon?: string }} [opts]
 */
function install(app, opts = {}) {
  app.on('login', (event, contents, details, authInfo, callback) => {
    event.preventDefault()
    const key = `${authInfo.isProxy ? 'proxy' : 'site'}|${authInfo.scheme}|${authInfo.host}:${authInfo.port}|${authInfo.realm}`
    const waiting = pending.get(key)
    if (waiting) { waiting.push(callback); return }
    pending.set(key, [callback])
    openPrompt(parentWindow(contents), { title: '登入', icon: opts.icon, body: promptBody({ site: siteLabel(details, authInfo), realm: authInfo.realm }) })
      .catch((error) => { console.warn('[http-auth] 登入窗失敗:', error?.message); return null })
      .then((cred) => {
        const callbacks = pending.get(key) || []
        pending.delete(key)
        for (const cb of callbacks) {
          try {
            if (cred) cb(cred.username, cred.password)
            else cb()
          } catch (error) { console.warn('[http-auth] 回傳帳密失敗:', error?.message) }
        }
      })
  })
}

module.exports = { install }
