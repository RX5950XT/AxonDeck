/**
 * Claude Code 相關畫面（renderer）。原本是 CC Proxy 頁，現在拆在三個地方、邏輯都留這裡：
 * - 供應商切換：工作區額度條上方的抽屜（`refreshProviders`，quota-bar.js 開關）
 * - AI 設定（MCP、子代理、外掛、Skills、規則檔）：左側欄專案面板「AI 設定」開的獨立主畫面（`refreshCcTools`，六家共用一個切換）
 * - CLI 版本：設定頁（`refreshVersionsSection`）；AGY 反代在設定頁、用量統計在額度條，都各自有模組。
 * 端點、檔案路徑與 npm 套件名都在 main 的固定表；上游格式由使用者在供應商彈窗選擇，
 * 這裡只送受限的格式值。
 *
 * DOM 全程 `createElement` ＋ `textContent`，零 innerHTML（跟 `markdown.js` 同一條規矩）。
 * 刪除是就地二次確認（跟聊天側欄一樣），不用 `window.confirm`——原生彈窗會擋住整個 App。
 */

import '../styles/ccswitch.css'
import { syncCustomSelects } from './custom-select.js'
import { createGridReorder } from './grid-reorder.js'
import { groupCcModels } from './cc-model-groups.js'
import { mountMcpCheck, forgetMcpCheck } from './cc-mcp-check.js'
import { bindAgents, reloadAgents } from './cc-agents.js'
import { bindPlugins, reloadPlugins } from './cc-plugins.js'
import { bindLoaded, reloadLoaded } from './cc-loaded.js'
import { bindToolsView, clearMessages, icon, itemRow, setTab } from './cc-tools-view.js'
import { askConfirm } from './app-dialog.js'
import { attachModelCombo } from './model-combo.js'
import { renderMarkdown, resolveLinkPath } from './markdown.js'
import { openInFilesPage, cleanIpcError } from './app.js'

const electronAPI = window.electronAPI

/** 二次確認的復原時間 */
const DELETE_ARM_MS = 3000

let bound = false
/** @type {{ presets: Array<object>, mcpTemplates: Array<object>, gateway: boolean } | null} */
let catalog = null
/** @type {Array<object>} */
let providers = []
let currentId = ''
let activeId = ''
/** @type {Array<object>} */
let mcpServers = []
/** @type {string} MCP 與 Skills 分頁目前在看哪一家（六家共用一個切換） */
let home = 'claude'
/** @type {Array<object>} 有 MCP 設定檔的那幾家（.agents 共用資料夾沒有） */
let mcpHomeList = []
/** @type {Array<object>} */
let versions = []
/** @type {Array<object>} */
let skillList = []
/** @type {string} 目前這家的 skills 資料夾（「開資料夾」用） */
let skillDir = ''
/** @type {string} 正在看的那個 skill／子代理的資料夾 */
let viewedSkillDir = ''
/** @type {Array<object>} */
let skillHomeList = []
/** @type {Array<object>} */
let memFiles = []
/** 舊版放哪個資料夾 */
let backupDir = ''
/** @type {string} 目前在編哪個記憶檔 */
let memFile = ''
/** @type {string} 載入時的內容（判斷有沒有改過） */
let memLoaded = ''
/** @type {string} 編輯框裡的內容是從哪一家的哪個檔讀來的（`家/檔名`） */
let memLoadedFrom = ''
/** 目前正在編輯哪一筆（空字串＝新增） */
let editingProviderId = ''
let providerDialogGeneration = 0
let editingMcpId = ''
/** 這次彈窗存檔後要不要再套用一次（編輯的是使用中那家，或從「啟用」帶來填金鑰） */
let applyOnSave = false
/** @type {object | null} */
let gateway = null
/** @type {{ btn: HTMLElement, title: string, timer: number } | null} */
let armed = null
/** 在本 App 登入過的 ChatGPT／xAI 帳號（不含 token） */
/** @type {Array<object>} */
let accounts = []
/** 登入輪詢的計時器；開新流程或關彈窗一定要收掉 */
let loginTimer = 0
// 每次開始／停止登入輪詢都換一代：連點登入時，晚回來的那次不能再開第二條 interval
let loginSeq = 0
let loginProvider = ''
let agyRunning = false
/** Claude 官方訂閱存起來的帳號（不含 token） */
let claudeAccounts = []
let claudeLoginBusy = false

// ===== 共用小工具 =====

/**
 * 走一次 IPC。main 回的是 `{ ok, data }`／`{ ok, error }`，錯誤訊息已經過白名單。
 * @template T
 * @param {Promise<{ ok: boolean, data?: T, error?: { message: string } }>} promise
 * @param {string} fallback
 * @returns {Promise<T>}
 */
async function call(promise, fallback) {
  const result = await promise
  if (!result?.ok) {
    const message = result?.error?.message || fallback
    showError(message)
    throw new Error(message)
  }
  hideError()
  return result.data
}

/**
 * 彈窗開著時訊息寫進彈窗裡：畫面上那行被 backdrop 蓋住，看起來像按了沒反應。
 * 沒有彈窗就寫進看得到的那一塊（額度條抽屜或 MCP 與 Skills 分頁）。
 * @param {string} cls 彈窗裡那行的 class
 * @param {string} pageCls 畫面上那行的 class
 */
function messageTarget(cls, pageCls) {
  const pageEls = [...document.querySelectorAll(`.${pageCls}`)]
  return document.querySelector(`dialog[open] .${cls}`)
    || pageEls.find((node) => node.parentElement?.checkVisibility()) || pageEls[0] || null
}

function showError(message) {
  const el = messageTarget('cc-dialog-error', 'cc-page-error')
  if (!el) return
  el.textContent = message
  el.classList.remove('hidden')
}

function hideError() {
  document.querySelectorAll('.cc-page-error, .cc-dialog-error').forEach((el) => el.classList.add('hidden'))
}

/** 開彈窗時清掉上一次留在彈窗裡的訊息 @param {HTMLElement} dialog */
function clearDialogMessages(dialog) {
  dialog.querySelectorAll('.cc-dialog-error, .cc-dialog-status').forEach((el) => {
    el.textContent = ''
    el.classList.add('hidden')
  })
}

/**
 * @param {string} message
 * @param {{ page?: boolean }} [opts] page：供應商那一塊自己的狀態，一律寫在抽屜上
 */
function showStatus(message, { page = false } = {}) {
  const el = page ? document.getElementById('ccStatus') : messageTarget('cc-dialog-status', 'cc-page-status')
  if (!el) return
  el.textContent = message
  el.classList.toggle('hidden', !message)
}

/**
 * @param {string} tag
 * @param {string} className
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/**
 * 就地二次確認：第一次按變成待確認，3 秒內再按一次才真的執行。
 * @param {HTMLButtonElement} btn
 * @param {() => void} onConfirm
 */
function armDelete(btn, onConfirm) {
  if (armed?.btn === btn) {
    disarmDelete()
    onConfirm()
    return
  }
  disarmDelete()
  const title = btn.title
  btn.classList.add('is-armed')
  btn.textContent = '確定？'
  btn.title = '再按一次確認刪除'
  armed = { btn, title, timer: window.setTimeout(disarmDelete, DELETE_ARM_MS) }
}

/** 重畫清單前一定要先呼叫，否則計時器會對著已經不存在的節點跑 */
function disarmDelete() {
  if (!armed) return
  window.clearTimeout(armed.timer)
  armed.btn.classList.remove('is-armed')
  armed.btn.replaceChildren(icon('trash'))
  armed.btn.title = armed.title
  armed = null
}

/**
 * @param {'trash' | 'edit'} name
 * @param {string} title
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
function iconButton(name, title, onClick) {
  const btn = /** @type {HTMLButtonElement} */ (el('button', 'cc-icon-btn'))
  btn.append(icon(name))
  btn.type = 'button'
  btn.title = title
  btn.setAttribute('aria-label', title)
  btn.addEventListener('click', onClick)
  return btn
}

/**
 * @param {unknown} id
 * @returns {object | null}
 */
function presetById(id) {
  return catalog?.presets.find((preset) => preset.id === id) || null
}

// ===== 供應商 =====

/** 閘道狀態：跟著供應商自動開關，這裡只顯示。 */
async function reloadGateway() {
  try {
    gateway = await call(electronAPI.ccswitch.gatewayStatus(), '讀取閘道狀態失敗')
  } catch {
    return
  }
  const dot = document.getElementById('ccGatewayDot')
  if (dot) dot.className = `agy-dot ${gateway.running ? 'is-running' : 'is-stopped'}`
  const text = document.getElementById('ccGatewayText')
  if (!text) return
  // Codex／Grok 改走反向代理那筆（2026-12-07），閘道只剩 API 金鑰那幾家，不用再提示 CLI 登入
  text.textContent = gateway.running
    ? `執行中 · ${gateway.baseUrl}`
    : '未使用 · 切到要轉換格式的供應商時會自動開啟'
}

