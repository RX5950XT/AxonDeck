/**
 * 取代 `window.confirm` / `window.alert` 的應用內彈窗。要人打字的不跳視窗，用 `inline-edit.js`／`inline-form.js`；
 * 按鈕就在眼前的簡單確認用 `press-twice.js`。
 *
 * 原生那幾支有三個問題：樣式跟 Aurora 完全不搭、會把整個 renderer 卡住
 * （動畫、串流、終端機輸出全停），而且在 frameless 視窗上長得像另一個 App。
 * 這裡沿用既有 `<dialog class="app-dialog">` 那一套（`.dialog-head` /
 * `.dialog-actions`），只是改成動態建、用完就丟。
 *
 * 全程 `createElement` + `textContent`，**零 innerHTML**（訊息裡會帶檔名、
 * 分支名、上游錯誤字串，那些都是外部輸入）。
 */

import { platformWords } from './key-hint.js'

const OK = 'ok'

/**
 * 共用外殼：建 dialog、`showModal()`、關掉時 resolve 並把節點收掉。
 * Esc 與點「取消」都走 `close()` 的空 returnValue。
 *
 * @param {{ title: string, desc?: string, confirmText: string, cancelText?: string, danger?: boolean }} opts
 * @returns {{ dialog: HTMLDialogElement, done: Promise<boolean> }}
 */
function openDialog(opts) {
  const dialog = document.createElement('dialog')
  dialog.className = 'app-dialog app-dialog-compact'
  dialog.setAttribute('aria-label', opts.title)

  const head = document.createElement('div')
  head.className = 'dialog-head'
  const title = document.createElement('h2')
  title.className = 'dialog-title'
  title.textContent = platformWords(opts.title)
  head.appendChild(title)
  if (opts.desc) {
    const desc = document.createElement('p')
    // 訊息常常是多行的（刪除清單、git 的原因），交給 CSS 的 pre-line 斷行
    desc.className = 'dialog-desc dialog-desc-multiline'
    desc.textContent = platformWords(opts.desc)
    head.appendChild(desc)
  }
  dialog.appendChild(head)

  const actions = document.createElement('div')
  actions.className = 'dialog-actions'
  if (opts.cancelText) {
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'btn btn-secondary btn-sm'
    cancel.textContent = opts.cancelText
    cancel.addEventListener('click', () => dialog.close(''))
    actions.appendChild(cancel)
  }
  const ok = document.createElement('button')
  ok.type = 'button'
  ok.className = `btn ${opts.danger ? 'btn-danger' : 'btn-primary'} btn-sm`
  ok.textContent = opts.confirmText
  ok.addEventListener('click', () => dialog.close(OK))
  actions.appendChild(ok)
  dialog.appendChild(actions)

  // 焦點在按鈕上時，Enter 就是按那一顆；危險操作的焦點預設在「取消」，所以連按 Enter 不會刪到東西。
  // 焦點不在按鈕上（輸入框、點過空白處）時 Enter＝確定，危險操作則什麼都不做。
  // 注音／倉頡選字中的那顆 Enter 是拿來選字的，不能當成確定：`isComposing` 有些輸入法不送，
  // 所以連 `keyCode === 229` 一起擋。
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
    const tag = /** @type {HTMLElement} */ (e.target).tagName
    if (tag === 'TEXTAREA' || tag === 'BUTTON' || opts.danger) return
    e.preventDefault()
    dialog.close(OK)
  }, true)

  document.body.appendChild(dialog)
  const done = new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === OK
      dialog.remove()
      resolve(confirmed)
    }, { once: true })
  })
  dialog.showModal()
  // 危險操作預設把焦點放在「取消」：連按 Enter 不該把東西刪掉
  const first = opts.danger ? actions.querySelector('.btn-secondary') : ok
  first?.focus()
  return { dialog, done }
}

/**
 * 二次確認。
 *
 * @param {string} title 一句話問完（例如「刪除這個檔案？」）
 * @param {{ desc?: string, confirmText?: string, danger?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
export function askConfirm(title, opts = {}) {
  return openDialog({
    title,
    desc: opts.desc,
    confirmText: opts.confirmText || '確定',
    cancelText: '取消',
    danger: opts.danger === true
  }).done
}

/**
 * 只是告知，一顆按鈕。
 *
 * @param {string} title
 * @param {{ desc?: string, confirmText?: string }} [opts]
 * @returns {Promise<void>}
 */
export async function showAlert(title, opts = {}) {
  await openDialog({ title, desc: opts.desc, confirmText: opts.confirmText || '知道了' }).done
}

/**
 * 等一個刪除類的 IPC 回來；沒刪成就用彈窗講原因（誰抓著、在哪個檔案），toast 三秒就不見，看不完。
 *
 * @param {Promise<{ ok: boolean, data?: any, error?: { message?: string } }>} promise
 * @param {string} [title]
 */
export async function deleteOrExplain(promise, title = '刪除失敗') {
  const result = await promise
  if (result && result.ok) return result.data
  const message = result?.error?.message || '系統沒有回應，再試一次'
  void showAlert(title, { desc: message })
  throw new Error(message)
}
