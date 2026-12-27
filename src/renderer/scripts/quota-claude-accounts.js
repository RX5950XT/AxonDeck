/**
 * 額度條 Claude Code 那張卡上的多帳號操作：加帳號、切換、重新登入、移除（main：usage/claude-accounts.js）。
 * 各帳號的額度由 quota-bar.js 畫，這裡只負責按鈕；重畫與換狀態透過 `host` 請它做。
 */

import { electronAPI, showToast } from './app.js'
import { askConfirm } from './app-dialog.js'

const usage = electronAPI.usage
const ccswitch = electronAPI.ccswitch

/** @type {{ applyState: (state: object | null) => void, repaint: () => void }} */
let host
/** 正在忙什麼：`login`，或正在切換的帳號 id。卡片每次同步都會重畫，所以記在這裡 */
let busy = ''

/** @param {typeof host} tools */
export function bindClaudeAccounts(tools) {
  host = tools
}

/** @template T @param {Promise<{ ok: boolean, data?: T, error?: { message: string } }>} request @param {string} fallback @returns {Promise<T>} */
async function call(request, fallback) {
  const result = await request
  if (!result?.ok) throw Object.assign(new Error(result?.error?.message || fallback), { code: result?.error?.code })
  return result.data
}

/** 做事期間鎖住按鈕，失敗用 toast 講原因 @param {string} name @param {() => Promise<void>} work */
async function run(name, work) {
  if (busy) return
  busy = name
  host.repaint()
  try {
    await work()
  } catch (error) {
    // 使用者自己按的取消不是出錯
    showToast(error.message, error.code === 'LOGIN_CANCELLED' ? 'info' : 'error')
  } finally {
    busy = ''
    host.repaint()
  }
}

function button(label, title, onClick) {
  const node = document.createElement('button')
  node.type = 'button'
  node.className = 'btn btn-secondary btn-sm'
  node.textContent = label
  node.title = title
  node.setAttribute('aria-label', title)
  node.disabled = Boolean(busy)
  node.addEventListener('click', onClick)
  return node
}

function actionRow(...children) {
  const row = document.createElement('div')
  row.className = 'usage-profile-actions'
  row.append(...children)
  return row
}

/** 沒在用的帳號底下那排按鈕；登入失效的切過去也不能用，只給重新登入 @param {{ id: string, email: string, status: string }} profile */
export function profileActions(profile) {
  const who = profile.email || '這個帳號'
  const main = profile.status === 'disconnected'
    ? button('重新登入', `重新登入 ${who}`, () => void login())
    : button(busy === profile.id ? '切換中…' : '切換', `切換到 ${who}`, () => void switchTo(profile))
  return actionRow(button('移除', `移除 ${who}`, () => void remove(profile)), main)
}

/** 卡片最下面：加帳號，登入中變成取消 */
export function accountFooter() {
  if (busy !== 'login') return actionRow(button('＋ 帳號', '登入另一個 Claude 帳號，不影響目前的登入', () => void login()))
  const cancel = button('取消登入', '取消登入 Claude 帳號', () => void usage.claudeLoginCancel())
  cancel.disabled = false
  const note = document.createElement('span')
  note.className = 'usage-profile-note'
  note.textContent = '請在瀏覽器完成登入'
  return actionRow(note, cancel)
}

/** 在隔離的設定資料夾跑官方 `claude auth login`；目前使用中的登入不受影響 */
function login() {
  return run('login', async () => {
    const { account, state } = await call(usage.claudeLogin(), '登入失敗')
    host.applyState(state)
    showToast(`已登入 ${account.email}`)
  })
}

/** 切帳號；模型轉接開著的話一起關掉，不然換了帳號也用不到 */
async function switchTo(profile) {
  const source = await ccswitch.claudeSource().catch(() => null)
  if (source?.data?.active === 'external') {
    const ok = await askConfirm(`切換到 ${profile.email || '這個帳號'}？`, {
      desc: '你的 Claude Code 現在接到別的工具設定的伺服器。切換帳號會拿掉那個設定，改用官方登入。',
      confirmText: '切換'
    })
    if (!ok) return
  }
  await run(profile.id, async () => {
    const { state } = await call(usage.claudeSwitch(profile.id), '切換帳號失敗')
    host.applyState(state)
    const { active } = await call(ccswitch.claudeSource(), '讀取 Claude Code 設定失敗')
    if (active !== 'official') {
      await call(ccswitch.activateClaude('official'), '關閉模型轉接失敗')
      void import('./ccswitch-page.js').then((mod) => mod.refreshProviders())
    }
    showToast(`已切換到 ${profile.email}${active === 'models' ? '，並關閉模型轉接' : ''}；開著的 Claude Code 要重開`)
  })
}

async function remove(profile) {
  const ok = await askConfirm(`移除 ${profile.email || '這個帳號'}？`, { desc: '只從 AxonDeck 拿掉，之後可以再登入加回來。', confirmText: '移除', danger: true })
  if (!ok) return
  await run('remove', async () => {
    const { state } = await call(usage.claudeRemove(profile.id), '移除帳號失敗')
    host.applyState(state)
  })
}