async function reloadProviders() {
  const data = await call(electronAPI.ccswitch.listProviders(), '讀取供應商清單失敗')
  // 列表要顯示「這一筆綁了誰」，所以帳號清單也要跟著更新
  await Promise.all([reloadAccounts(), fetchClaudeAccounts()])
  providers = Array.isArray(data?.providers) ? data.providers : []
  currentId = data?.currentId || ''
  activeId = data?.activeId || ''
  agyRunning = data?.agyRunning === true
  const pathEl = document.getElementById('ccLivePath')
  if (pathEl) {
    pathEl.textContent = data?.settingsExists
      ? `設定檔：${data.settingsPath}`
      : `設定檔尚未建立，第一次切換時會產生：${data?.settingsPath || ''}`
    pathEl.title = pathEl.textContent
  }
  renderProviders()
  await reloadGateway()
  // currentId 有值但 activeId 空＝設定檔被別的工具或使用者手改過；
  // 經閘道的家在閘道沒開時也比不上（App 剛開、閘道還在自動啟動），那要講真正的原因
  const current = providers.find((p) => p.id === currentId)
  showStatus(!currentId || activeId
    ? ''
    : current?.route === 'gateway' && !gateway?.running
      ? `「${current.name}」要經轉換閘道，但閘道沒在跑；再按一次「啟用」會自動開啟。`
      : 'settings.json 的 Base URL 與記錄不符（被其他工具改過？）。再按一次「啟用」會寫回。', { page: true })
  // 閘道狀態會影響「需要閘道」那個標記，拿到之後重畫一次
  renderProviders()
}

/** 網路掃描由 main 常駐更新；畫面只讀最新清單，不改正在填的表單。 */
async function refreshModelSnapshot() {
  if (document.hidden || !document.getElementById('quotaDrawerProviders')?.checkVisibility()) return
  try {
    const result = await electronAPI.ccswitch.listProviders()
    if (!result?.ok || !Array.isArray(result.data?.providers)) return
    const latest = new Map(result.data.providers.map((item) => [item.id, item.availableModels]))
    const previous = providers.find((item) => item.id === editingProviderId)?.availableModels
    providers = providers.map((item) => latest.has(item.id) ? { ...item, availableModels: latest.get(item.id) } : item)
    const models = providers.find((item) => item.id === editingProviderId)?.availableModels
    if (document.getElementById('ccProviderDialog')?.open && JSON.stringify(previous) !== JSON.stringify(models)) {
      rebuildModelSelects(models)
    }
  } catch {
    // 網路失敗保留上次成功清單；手動掃描會顯示原因。
  }
}

/** 額度條上那顆「供應商」按鈕：目前用哪家、閘道有沒有在跑 */
function paintProviderChip() {
  const name = document.getElementById('quotaProviderName')
  // 跟清單上的「使用中」同一個判準（settings.json 實際指向的那家）
  if (name) name.textContent = providers.find((p) => p.id === (activeId || currentId))?.name || '未設定'
  const dot = document.getElementById('quotaGatewayDot')
  if (dot) {
    dot.className = `agy-dot ${gateway?.running ? 'is-running' : 'is-stopped'}`
    dot.title = gateway?.running ? '轉換閘道執行中' : ''
  }
}

function renderProviders() {
  paintProviderChip()
  const list = document.getElementById('ccProviderList')
  if (!list) return
  disarmDelete()
  list.replaceChildren()

  // 次序就是 store 的陣列順序（拖曳會寫回去），「＋」固定收在最後
  for (const item of providers) list.append(providerTile(item))
  list.append(addTile())
}

/** 拖曳排序：跟額度儀錶板同一套（跟手 overlay ＋ 鬼影，放開才改 DOM） */
const tileReorder = createGridReorder({
  getList: () => document.getElementById('ccProviderList'),
  itemSelector: '.cc-tile:not(.is-add)',
  ignoreSelector: 'button, input, a',
  overlayHostClass: 'cc-drag-host',
  onCommit: (ids) => {
    if (!ids.length) return
    // 本地先跟上，避免下一次 render 用舊順序把畫面彈回去
    providers = ids.map((id) => providers.find((item) => item.id === id)).filter(Boolean)
    void call(electronAPI.ccswitch.reorderProviders(ids), '儲存供應商順序失敗')
  }
})

/**
 * 這一筆的第二行：走哪條路、憑證從哪來。兩件事都是使用者按下去之前想知道的，
 * 而且**不能只靠 hover 才顯示**（hover 在觸控裝置上不存在）。
 * @param {object} item
 * @param {object | null} preset
 * @returns {{ text: string, warn: boolean }}
 */
function tileMeta(item, preset) {
  if (preset?.auth === 'none') {
    const current = claudeAccounts.find((acct) => acct.active)
    return { text: current ? [current.email, current.planName].filter(Boolean).join(' · ') : '原本的登入', warn: false }
  }
  if (preset?.auth === 'agy') return { text: agyRunning ? '本機反代' : '本機反代 · 未啟動', warn: false }
  // 路由是 main 算好的（自訂那筆看協議，內建看表），renderer 不自己推；直連一定是 Messages，不用再講
  const route = item.route === 'gateway' ? `閘道 · ${SHORT_FORMATS[item.apiFormat] || item.apiFormat}` : '直連'
  const auth = preset?.auth === 'cli'
    ? (item.oauthAccountId ? '已登入' : 'CLI 憑證')
    : item.hasKey ? `金鑰 ····${item.keyTail}` : '缺金鑰'
  const warn = preset?.auth === 'key' && !item.hasKey
  // 宣告了 1M 就講出來——不然開了之後在卡片上完全看不出來，只能一筆一筆點進去看
  const oneM = item.context1m ? ' · 1M' : ''
  return { text: `${route} · ${auth}${oneM}`, warn }
}

/** 卡片上的上游格式短名 */
const SHORT_FORMATS = Object.freeze({ anthropic: 'Messages', openai_chat: 'Chat', openai_responses: 'Responses' })

/**
 * 一張供應商 tile：上面是名稱與狀態，底下一列**常駐**的「啟用／編輯」兩顆實體按鈕
 * （再加一顆刪除，只在刪得掉時出現）。
 *
 * 以前整片卡片是切換鈕、編輯只在 hover 時浮出來——點哪裡會發生什麼事看不出來，
 * 而且觸控裝置根本沒有 hover。現在兩個動作各自有自己的按鈕與可見標籤。
 * @param {object} item
 * @returns {HTMLElement}
 */
function providerTile(item) {
  const preset = presetById(item.presetId)
  const isActive = item.id === activeId
  const tile = el('div', 'cc-tile')
  tile.setAttribute('role', 'listitem')
  tile.dataset.id = item.id
  if (isActive) tile.classList.add('is-active')
  tile.tabIndex = 0
  tile.addEventListener('pointerdown', tileReorder.onPointerDown)
  tile.addEventListener('keydown', tileReorder.onKeydown)

  const body = el('div', 'cc-tile-body')
  const head = el('div', 'cc-tile-head')
  head.append(el('span', 'cc-tile-name', item.name))
  if (isActive) head.append(el('span', 'cc-badge is-active', '使用中'))
  body.append(head)
  const meta = tileMeta(item, preset)
  body.append(el('span', `cc-tile-meta${meta.warn ? ' is-warn' : ''}`, meta.text))
  tile.append(body)
  const accountList = preset?.auth === 'none' ? claudeAccountList() : null
  if (accountList) {
    tile.classList.add('is-wide')
    tile.append(accountList)
  }

  const actions = el('div', 'cc-tile-actions')
  const missingKey = preset?.auth === 'key' && !item.hasKey
  // 使用中的那張不放按鈕：一顆按不下去的灰色「使用中」只是重複右上角的徽章
  if (!isActive) {
    const use = /** @type {HTMLButtonElement} */ (
      el('button', 'btn btn-sm btn-primary cc-tile-switch', '啟用')
    )
    use.type = 'button'
    use.setAttribute('aria-label', `啟用 ${item.name}`)
    use.title = missingKey ? '還沒填金鑰，按了會先帶你去填' : `切換到 ${item.name}`
    use.addEventListener('click', () => {
      // 缺金鑰的直接帶去填，不要送 IPC 再吃一次 MISSING_API_KEY
      if (missingKey) {
        openProviderDialog(item.id, { activateOnSave: true })
        field('ccKeyInput').focus()
        return
      }
      void activateProvider(item.id)
    })
    actions.append(use)
  }

  if (preset?.auth !== 'none') {
    const test = /** @type {HTMLButtonElement} */ (el('button', 'btn btn-secondary btn-sm cc-tile-test', '測試'))
    test.type = 'button'
    test.setAttribute('aria-label', `測試 ${item.name} 上游`)
    test.title = `用${API_FORMAT_LABELS[item.apiFormat]?.label || '上游格式'}測試上游`
    test.addEventListener('click', () => void testProvider(item.id, test))
    actions.append(test)
  }

  // 官方訂閱沒有端點／金鑰可改，只放「＋ 帳號」
  if (preset?.auth === 'none') actions.append(claudeLoginButton())
  else {
    const edit = /** @type {HTMLButtonElement} */ (el('button', 'btn btn-secondary btn-sm cc-tile-edit', '編輯'))
    edit.type = 'button'
    edit.setAttribute('aria-label', `編輯 ${item.name}`)
    edit.addEventListener('click', () => openProviderDialog(item.id))
    actions.append(edit)
  }

  // 內建那幾家刪到剩最後一筆會被 main 擋（守衛在 main）；UI 只在「刪得掉」時放鈕：
  // 自訂一律可刪，內建要同一家有第二筆（舊資料會有）才出現
  const deletable = item.presetId === 'custom' ||
    providers.filter((entry) => entry.presetId === item.presetId).length > 1
  // 使用中的不能刪：刪了 settings.json 還留著它的端點與金鑰，畫面卻沒有任何一家是「使用中」
  if (deletable && !isActive) {
    const delBtn = iconButton('trash', `刪除 ${item.name}`, () => armDelete(delBtn, () => void deleteProvider(item.id)))
    actions.append(delBtn)
  }
  tile.append(actions)
  return tile
}

