'use strict'

/**
 * 內建瀏覽器的網站權限：讀剪貼簿與麥克風先問使用者，其他照 `ai-web.js` 的規則。
 *
 * 內建瀏覽器會開到任何網站，剪貼簿裡常常是剛複製的密碼，不能默默給。
 * 答案照「網站＋權限」記到 App 結束：不落盤，就不需要另一個撤銷用的設定頁。
 */

const { BrowserWindow, dialog } = require('electron')
const { allowPermission } = require('./ai-web')

/** 要先問的權限 → 問句裡的白話 */
const ASK = { 'clipboard-read': '讀取你的剪貼簿（剛複製的內容）', media: '使用麥克風' }

/** @param {string | undefined} url */
function originOf(url) {
  try {
    return new URL(String(url)).origin
  } catch {
    return ''
  }
}

/** @param {import('electron').WebContents | null} contents @param {string} origin @param {string} permission */
async function ask(contents, origin, permission) {
  const host = contents && !contents.isDestroyed() ? contents.hostWebContents || contents : null
  const parent = (host && BrowserWindow.fromWebContents(host)) || BrowserWindow.getFocusedWindow()
  const options = {
    type: /** @type {const} */ ('question'),
    title: '網站權限',
    message: `${origin} 想要${ASK[permission]}`,
    buttons: ['不允許', '允許'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
  return response === 1
}

/** @param {import('electron').Session} ses */
function install(ses) {
  /** @type {Map<string, boolean | Promise<boolean>>} */
  const answers = new Map()

  /** 不用問就有答案的（true／false）；要問的回 null */
  const known = (permission, origin, details) => {
    if (!allowPermission(permission, details)) return false
    // 擴充功能是使用者自己裝的，安裝時就同意過
    if (!Object.hasOwn(ASK, permission) || origin.startsWith('chrome-extension://')) return true
    return origin ? null : false
  }

  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = originOf(details?.requestingUrl || contents?.getURL())
    const fixed = known(permission, origin, details)
    if (fixed !== null) return callback(fixed)
    const key = `${permission} ${origin}`
    // 同一個網站連問兩次共用同一個視窗
    if (!answers.has(key)) {
      const pending = ask(contents, origin, permission).catch(() => false)
      answers.set(key, pending)
      void pending.then((allowed) => answers.set(key, allowed))
    }
    Promise.resolve(answers.get(key)).then((allowed) => callback(allowed === true))
  })
  ses.setPermissionCheckHandler((_contents, permission, origin, details) => {
    const from = originOf(origin)
    // 這裡只是網站在查狀態，真的要用時一定會走上面那支去問。沒問過就回 false 的話，
    // 先查再要的網站（視訊會議這類）會直接顯示「已封鎖」，使用者連問都沒被問到
    return known(permission, from, details) ?? answers.get(`${permission} ${from}`) !== false
  })
}

module.exports = { install }