/** 「＋」那一格：唯一的新增入口，新增的都是自訂供應商 */
function addTile() {
  const tile = el('div', 'cc-tile is-add')
  tile.setAttribute('role', 'listitem')
  const main = /** @type {HTMLButtonElement} */ (el('button', 'cc-tile-main', '＋ 新增供應商'))
  main.type = 'button'
  main.title = '新增自訂供應商'
  main.setAttribute('aria-label', '新增自訂供應商')
  main.addEventListener('click', () => openProviderDialog())
  tile.append(main)
  return tile
}

/**
 * @param {string} id
 */
async function activateProvider(id) {
  try {
    const item = providers.find((entry) => entry.id === id)
    const official = presetById(item?.presetId)?.auth === 'none'
    await call(electronAPI.ccswitch.activateProvider(id), '切換供應商失敗')
    await reloadProviders()
    showStatus((official
      ? '已回到官方登入'
      : item?.route === 'gateway'
        ? '已寫入 settings.json，轉換閘道已自動開啟'
        : '已寫入 settings.json') + '；開著的 Claude Code 要重開才生效')
  } catch {
    // call() 已經顯示訊息
  }
}

// ===== Claude 官方訂閱多帳號（main：usage/claude-accounts.js） =====

/** 只抓資料；畫面跟著供應商清單一起畫（帳號長在「Claude 官方訂閱」那張卡裡） */
async function fetchClaudeAccounts() {
  try {
    claudeAccounts = await call(electronAPI.usage.claudeAccounts(), '讀取官方訂閱帳號失敗')
  } catch {
    // call() 已經顯示訊息；沿用上次的清單
  }
}

async function reloadClaudeAccounts() {
  await fetchClaudeAccounts()
  renderProviders()
}

/**
 * 官方訂閱卡裡的帳號清單：存了兩個以上才列（只有一個時卡片第二行已經寫著是誰）。
 * @returns {HTMLElement | null}
 */
function claudeAccountList() {
  if (claudeAccounts.length < 2) return null
  const list = el('div', 'cc-acct-list')
  list.setAttribute('role', 'list')
  list.setAttribute('aria-label', '官方訂閱帳號')
  for (const acct of claudeAccounts) list.append(claudeAccountRow(acct))
  return list
}

/** @param {{ id: string, email: string, orgName: string, planName: string, active: boolean }} acct */
function claudeAccountRow(acct) {
  const row = el('div', `cc-acct-row${acct.active ? ' is-current' : ''}`)
  row.setAttribute('role', 'listitem')
  const email = el('span', 'cc-acct-email', acct.email || '（沒有 email）')
  email.title = [acct.email, acct.orgName].filter(Boolean).join(' · ')
  row.append(email, el('span', 'cc-acct-plan', acct.planName.replace(/^Claude /, '')))
  if (acct.active) {
    row.append(el('span', 'cc-badge', '目前帳號'))
    return row
  }
  const use = /** @type {HTMLButtonElement} */ (el('button', 'btn btn-sm btn-secondary cc-acct-switch', '切換'))
  use.type = 'button'
  use.setAttribute('aria-label', `切換到 ${acct.email}`)
  use.addEventListener('click', () => void switchClaudeAccount(acct, use))
  const delBtn = iconButton('trash', `移除 ${acct.email}`, () => armDelete(delBtn, () => void removeClaudeAccount(acct.id)))
  row.append(use, delBtn)
  return row
}

/** 官方訂閱卡按鈕列上那顆：登入另一個帳號；登入中變成「取消」 */
function claudeLoginButton() {
  const btn = /** @type {HTMLButtonElement} */ (el('button', 'btn btn-secondary btn-sm cc-tile-login',
    claudeLoginBusy ? '取消登入' : '＋ 帳號'))
  btn.type = 'button'
  btn.title = claudeLoginBusy
    ? '瀏覽器登入中；按這裡取消'
    : '在瀏覽器登入另一個 Claude 帳號（不影響目前的登入）；終端機登入過的帳號也會自動記下'
  btn.setAttribute('aria-label', claudeLoginBusy ? '取消登入 Claude 帳號' : '登入另一個 Claude 帳號')
  btn.addEventListener('click', () => {
    if (claudeLoginBusy) void electronAPI.usage.claudeLoginCancel()
    else void loginClaudeAccount()
  })
  return btn
}

/**
 * 切帳號；正在用第三方供應商的話一起切回官方訂閱（不然換了帳號也用不到）。
 * @param {{ id: string, email: string }} acct
 * @param {HTMLButtonElement} btn
 */
async function switchClaudeAccount(acct, btn) {
  btn.disabled = true
  btn.textContent = '切換中…'
  try {
    const { state } = await call(electronAPI.usage.claudeSwitch(acct.id), '切換帳號失敗')
    void import('./quota-bar.js').then((mod) => mod.applyQuotaState(state))
    const official = providers.find((item) => presetById(item.presetId)?.auth === 'none')
    const backToOfficial = Boolean(official) && official.id !== activeId
    if (backToOfficial) await call(electronAPI.ccswitch.activateProvider(official.id), '切回官方訂閱失敗')
    await reloadProviders()
    showStatus(`已切換到 ${acct.email}${backToOfficial ? '，並切回官方訂閱' : ''}；新開的 Claude Code 就會用這個帳號，開著的建議重開`)
  } catch {
    // call() 已經顯示訊息
  } finally {
    await reloadClaudeAccounts()
  }
}

/** @param {string} id */
async function removeClaudeAccount(id) {
  try {
    await call(electronAPI.usage.claudeRemove(id), '移除帳號失敗')
  } catch {
    // call() 已經顯示訊息
  }
  await reloadClaudeAccounts()
}

/** 在隔離的設定資料夾跑官方 `claude auth login`；目前使用中的登入不受影響 */
async function loginClaudeAccount() {
  if (claudeLoginBusy) return
  claudeLoginBusy = true
  renderProviders()
  showStatus('已開啟瀏覽器：登入要加入的帳號即可，目前使用中的登入不受影響')
  try {
    const acct = await call(electronAPI.usage.claudeLogin(), '登入失敗')
    showStatus(`已加入 ${acct.email}，按「切換」就能改用它`)
  } catch {
    showStatus('')
  } finally {
    claudeLoginBusy = false
    await reloadClaudeAccounts()
  }
}

/**
 * 測試已儲存的供應商；只顯示 HTTP 狀態與自家固定摘要，不顯示上游 response body。
 * @param {string} id
 * @param {HTMLButtonElement} btn
 */
async function testProvider(id, btn) {
  const item = providers.find((entry) => entry.id === id)
  const original = btn.textContent
  btn.disabled = true
  btn.textContent = '測試中…'
  try {
    const result = await call(electronAPI.ccswitch.testProvider(id), '測試上游失敗')
    const format = API_FORMAT_LABELS[result?.format]?.label || result?.format || '未知格式'
    if (result?.responded) {
      const state = result.ok ? '連線成功' : (result.error || `已回應 HTTP ${result.status}`)
      showStatus(`${item?.name || '供應商'}：${state} · ${format} · ${result.url || ''}`)
    } else {
      showStatus(`${item?.name || '供應商'}：${result?.error || '沒有收到回應'}`)
    }
  } catch {
    // call() 已經顯示訊息
  } finally {
    btn.disabled = false
    btn.textContent = original
  }
}

/**
 * @param {string} id
 */
async function deleteProvider(id) {
  try {
    await call(electronAPI.ccswitch.deleteProvider(id), '刪除供應商失敗')
    await reloadProviders()
  } catch {
    // call() 已經顯示訊息
  }
}

// ===== 供應商彈窗 =====

/**
 * @param {string} [id] 空＝新增（新增的都是自訂供應商）
 */
function openProviderDialog(id = '', { activateOnSave = false } = {}) {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccProviderDialog'))
  if (!dialog || !catalog) return
  editingProviderId = id
  providerDialogGeneration++
  // 編輯使用中那家（或從「啟用」被帶來填金鑰）存檔後要再套用一次，不然 settings.json 還是舊的
  applyOnSave = activateOnSave || (id !== '' && id === activeId)
  clearDialogMessages(dialog)
  document.getElementById('ccScanHint').textContent = ''
  document.getElementById('ccProviderCancelBtn').textContent = '取消'
  const item = id ? providers.find((entry) => entry.id === id) : null
  const nameInput = /** @type {HTMLInputElement} */ (document.getElementById('ccNameInput'))
  const keyInput = /** @type {HTMLInputElement} */ (document.getElementById('ccKeyInput'))

  document.getElementById('ccProviderDialogTitle').textContent = item ? '編輯供應商' : '新增自訂供應商'

  nameInput.value = item?.name || ''
  keyInput.value = ''
  field('ccBaseUrlInput').value = item?.baseUrl || ''
  // 每次開都歸位：不重設的話上一次編輯留下的協議會被新的一筆沿用。
  // 一定要先把選項建好——空的 select 設 value 是沒有作用的。
  ensureApiFormatOptions().value = item?.apiFormat || dialogPreset()?.apiFormat || 'anthropic'
  for (const cell of MODEL_FIELDS) field(cell.input).value = item?.[cell.key] || ''
  context1mCheck().checked = item?.context1m === true
  rebuildModelSelects(null)
  // 上一次沒關乾淨的登入輪詢會對著已經換掉的欄位跑
  stopLoginPoll()
  showLoginWait(false)
  const accountSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccAccountSelect'))
  accountSelect.value = item?.oauthAccountId || ''
  syncProviderDialogFields()
  // 進階設定平常收著；自訂一定要選上游格式，所以自訂打開
  ;/** @type {HTMLDetailsElement} */ (document.getElementById('ccAdvanced')).open = dialogPreset()?.id === 'custom'
  // 使用中那筆存檔本來就會重新套用；官方訂閱沒東西可存
  document.getElementById('ccProviderSaveUseBtn')?.classList.toggle('hidden',
    applyOnSave || dialogPreset()?.auth === 'none')
  dialog.showModal()
  syncCustomSelects()
  void reloadAccounts().then(() => {
    const flow = oauthFlowFor(dialogPreset())
    if (!flow) return
    renderAccounts(flow)
    accountSelect.value = item?.oauthAccountId || ''
    syncCustomSelects()
  })
}

/** 「宣告支援 1M 上下文」那顆勾（進階設定裡） */
function context1mCheck() {
  return /** @type {HTMLInputElement} */ (document.getElementById('ccContext1mCheck'))
}

/** 這次彈窗的對象走哪家 preset（新增＝自訂）。preset 一律由 main 的表決定 */
function dialogPreset() {
  const item = editingProviderId ? providers.find((entry) => entry.id === editingProviderId) : null
  return presetById(item ? item.presetId : 'custom')
}

/** 三種格式的說明；`route` 是選了上游格式之後這一筆會怎麼走 */
const API_FORMAT_LABELS = Object.freeze({
  anthropic: { label: 'Anthropic Messages（直連）', route: 'direct' },
  openai_chat: { label: 'OpenAI Chat Completions', route: 'gateway' },
  openai_responses: { label: 'OpenAI Responses', route: 'gateway' }
})

/** 三個等級的模型欄位：各一格可搜尋的輸入框（`model-combo.js`） */
const MODEL_FIELDS = Object.freeze([
  { input: 'ccOpusInput', key: 'opusModel' },
  { input: 'ccSonnetInput', key: 'sonnetModel' },
  { input: 'ccHaikuInput', key: 'haikuModel' }
])

/** 留空時的提示：有預設就直接顯示那顆模型 id，沒有（AGY、自訂）＝交給上游決定 */
const AUTO_MODEL_LABEL = '自動'

/** 目前這筆的模型清單（已依 AI lab 分組、由新到舊），三格共用 */
/** @type {{ label: string, models: string[] }[]} */
let modelGroups = []
/** @type {Array<{ close: () => void, refresh: () => void }>} */
let modelCombos = []

/**
 * 換這筆的模型清單（打開彈窗、掃描完、背景更新）。輸入框的值不動：
 * 清單外的舊設定照樣留著，使用者自己決定要不要換。
 * @param {string[] | null} models
 */
function rebuildModelSelects(models) {
  const item = editingProviderId ? providers.find((entry) => entry.id === editingProviderId) : null
  const available = Array.isArray(models) ? models : item?.availableModels
  modelGroups = Array.isArray(available) ? groupCcModels(available) : []
  for (const combo of modelCombos) combo.refresh()
}

/**
 * @param {string} id
 * @returns {HTMLInputElement}
 */
function field(id) {
  return /** @type {HTMLInputElement} */ (document.getElementById(id))
}

/**
 * 格式下拉的選項是固定的，建一次就好。回傳那顆 select 讓呼叫端直接設 value——
 * 選項還沒建之前設 value 是靜默失效的。
 * @param {string} id
 * @returns {HTMLSelectElement}
 */
function ensureApiFormatOptions() {
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('ccApiFormatSelect'))
  if (select.options.length) return select
  for (const key of catalog?.apiFormats || []) {
    const option = document.createElement('option')
    option.value = key
    option.textContent = API_FORMAT_LABELS[key]?.label || key
    select.append(option)
  }
  return select
}

/** 依這次編輯的對象決定顯示哪些欄位、以及各欄的預設值提示 */
function syncProviderDialogFields() {
  const item = editingProviderId ? providers.find((entry) => entry.id === editingProviderId) : null
  const preset = dialogPreset()
  const isCustom = preset?.id === 'custom'
  // 官方訂閱那筆沒有上游可言（切過去＝把我們寫的 env 清掉），端點與模型兩組都收起來
  const isOfficial = preset?.auth === 'none'
  const keyInput = field('ccKeyInput')
  const baseUrlInput = field('ccBaseUrlInput')
  const authSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccAuthFieldSelect'))
  const formatSelect = ensureApiFormatOptions()

  // 官方訂閱沒有要測的上游；其餘內建與 custom 都能自己選上游格式。
  document.getElementById('ccApiFormatGroup')?.classList.toggle('hidden', isOfficial || preset?.auth === 'agy')
  const apiFormat = formatSelect.value || preset?.apiFormat || 'anthropic'
  const isGateway = API_FORMAT_LABELS[apiFormat]?.route === 'gateway'
  document.getElementById('ccApiFormatHint').textContent = isGateway
    ? `${API_FORMAT_LABELS[apiFormat]?.label || apiFormat} → 經本機轉換閘道（切換時自動開啟）。`
    : `${API_FORMAT_LABELS[apiFormat]?.label || apiFormat} → 不經閘道，Claude Code 直連。`

  document.getElementById('ccProviderDialogDesc').textContent = preset?.hint || ''

  // **內建預設一律不顯示端點**：那幾個位址是實測查證過的事實（走閘道的更是在閘道固定表裡，
  // 還帶專屬標頭），多一個輸入格只多一種「填錯了但看不出來」的失敗方式。
  // 自訂則是相反——它沒有預設端點，一定要填。
  document.getElementById('ccBaseUrlGroup')?.classList.toggle('hidden', !isCustom)
  document.getElementById('ccModelGroup')?.classList.toggle('hidden', isOfficial)
  baseUrlInput.placeholder = isCustom ? 'https://…（必填）' : ''
  // 兩種協議接在後面的路徑不一樣，講錯的話使用者會多填或少填一段 /v1
  document.getElementById('ccBaseUrlHint').textContent = !isCustom
    ? ''
    : isGateway
      ? '填到 /v1 為止（例：https://api.example.com/v1），後面的 /chat/completions 會自己接。只收 http(s)。'
      : '填 /v1/messages 前面那一段（例：https://api.example.com/anthropic），/v1/messages 由 Claude Code 自己接。只收 http(s)。'

  document.getElementById('ccKeyGroup')?.classList.toggle('hidden', preset?.auth !== 'key')
  keyInput.placeholder = item?.hasKey ? '已儲存，留空表示不變更' : ''
  document.getElementById('ccKeyHint').textContent = isGateway
    ? '金鑰由本機閘道使用，不進 settings.json。'
    : '金鑰要寫進哪個環境變數；填錯會靜默 401。'

  // 閘道路由的金鑰不進 settings.json，選寫哪個 env 鍵沒有意義。
  // 要收的是 custom-select 包出來的外層，藏原生 select 只會留下一顆孤兒觸發鈕。
  ;(authSelect.closest('.custom-select') || authSelect).classList.toggle('hidden', isGateway)
  authSelect.replaceChildren()
  for (const name of catalog?.authFields || []) {
    const option = document.createElement('option')
    option.value = name
    // 只顯示去掉 ANTHROPIC_ 前綴的部分，不然這一格會被截字（完整名稱在下面那行提示）
    const short = name.replace(/^ANTHROPIC_/, '')
    option.textContent = name === preset?.keyField ? `${short}（預設）` : short
    authSelect.append(option)
  }
  authSelect.value = item?.authField || preset?.keyField || ''

  // 走 CLI 憑證那兩家改成顯示登入區：可以在這裡直接登入，也可以沿用終端機 CLI 的憑證
  const flow = oauthFlowFor(preset)
  document.getElementById('ccOauthGroup')?.classList.toggle('hidden', !flow)
  if (flow) renderAccounts(flow)

  for (const cell of MODEL_FIELDS) {
    field(cell.input).placeholder = preset?.defaults?.[cell.key] || AUTO_MODEL_LABEL
  }
  field('ccNameInput').placeholder = preset?.name || ''
}

// ===== OAuth 登入 =====

/**
 * 這個預設支援在本 App 直接登入嗎？
 * @param {object | null} preset
 * @returns {object | null}
 */
function oauthFlowFor(preset) {
  if (!preset || preset.auth !== 'cli') return null
  return (catalog?.oauthFlows || []).find((flow) => flow.key === preset.id) || null
}

async function reloadAccounts() {
  try {
    accounts = await call(electronAPI.ccswitch.listAccounts(), '讀取登入帳號失敗')
  } catch {
    accounts = []
  }
}

/**
 * 帳號下拉 ＋ 下面那份可刪除的清單。
 * @param {object} flow
 */
function renderAccounts(flow) {
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('ccAccountSelect'))
  const list = document.getElementById('ccAccountList')
  const item = editingProviderId ? providers.find((entry) => entry.id === editingProviderId) : null
  const mine = accounts.filter((account) => account.provider === flow.key)
  const previous = select.value || item?.oauthAccountId || ''

  select.replaceChildren()
  const fallback = document.createElement('option')
  fallback.value = ''
  // 沒有自己的帳號時也留這一項：只裝 CLI 不在這裡登入本來就是合法用法
  fallback.textContent = '使用已登入的 CLI 憑證'
  select.append(fallback)
  for (const account of mine) {
    const option = document.createElement('option')
    option.value = account.id
    option.textContent = account.expired ? `${account.label}（需要續期）` : account.label
    select.append(option)
  }
  select.value = mine.some((account) => account.id === previous) ? previous : ''

  list.replaceChildren()
  for (const account of mine) {
    const row = el('div', 'cc-account-row')
    row.setAttribute('role', 'listitem')
    row.dataset.id = account.id
    row.append(el('span', 'cc-account-name', account.label))
    const delBtn = iconButton('trash', '移除這個登入帳號', () => armDelete(delBtn, () => void dropAccount(flow, account.id)))
    row.append(delBtn)
    list.append(row)
  }
  list.classList.toggle('hidden', mine.length === 0)

  document.getElementById('ccOauthHint').textContent = mine.length
    ? '切換時用這個帳號。'
    : `還沒登入過。按「登入」用 ${flow.label} 官方流程；不登就沿用 CLI 憑證。`
}

/**
 * @param {object} flow
 * @param {string} accountId
 */
async function dropAccount(flow, accountId) {
  try {
    await call(electronAPI.ccswitch.removeAccount(accountId), '移除登入帳號失敗')
    await reloadAccounts()
    renderAccounts(flow)
  } catch {
    // call() 已經顯示訊息
  }
}

/** 收掉輪詢；開新流程、關彈窗、離開頁面都要叫 */
function stopLoginPoll() {
  if (loginTimer) window.clearInterval(loginTimer)
  loginTimer = 0
  loginSeq += 1
}

/**
 * @param {boolean} on
 */
function showLoginWait(on) {
  document.getElementById('ccOauthWait')?.classList.toggle('hidden', !on)
}

async function startLogin() {
  const flow = oauthFlowFor(dialogPreset())
  if (!flow) return

  stopLoginPoll()
  const seq = loginSeq
  loginProvider = flow.key
  const step = document.getElementById('ccOauthStep')
  const code = document.getElementById('ccOauthCode')
  step.textContent = '正在開始登入…'
  code.classList.add('hidden')
  showLoginWait(true)

  let started
  try {
    started = await call(electronAPI.ccswitch.beginLogin(flow.key), '開始登入失敗')
  } catch {
    if (seq === loginSeq) showLoginWait(false)
    return
  }
  if (seq !== loginSeq) return

  if (started.kind === 'device') {
    step.textContent = `瀏覽器已開啟 ${started.verificationUri || 'xAI 登入頁'}，請在上面輸入這組驗證碼：`
    code.textContent = started.userCode
    code.classList.remove('hidden')
  } else {
    step.textContent = '瀏覽器已開啟 ChatGPT 登入頁，登入完成後這裡會自動更新。'
    code.classList.add('hidden')
  }

  loginTimer = window.setInterval(() => void pollLogin(flow, seq), 1500)
}

/**
 * @param {object} flow
 * @param {number} seq 開始這條輪詢時的 loginSeq
 */
async function pollLogin(flow, seq) {
  let state
  try {
    state = await call(electronAPI.ccswitch.loginStatus(flow.key), '查詢登入狀態失敗')
  } catch {
    if (seq !== loginSeq) return
    stopLoginPoll()
    showLoginWait(false)
    return
  }
  if (state.status === 'waiting' || state.status === 'starting') return
  if (seq !== loginSeq) return

  stopLoginPoll()
  if (state.status === 'done') {
    showLoginWait(false)
    await reloadAccounts()
    renderAccounts(flow)
    const select = /** @type {HTMLSelectElement} */ (document.getElementById('ccAccountSelect'))
    // 剛登進來的那個直接選起來，不要再讓使用者自己去下拉找
    const fresh = accounts.filter((account) => account.provider === flow.key).at(-1)
    if (fresh) {
      select.value = fresh.id
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
    showStatus(`已登入 ${state.accountLabel || flow.label}，記得按「儲存」綁定`)
    return
  }
  document.getElementById('ccOauthStep').textContent = state.message || '登入失敗，請再試一次。'
  document.getElementById('ccOauthCode')?.classList.add('hidden')
}

async function cancelLogin() {
  stopLoginPoll()
  showLoginWait(false)
  if (!loginProvider) return
  try {
    await electronAPI.ccswitch.cancelLogin(loginProvider)
  } catch {
    // 取消失敗不影響使用者，流程自己也會逾時
  }
}

/**
 * 把表單寫進 store（新增＝create、編輯＝update），回那一筆的 id；失敗回空字串。
 * 「從 API 載入模型」也走這裡先落地——main 只認 store 裡的，不收畫面上的草稿。
 * @returns {Promise<string>}
 */
async function persistProvider() {
  const authSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccAuthFieldSelect'))
  const accountSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccAccountSelect'))
  const formatSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccApiFormatSelect'))
  /** @type {Record<string, string | boolean>} */
  const payload = {
    name: field('ccNameInput').value,
    baseUrl: field('ccBaseUrlInput').value,
    apiFormat: formatSelect.value,
    authField: authSelect.value,
    oauthAccountId: accountSelect.value,
    context1m: context1mCheck().checked
  }
  for (const cell of MODEL_FIELDS) payload[cell.key] = field(cell.input).value.trim()
  const apiKey = field('ccKeyInput').value

  // 自訂沒有預設端點，空著存下去只會在「切換」時才報錯，離填錯的地方太遠
  const editing = editingProviderId ? providers.find((entry) => entry.id === editingProviderId) : null
  const presetId = editing ? editing.presetId : 'custom'
  if (presetId === 'custom' && !String(payload.baseUrl).trim()) {
    showStatus('自訂供應商要先填 Base URL')
    field('ccBaseUrlInput').focus()
    return ''
  }
  // main 對不是 http(s) 的網址會安靜存成空字串，要在這裡就講
  if (presetId === 'custom' && !/^https?:\/\/\S/i.test(String(payload.baseUrl).trim())) {
    showStatus('Base URL 要以 http:// 或 https:// 開頭')
    field('ccBaseUrlInput').focus()
    return ''
  }

  try {
    if (editingProviderId) {
      // 金鑰留空＝不變更（畫面上本來就看不到完整金鑰，不能拿空字串去覆蓋）
      if (apiKey) payload.apiKey = apiKey
      await call(electronAPI.ccswitch.updateProvider(editingProviderId, payload), '儲存供應商失敗')
      return editingProviderId
    }
    const created = await call(
      electronAPI.ccswitch.createProvider({ ...payload, presetId, apiKey }),
      '新增供應商失敗'
    )
    return created?.id || ''
  } catch {
    // call() 已經顯示訊息
    return ''
  }
}

/** @param {{ activate?: boolean }} [opts] activate：「儲存並啟用」 */
async function saveProvider({ activate = false } = {}) {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccProviderDialog'))
  const id = await persistProvider()
  if (!id) return
  dialog.close()
  if (applyOnSave || activate) await activateProvider(id)
  else await reloadProviders()
}

/**
 * 「從 API 載入模型」：先落地再掃（編輯＝update、新增＝create 之後接著掃那一筆）。
 * 掃描結果填滿四個下拉；失敗把原因講在 hint，彈窗不關。
 */
async function loadModels() {
  const generation = providerDialogGeneration
  const btn = /** @type {HTMLButtonElement} */ (document.getElementById('ccScanModelsBtn'))
  const hint = document.getElementById('ccScanHint')
  if (!btn || !hint) return
  const preset = dialogPreset()
  if (preset?.id === 'custom' && !field('ccBaseUrlInput').value.trim()) {
    hint.textContent = '自訂供應商要先填 Base URL 才掃得到模型。'
    field('ccBaseUrlInput').focus()
    return
  }
  btn.disabled = true
  const label = btn.textContent
  btn.textContent = '載入中…'
  try {
    const id = await persistProvider()
    if (!id) return
    // 新增模式落地之後，接下來的掃描與儲存都對著這一筆
    editingProviderId = id
    document.getElementById('ccProviderDialogTitle').textContent = '編輯供應商'
    // 已經先存檔了，「取消」撤不回，按鈕別再叫取消
    document.getElementById('ccProviderCancelBtn').textContent = '關閉'
    await reloadProviders()
    const result = await electronAPI.ccswitch.scanModels(id)
    const scan = result?.ok ? result.data : null
    if (generation !== providerDialogGeneration || id !== editingProviderId || !document.getElementById('ccProviderDialog')?.open) return
    if (scan?.ok) {
      providers = providers.map((item) => item.id === id ? { ...item, availableModels: scan.models } : item)
      rebuildModelSelects(scan.models)
      hint.textContent = `已先儲存並載入 ${scan.models.length} 個模型。點模型欄位挑選或打字搜尋。`
    } else {
      hint.textContent = `已先儲存；${scan?.error || '掃描失敗，改用手動輸入。'}`
    }
  } finally {
    btn.disabled = false
    btn.textContent = label
  }
}

// ===== MCP（五家） =====

async function reloadMcp() {
  try {
    if (!mcpHomeList.length) mcpHomeList = await call(electronAPI.ccswitch.mcpHomes(), '讀取 MCP 家目錄失敗')
    // .agents 只是共用 skills 資料夾，沒有 MCP 設定檔：整塊 MCP 收起來
    const supported = mcpHomeList.some((row) => row.id === home)
    if (!supported) return setTab('mcp', { supported })
    const asked = home
    const data = await call(electronAPI.ccswitch.listMcp(asked), '讀取 MCP 清單失敗')
    if (asked !== home) return // 等待期間已切到別家，這份作廢
    mcpServers = Array.isArray(data?.servers) ? data.servers : []
    const pathEl = document.getElementById('ccMcpPath')
    if (pathEl) pathEl.textContent = `設定檔：${data?.path || ''}`
    renderMcp()
  } catch {
    // call() 已經顯示訊息
  }
}

function renderMcp() {
  disarmDelete()
  document.getElementById('ccMcpEmpty').classList.toggle('hidden', mcpServers.length > 0)
  document.getElementById('ccMcpList').replaceChildren(...mcpServers.map(mcpRow))
  setTab('mcp', { count: mcpServers.length })
}

function mcpRow(item) {
  const spec = item.spec || {}
  const delBtn = iconButton('trash', '刪除', () => armDelete(delBtn, () => void deleteMcp(item.id)))
  const { row, main, actions } = itemRow({
    id: item.id,
    name: item.id,
    badges: [spec.type || 'stdio'],
    sub: spec.url || [spec.command, ...(Array.isArray(spec.args) ? spec.args : [])].join(' '),
    enabled: item.enabled,
    actions: [iconButton('edit', '編輯', () => openMcpDialog(item.id)), delBtn],
    onToggle: (enabled) => toggleMcp(item.id, enabled)
  })
  mountMcpCheck(main, actions, home, item.id)
  return row
}

/** 各家 CLI 只在啟動時讀一次 MCP 設定（跟切供應商同一句提醒） */
const MCP_RESTART_NOTE = '已寫入設定檔；各家 CLI 只在啟動時讀一次，重開才會載入'

/** @param {string} id @param {boolean} enabled @returns {Promise<boolean>} 有沒有成功 */
async function toggleMcp(id, enabled) {
  try {
    await call(electronAPI.ccswitch.toggleMcp(home, id, enabled), '切換 MCP 狀態失敗')
    forgetMcpCheck(home, id)
    await reloadMcp()
    showStatus(MCP_RESTART_NOTE)
    return true
  } catch {
    return false // call() 已經顯示訊息
  }
}

/**
 * @param {string} id
 */
async function deleteMcp(id) {
  try {
    await call(electronAPI.ccswitch.deleteMcp(home, id), '刪除 MCP 伺服器失敗')
    forgetMcpCheck(home, id)
    await reloadMcp()
    showStatus(MCP_RESTART_NOTE)
  } catch {
    // call() 已經顯示訊息
  }
}

/**
 * @param {string} [id] 空＝新增
 */
function openMcpDialog(id = '') {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccMcpDialog'))
  if (!dialog || !catalog) return
  editingMcpId = id
  clearDialogMessages(dialog)
  const specHint = document.getElementById('ccMcpSpecHint')
  if (specHint) {
    specHint.textContent = 'stdio 要有 command；http／sse 要有 url。Windows 上的 npx／node 會自動包成 cmd /c。'
  }
  const item = id ? mcpServers.find((entry) => entry.id === id) : null
  const templateGroup = document.getElementById('ccMcpTemplateGroup')
  const templateSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccMcpTemplate'))
  const idInput = /** @type {HTMLInputElement} */ (document.getElementById('ccMcpIdInput'))
  const specInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMcpSpecInput'))

  document.getElementById('ccMcpDialogTitle').textContent = item ? '編輯 MCP 伺服器' : '新增 MCP 伺服器'
  templateGroup?.classList.toggle('hidden', Boolean(item))
  if (!item) {
    templateSelect.replaceChildren()
    const blank = document.createElement('option')
    blank.value = ''
    blank.textContent = '自己填'
    templateSelect.append(blank)
    for (const template of catalog.mcpTemplates || []) {
      const option = document.createElement('option')
      option.value = template.id
      option.textContent = template.label
      templateSelect.append(option)
    }
    templateSelect.value = ''
  }

  idInput.value = item?.id || ''
  idInput.readOnly = Boolean(item)
  specInput.value = item ? JSON.stringify(item.spec, null, 2) : '{\n  "type": "stdio",\n  "command": "npx",\n  "args": ["-y", ""]\n}'
  dialog.showModal()
  syncCustomSelects()
}

/** 選了範本就把名稱與定義填進去（使用者還可以改） */
function applyMcpTemplate() {
  const templateSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccMcpTemplate'))
  const template = (catalog?.mcpTemplates || []).find((entry) => entry.id === templateSelect.value)
  if (!template) return
  // 兩行都要先接成變數：`(expr).value = x` 後面接一行以 `(` 開頭的敘述，
  // ASI 會把它當成上一行的函式呼叫（`template.id(...)`），實際踩過
  const idInput = /** @type {HTMLInputElement} */ (document.getElementById('ccMcpIdInput'))
  const specInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMcpSpecInput'))
  idInput.value = template.id
  specInput.value = JSON.stringify(template.spec, null, 2)
}

async function saveMcp() {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccMcpDialog'))
  const id = /** @type {HTMLInputElement} */ (document.getElementById('ccMcpIdInput')).value
  const raw = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMcpSpecInput')).value
  const hint = document.getElementById('ccMcpSpecHint')

  let spec
  try {
    spec = JSON.parse(raw)
  } catch {
    if (hint) hint.textContent = '這段不是合法 JSON，請檢查括號與逗號。'
    return
  }

  // 新增用到既有名稱＝main 會整台覆蓋（env 裡的金鑰一起沒了），先擋下來
  if (!editingMcpId && mcpServers.some((entry) => entry.id === id.trim())) {
    if (hint) hint.textContent = `已經有「${id.trim()}」了，換個名稱，或按那一台的「編輯」。`
    return
  }
  const previous = editingMcpId ? mcpServers.find((entry) => entry.id === editingMcpId) : null
  try {
    await call(
      electronAPI.ccswitch.saveMcp(home, id, spec, previous ? previous.enabled : true),
      '儲存 MCP 伺服器失敗'
    )
    forgetMcpCheck(home, id.trim())
    dialog.close()
    await reloadMcp()
    showStatus(MCP_RESTART_NOTE)
  } catch {
    // call() 已經顯示訊息
  }
}

// ===== Skills 與全域記憶 =====

function renderHomes() {
  const box = document.getElementById('ccHomes')
  if (!box) return
  box.replaceChildren()
  for (const row of skillHomeList) {
    const btn = /** @type {HTMLButtonElement} */ (
      el('button', 'cc-home-btn' + (row.id === home ? ' is-active' : ''), row.label)
    )
    btn.type = 'button'
    btn.dataset.home = row.id
    btn.setAttribute('aria-pressed', String(row.id === home))
    btn.addEventListener('click', async () => {
      if (home === row.id || !await leaveMemoryEdit()) return
      home = row.id
      clearMessages()
      // 新的那家讀進來之前先鎖住：這時按儲存會把上一家的內容寫進這一家
      lockMemoryEdit()
      renderHomes()
      void reloadTools()
    })
    box.append(btn)
  }
}

function reloadTools() {
  return Promise.all([reloadMcp(), reloadAgents(), reloadPlugins(), reloadSkillsPage(), reloadLoaded()])
}

async function reloadSkillsPage() {
  try {
    if (!skillHomeList.length) {
      skillHomeList = await call(electronAPI.ccswitch.skillHomes(), '讀取家目錄失敗')
      if (!skillHomeList.some((row) => row.id === home)) home = 'claude'
      renderHomes()
    }
    if (!backupDir) backupDir = await call(electronAPI.ccswitch.memoryBackupDir(), '找不到備份資料夾')
    const asked = home
    const [skills, files] = await Promise.all([
      call(electronAPI.ccswitch.listSkills(asked), '讀取 skills 失敗'),
      call(electronAPI.ccswitch.memoryFiles(asked), '讀取記憶檔清單失敗')
    ])
    if (asked !== home) return // 等待期間已切到別家，這份作廢
    skillList = Array.isArray(skills?.skills) ? skills.skills : []
    skillDir = typeof skills?.dir === 'string' ? skills.dir : ''
    const pathEl = document.getElementById('ccSkillPath')
    if (pathEl) {
      const shared = Array.isArray(skills?.sharedWith) && skills.sharedWith.length
        ? `（跟 ${skills.sharedWith.join('、')} 共用同一份）`
        : ''
      pathEl.textContent = `資料夾：${skillDir}${shared}`
    }
    renderSkills()
    memFiles = Array.isArray(files) ? files : []
    // 沒有記憶檔的家（.agents 共用）整塊記憶面板藏起來，只留 Skills
    setTab('memory', { supported: memFiles.length > 0 })
    // 目前編的那個還在就留在那一檔，不在（切家）才跳第一檔
    if (!memFiles.some((row) => row.file === memFile)) memFile = memFiles[0]?.file || ''
    renderMemoryFiles()
    // 同一個檔改到一半就別重讀：開關一個 skill 也會走到這裡，重讀會蓋掉還沒存的字
    if (memLoadedFrom !== `${home}/${memFile}` || !memoryDirty()) await loadMemoryEdit()
  } catch {
    // call() 已經顯示訊息
  }
}

function renderSkills() {
  disarmDelete()
  const empty = document.getElementById('ccSkillEmpty')
  empty.classList.toggle('hidden', skillList.length > 0)
  empty.textContent = home === 'agents' ? '還沒有 Skills' : '沒有它專用的 Skills'
  document.getElementById('ccSkillList').replaceChildren(...skillList.map(skillRow))
  setTab('skills', { count: skillList.length })
}

function skillRow(item) {
  let title = '刪除（丟進資源回收筒）'
  if (item.linked) title = '只從這裡拿掉，共用的那一份會留著'
  else if (home === 'agents') title = '刪除（所有用這份共用的 AI 都會一起沒有）'
  const delBtn = iconButton('trash', title, () => armDelete(delBtn, () => void deleteSkill(item)))
  return itemRow({
    id: item.id,
    name: item.name,
    sub: item.description,
    enabled: item.enabled,
    onOpen: () => void openSkill(item),
    actions: [delBtn],
    onToggle: (enabled) => toggleSkill(item.id, enabled)
  }).row
}

/** @param {{ id: string, name: string, enabled: boolean }} item */
async function deleteSkill(item) {
  try {
    const data = await call(electronAPI.ccswitch.deleteSkill(home, item.id, item.enabled), '刪除 skill 失敗')
    await reloadSkillsPage()
    void reloadLoaded(['skills'])
    showStatus(data.linked
      ? `已從這裡拿掉 ${item.name}，共用的那一份還在；CLI 重開才會生效`
      : `${item.name} 已丟進資源回收筒；CLI 重開才會生效`)
  } catch {
    // call() 已經顯示訊息
  }
}

/** @param {{ id: string, name: string }} item */
async function openSkill(item) {
  const asked = home
  try {
    const data = await call(electronAPI.ccswitch.readSkill(asked, item.id), '讀取 skill 失敗')
    if (asked === home) showDoc(item.name, data)
  } catch {
    // call() 已經顯示訊息
  }
}

/**
 * 唯讀彈窗：Skills 與子代理共用。Codex 的子代理是 TOML，照原文顯示。
 * @param {string} name
 * @param {{ dir: string, path: string, content: string, truncated: boolean }} data
 */
function showDoc(name, data) {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccSkillDialog'))
  if (dialog.open) return
  viewedSkillDir = data.dir
  document.getElementById('ccSkillDialogOpenBtn').classList.toggle('hidden', !data.dir)
  document.getElementById('ccSkillDialogTitle').textContent = name
  document.getElementById('ccSkillDialogPath').textContent = data.path
  const body = document.getElementById('ccSkillDialogBody')
  if (/\.toml(\.disabled)?$/.test(data.path)) {
    const pre = el('pre', '')
    pre.append(el('code', '', data.content))
    const box = el('div', '')
    box.append(pre)
    body.replaceChildren(box)
  } else {
    body.replaceChildren(renderMarkdown(data.content, 0, '', { html: true, openLink: openSkillLink }))
  }
  if (data.truncated) body.append(el('p', 'cc-panel-desc', '檔案太大，只顯示前面一段'))
  dialog.showModal()
  body.scrollTop = 0
}

/** 關掉彈窗，到檔案頁看這個 skill 的資料夾或其中一個檔 @param {string} full @param {'file' | 'dir'} kind */
function leaveSkillTo(full, kind) {
  /** @type {HTMLDialogElement} */ (document.getElementById('ccSkillDialog')).close()
  void openInFilesPage(full, kind).catch((error) => showError(cleanIpcError(error)))
}

/** @param {string} link SKILL.md 裡的相對路徑連結 */
function openSkillLink(link) {
  const target = resolveLinkPath('SKILL.md', link)
  if (target) leaveSkillTo(`${viewedSkillDir}/${target.path}`, target.dir ? 'dir' : 'file')
}

/**
 * @param {string} id 資料夾名稱
 * @param {boolean} enabled
 * @returns {Promise<boolean>} 有沒有成功
 */
async function toggleSkill(id, enabled) {
  try {
    await call(electronAPI.ccswitch.setSkillEnabled(home, id, enabled), '切換 skill 失敗')
    await reloadSkillsPage()
    void reloadLoaded(['skills'])
    showStatus(enabled ? '已啟用；CLI 重開才會載入' : '已搬到 .disabled；CLI 重開後就不會載入')
    return true
  } catch {
    return false // call() 已經顯示訊息
  }
}

function renderMemoryFiles() {
  const box = document.getElementById('ccMemoryFiles')
  if (!box) return
  box.replaceChildren()
  for (const row of memFiles) {
    const btn = /** @type {HTMLButtonElement} */ (
      el('button', 'cc-home-btn' + (row.file === memFile ? ' is-active' : ''),
        row.exists ? row.file : `${row.file}（還沒建）`)
    )
    btn.type = 'button'
    btn.setAttribute('aria-pressed', String(row.file === memFile))
    btn.addEventListener('click', async () => {
      if (memFile === row.file || !await leaveMemoryEdit()) return
      memFile = row.file
      renderMemoryFiles()
      void loadMemoryEdit()
    })
    box.append(btn)
  }
}

/** @returns {boolean} */
function memoryDirty() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  return Boolean(edit && !edit.disabled && edit.value !== memLoaded)
}

/** 換檔或換一家會丟掉還沒存的字，先問 @returns {Promise<boolean>} 可不可以離開 */
async function leaveMemoryEdit() {
  if (!memoryDirty()) return true
  return askConfirm(`${memFile} 改了還沒存，要捨棄嗎？`, { confirmText: '捨棄', danger: true })
}

function lockMemoryEdit() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  if (edit) edit.disabled = true
}

async function loadMemoryEdit() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  if (!edit) return
  if (!memFile) {
    edit.value = ''
    edit.disabled = true
    memLoaded = ''
    memLoadedFrom = ''
    syncMemoryHint()
    return
  }
  const file = memFile
  const asked = home
  edit.disabled = true
  try {
    const data = await call(electronAPI.ccswitch.readMemory(asked, file), '讀取記憶檔失敗')
    // 等待期間點了別的檔或別家：這份內容不能掛到新檔名底下（存檔會把 A 寫進 B）
    if (memFile !== file || home !== asked) return
    memLoaded = typeof data?.content === 'string' ? data.content : ''
    memLoadedFrom = `${asked}/${file}`
    edit.value = memLoaded
    edit.disabled = false
  } catch {
    if (memFile !== file || home !== asked) return
    memLoadedFrom = ''
    // 讀不到就不給編輯：空白內容一按儲存就會把真的記憶檔清空
    memLoaded = ''
    edit.value = ''
    edit.disabled = true
  }
  syncMemoryHint()
}

function syncMemoryHint() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  const hint = document.getElementById('ccMemoryHint')
  const save = /** @type {HTMLButtonElement|null} */ (document.getElementById('ccMemorySaveBtn'))
  const dirty = edit && edit.value !== memLoaded
  if (save) {
    save.classList.toggle('btn-primary', Boolean(dirty))
    save.classList.toggle('btn-secondary', !dirty)
  }
  document.querySelector('.cc-tab[data-tab="memory"]')?.classList.toggle('is-dirty', Boolean(dirty))
  document.getElementById('ccMemorySyncBtn')?.classList.toggle('hidden', !memFile.endsWith('.md'))
  if (hint) hint.textContent = `${dirty ? '還沒存。' : ''}存檔前會先備份，每個檔留最近 3 份舊版${backupDir ? `，放在 ${backupDir}` : ''}`
}

async function saveMemory() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  if (!edit || !memFile || edit.disabled) return
  try {
    const asked = home
    const file = memFile
    const content = edit.value
    await call(electronAPI.ccswitch.writeMemory(asked, file, content), '儲存記憶檔失敗')
    if (memLoadedFrom === `${asked}/${file}`) memLoaded = content
    syncMemoryHint()
    showStatus(`已儲存 ${file}（舊版已備份）`)
    const files = await call(electronAPI.ccswitch.memoryFiles(asked), '讀取記憶檔清單失敗')
    if (home !== asked) return
    memFiles = Array.isArray(files) ? files : []
    renderMemoryFiles()
  } catch {
    // call() 已經顯示訊息
  }
}

/** 存目前這份規則檔，並整份寫到其他 AI */
async function syncRules() {
  const edit = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMemoryEdit'))
  const button = /** @type {HTMLButtonElement} */ (document.getElementById('ccMemorySyncBtn'))
  if (!memFile || edit.disabled || button.disabled) return
  const asked = home
  const file = memFile
  const content = edit.value
  button.disabled = true
  try {
    const data = await call(electronAPI.ccswitch.syncRules(asked, file, content), '同步失敗')
    if (memLoadedFrom === `${asked}/${file}`) memLoaded = content
    syncMemoryHint()
    const parts = [
      data.synced.length && `已同步到 ${data.synced.join('、')}（舊版已備份）`,
      data.same.length && `本來就一樣：${data.same.join('、')}`,
      data.missing.length && `沒有安裝，跳過：${data.missing.join('、')}`
    ].filter(Boolean)
    showStatus(parts.join('；'))
    if (data.failed.length) showError(`寫不進 ${data.failed.join('、')}，這幾家沒有同步`)
  } catch {
    // call() 已經顯示訊息
  } finally {
    button.disabled = false
  }
}

/** 在檔案頁開新分頁進這家的 skills 資料夾 */
function openSkillDir() {
  openDir(skillDir)
}

/** @param {string} dir */
function openDir(dir) {
  if (!dir) return
  void openInFilesPage(dir, 'dir').catch((error) => showStatus(cleanIpcError(error), { page: true }))
}

/** 在檔案頁開新分頁進目前記憶檔那一層並選起來 */
function openMemoryDir() {
  const row = memFiles.find((item) => item.file === memFile) || memFiles[0]
  if (!row?.path) return
  void openInFilesPage(row.path, 'file').catch((error) => showStatus(cleanIpcError(error), { page: true }))
}

// ===== CLI 版本 =====
// 面板搬去設定頁了，這裡只留邏輯給設定頁呼叫（`refreshVersionsSection`）。

async function reloadVersions() {
  if (reloadVersions.pending) return reloadVersions.pending
  // Linux 不會用 sudo 代裝 Node.js／curl（Windows 用 winget 自動補）：說明改成實際行為
  const hint = document.getElementById('ccCliInstallHint')
  const ua = typeof navigator === 'undefined' ? '' : String(navigator.userAgent || '')
  if (hint && /Linux/.test(ua) && !/Windows/.test(ua)) {
    hint.textContent = '安裝與更新會在背景執行，裝在你的家目錄（~/.local 等），不會用 sudo；缺少 curl 或 Node.js／npm 時會提示用發行版套件管理員安裝。'
  }
  const list = document.getElementById('ccVersionList')
  if (list && !versions.length) {
    list.replaceChildren(el('p', 'cc-empty', '檢查中…'))
  }
  // 每支 CLI 跑 --version 加查 npm，要好幾秒：按鈕要看得出在跑，也免得連按開一堆子程序
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('ccCheckVersionBtn'))
  const label = btn?.textContent || '重新檢查'
  if (btn) {
    btn.disabled = true
    btn.textContent = '檢查中…'
  }
  try {
    reloadVersions.pending = call(electronAPI.ccswitch.checkVersions(), '檢查 CLI 版本失敗')
    versions = await reloadVersions.pending
    renderVersions()
  } catch {
    // call() 已經顯示訊息
  } finally {
    reloadVersions.pending = null
    if (btn) {
      btn.disabled = false
      btn.textContent = label
    }
  }
}

function renderVersions() {
  const list = document.getElementById('ccVersionList')
  if (!list) return
  list.replaceChildren()

  for (const tool of versions) {
    const row = el('div', 'cc-row')
    row.setAttribute('role', 'listitem')
    row.dataset.tool = tool.key

    const main = el('div', 'cc-row-main')
    const title = el('div', 'cc-row-title')
    title.append(el('span', 'cc-row-name', tool.label))
    if (!tool.installed) title.append(el('span', 'cc-badge is-warn', '未安裝'))
    else if (tool.outdated) title.append(el('span', 'cc-badge is-warn', '有新版'))
    else if (tool.latest) title.append(el('span', 'cc-badge', '已是最新'))
    main.append(title)

    const bits = []
    if (!tool.installed) bits.push('尚未安裝')
    else {
      bits.push(`本機 ${tool.local}`)
    }
    if (tool.latest) bits.push(`最新 ${tool.latest}`)
    else bits.push('暫時查不到最新版')
    if (tool.task?.message) bits.push(tool.task.message)
    if (tool.task?.summary) bits.push(tool.task.summary)
    main.append(el('div', 'cc-row-sub', bits.join(' · ')))
    row.append(main)

    const actions = el('div', 'cc-row-actions')
    {
      const busy = tool.task?.phase === 'running'
      const label = busy ? tool.task.message || '執行中…' : tool.installed ? '更新' : '安裝'
      const btn = /** @type {HTMLButtonElement} */ (
        el('button', 'btn btn-sm ' + (tool.outdated || !tool.installed ? 'btn-primary' : 'btn-secondary'), label)
      )
      btn.type = 'button'
      btn.disabled = busy
      row.setAttribute('aria-busy', String(busy))
      btn.setAttribute('aria-label', `${tool.label}：${label}`)
      btn.addEventListener('click', () => void runUpdate(tool))
      actions.append(btn)
    }
    row.append(actions)
    list.append(row)
  }
}

/**
 * 安裝／更新在 main 背景執行，這裡只傳工具 key 並顯示狀態。
 * @param {{ key: string, label: string }} tool
 */
async function runUpdate(tool) {
  if (versions.find(item => item.key === tool.key)?.task?.phase === 'running') return
  const setTask = (task) => {
    versions = versions.map(item => item.key === tool.key ? { ...item, task } : item)
    renderVersions()
  }
  setTask({ phase: 'running', message: tool.installed ? '更新中…' : '安裝中…' })
  let polling = false
  let finished = false
  const timer = window.setInterval(async () => {
    if (polling) return
    polling = true
    try {
      const result = await electronAPI.ccswitch.cliTaskStatus(tool.key)
      if (!finished && result.ok && result.data.phase === 'running') setTask(result.data)
    } catch { /* 完成結果仍由 runCliTask 回傳 */ }
    finally { polling = false }
  }, 1000)
  try {
    setTask(await call(electronAPI.ccswitch.runCliTask(tool.key), '安裝或更新失敗'))
  } catch {
    setTask({ phase: 'failed', message: '安裝或更新失敗' })
  } finally {
    finished = true
    window.clearInterval(timer)
    await reloadVersions.pending?.catch(() => {})
    await reloadVersions()
  }
}

// ===== 生命週期 =====

function bindOnce() {
  if (bound) return
  bound = true
  window.setInterval(() => void refreshModelSnapshot(), 30_000)
  document.addEventListener('visibilitychange', () => void refreshModelSnapshot())

  // 換協議＝換路由，下面那行「會不會走閘道」與 Base URL 的說明都要跟著改
  document.getElementById('ccApiFormatSelect')?.addEventListener('change', syncProviderDialogFields)
  // 模型：從 API 掃這家的清單填下拉；掃不到或要填清單外的就手動輸入
  document.getElementById('ccScanModelsBtn')?.addEventListener('click', () => void loadModels())
  modelCombos = MODEL_FIELDS.map((cell) => attachModelCombo(field(cell.input), () => modelGroups))
  document.getElementById('ccProviderCancelBtn')?.addEventListener('click', () => {
    /** @type {HTMLDialogElement} */ (document.getElementById('ccProviderDialog')).close()
  })
  document.getElementById('ccProviderSaveBtn')?.addEventListener('click', () => void saveProvider())
  document.getElementById('ccProviderSaveUseBtn')?.addEventListener('click', () => void saveProvider({ activate: true }))
  // 彈窗用 Esc 關掉也要收輪詢與那條還開著的登入流程（PKCE 會佔著本機 1455 埠）
  document.getElementById('ccProviderDialog')?.addEventListener('close', () => void cancelLogin())
  document.getElementById('ccLoginBtn')?.addEventListener('click', () => void startLogin())
  document.getElementById('ccOauthCancelBtn')?.addEventListener('click', () => void cancelLogin())
  document.getElementById('ccOauthOpenBtn')?.addEventListener('click', () => void startLogin())

  document.getElementById('ccAddMcpBtn')?.addEventListener('click', () => openMcpDialog())
  document.getElementById('ccMcpTemplate')?.addEventListener('change', applyMcpTemplate)
  document.getElementById('ccMcpCancelBtn')?.addEventListener('click', () => {
    /** @type {HTMLDialogElement} */ (document.getElementById('ccMcpDialog')).close()
  })
  document.getElementById('ccMcpSaveBtn')?.addEventListener('click', () => void saveMcp())

  bindToolsView()
  const tools = { home: () => home, call, el, iconButton, armDelete, disarmDelete, showStatus, showError, clearDialogMessages, showDoc, openDir, reloadLoaded }
  bindLoaded(tools)
  bindAgents(tools)
  bindPlugins(tools)

  document.getElementById('ccCheckVersionBtn')?.addEventListener('click', () => void reloadVersions())
  document.getElementById('ccMemoryBackupBtn')?.addEventListener('click', () => openDir(backupDir))
  document.getElementById('ccMemorySyncBtn')?.addEventListener('click', () => void syncRules())
  document.getElementById('ccMemorySaveBtn')?.addEventListener('click', () => void saveMemory())
  document.getElementById('ccMemoryEdit')?.addEventListener('input', syncMemoryHint)
  document.getElementById('ccMemoryOpenBtn')?.addEventListener('click', openMemoryDir)
  document.getElementById('ccSkillOpenBtn')?.addEventListener('click', openSkillDir)
  document.getElementById('ccSkillDialogOpenBtn')?.addEventListener('click', () => leaveSkillTo(viewedSkillDir, 'dir'))
  document.getElementById('ccSkillDialogCloseBtn')?.addEventListener('click', () => {
    /** @type {HTMLDialogElement} */ (document.getElementById('ccSkillDialog')).close()
  })
}

/** 設定頁的 CLI 區用：面板搬過去了，邏輯留在這裡 */
export function refreshVersionsSection() {
  bindOnce()
  if (!versions.length) void reloadVersions()
}

async function loadCatalog() {
  if (!catalog) catalog = await call(electronAPI.ccswitch.catalog(), '讀取供應商預設失敗')
}

/** 額度條抽屜打開供應商、或額度條第一次出現時叫（後者只為了畫那顆按鈕） */
export function refreshProviders() {
  bindOnce()
  void (async () => {
    try {
      await loadCatalog()
      await reloadProviders()
      window.setTimeout(() => void refreshModelSnapshot(), 1000)
    } catch {
      // call() 已經顯示訊息
    }
  })()
}

/** 「MCP 與 Skills」分頁每次切進來都重讀（CLI 自己也會改這些檔） */
export function refreshCcTools() {
  bindOnce()
  void (async () => {
    try {
      // 新增 MCP 的範本在 catalog 裡
      await loadCatalog()
      await reloadTools()
    } catch {
      // call() 已經顯示訊息
    }
  })()
}
