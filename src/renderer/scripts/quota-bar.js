/**
 * 訂閱額度條：工作區主區最下面那一條（renderer）。
 *
 * 以前是獨立的「額度」頁，現在收成一條：一家一顆，顆上是每個視窗的小量表；
 * 點一下開精簡詳情（名字＋方案、一個視窗一行；Codex 另有重置次數可以直接用），拖曳或 Alt+←→ 排序，
 * 「顯示設定」決定哪幾家、每家顯示哪些東西。資料、同步、排序都跟以前同一套 IPC（`usage:*`）。
 *
 * **自動同步**：條看得到的時候每分鐘同步一次（main 那邊會合併同時的請求）；視窗被藏起來、
 * 或切到聊天時不打。Claude 的 token 快過期時 main 會自己續（`usage/claude-auth.js`），
 * 不用再去終端機開一次 claude。
 *
 * **抽屜**：條左邊「供應商」「用量統計」兩顆按鈕，點開從條上方展開（原本 CC Proxy 頁的兩塊，
 * 內容與邏輯照舊在 ccswitch-page.js／code-usage-page.js，這裡只管開關）。
 *
 * DOM 全程 `createElement` ＋ `textContent`，零 innerHTML（備註、方案名是外部字串）。
 */

import '../styles/quota-bar.css'
import { electronAPI, showToast } from './app.js'
import { askConfirm } from './app-dialog.js'
import { createListReorder } from './list-reorder.js'
import { accountFooter, bindClaudeAccounts, profileActions } from './quota-claude-accounts.js'
import { keyHint } from './key-hint.js'

const PROVIDERS = [
  ['claude-code', 'Claude Code', '#c87955'],
  ['codex', 'Codex', '#46a5ff'],
  ['antigravity', 'Antigravity', '#59c889'],
  ['opencode-go', 'OpenCode', '#f0bd4f'],
  ['grok', 'Grok', '#a8a8b3'],
  ['ollama', 'Ollama Cloud', '#5fc9c9'],
  ['commandcode', 'Command Code', '#b078e8']
]
const PROVIDER_META = new Map(PROVIDERS.map(([id, label, accent]) => [id, { label, accent }]))
const STATUS_LABELS = {
  available: '可用',
  warning: '注意',
  limited: '已用盡',
  connected: '已連線',
  disconnected: '未連線'
}
const WINDOW_LABELS = {
  'rolling-5h': '5 小時視窗',
  weekly: '每週視窗',
  monthly: '每月視窗'
}
/** 詳情一行一個視窗，名字要短 */
const WINDOW_NAMES = { 'rolling-5h': '5 小時', weekly: '每週', monthly: '每月' }
/** 用掉重置之後的結果（Codex 的 outcome＋Antigravity 的 `antigravity-reset.js`） */
const RESET_OUTCOMES = {
  reset: ['額度已重置', 'success'],
  nothingToReset: ['目前沒有需要重置的額度，次數沒有扣', 'info'],
  noCredit: ['已經沒有可用的重置次數', 'error'],
  alreadyRedeemed: ['這次重置已經用過了', 'info'],
  belowThreshold: ['額度還夠用，Google 還不讓你重置；次數沒有扣', 'info'],
  planManagerOnly: ['只有 Google One 家庭方案的管理員能用；次數沒有扣', 'error'],
  notClaimable: ['Google 說這次重置現在不能用；次數沒有扣', 'error'],
  unconfirmed: ['沒收到 Google 的結果，看一下次數有沒有少再決定要不要重試', 'error']
}
/** Antigravity 現在還不能用的原因，寫在那一次的下面 */
const RESET_BLOCKED = {
  belowThreshold: '額度還夠用，用得差不多了才能重置',
  planManagerOnly: '只有 Google One 家庭方案的管理員能用',
  notClaimable: '現在還不能用'
}
/** 條上的短名：寬度只有一點點 */
const WINDOW_SHORT = { 'rolling-5h': '5h', weekly: '週', monthly: '月' }

/** 「條上顯示」的選項：key 對應 settings.bar 的欄位 */
const BAR_TOGGLES = [
  ['kind:rolling-5h', '5 小時'],
  ['kind:weekly', '每週'],
  ['kind:monthly', '每月'],
  ['showReset', '重置倒數'],
  ['showPlan', '方案名稱'],
  ['showLastSync', '上次同步時間'],
  ['compact', '只顯示用得最多的一條'],
  ['hideDisconnected', '隱藏從未連線的工具']
]
/** 預熱開關：key 對應 settings.warmup（main 的 warmup.js 自動偵測） */
const WARM_TOGGLES = [
  ['claude', 'Claude Code', '官方 CLI 目前登入的帳號'],
  ['codex', 'Codex', '官方 CLI 目前登入的帳號'],
  ['antigravity', 'Antigravity', 'Gemini、Claude 兩池各送一次']
]
const DEFAULT_BAR = Object.freeze({
  kinds: ['rolling-5h', 'weekly', 'monthly'],
  showReset: true,
  showPlan: false,
  compact: false,
  hideDisconnected: true,
  showLastSync: true,
  agyPools: 'both'
})

/** 條看得到時多久同步一次 */
const AUTO_SYNC_MS = 60_000

let initialized = false
let state = null
let syncing = false
let lastError = ''
let tickTimer = null
let syncTimer = null
/** 拖曳放開之後那一下 click 不算「點開詳情」 */
let suppressClickUntil = 0
/** 詳情開著的是哪一家（重畫之後要接著畫同一家） */
let popoverProvider = ''

const byId = (id) => document.getElementById(id)

function initialState() {
  return {
    accounts: PROVIDERS.map(([provider, label], order) => ({
      id: provider,
      provider,
      accountName: label,
      planName: label,
      status: 'disconnected',
      accuracy: 'estimated',
      lastUpdated: new Date(0).toISOString(),
      windows: [],
      notes: '尚未同步',
      order
    })),
    settings: {
      visibleProviders: PROVIDERS.map(([id]) => id),
      providerOrder: PROVIDERS.map(([id]) => id),
      bar: { ...DEFAULT_BAR }
    },
    lastSyncedAt: null,
    diagnostics: []
  }
}

function barSettings() {
  return { ...DEFAULT_BAR, ...(state?.settings?.bar || {}) }
}

function unwrap(response) {
  if (!response?.ok) {
    throw new Error(response?.error?.message || '額度資料讀取失敗')
  }
  return response.data
}

function percentage(window) {
  const value = Number(window.used) / Number(window.limit) * 100
  return Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0
}

function deriveStatus(account) {
  if (account.status === 'disconnected') return 'disconnected'
  if (!account.windows.length) return 'connected'
  const maximum = Math.max(...account.windows.map(percentage))
  if (maximum >= 100) return 'limited'
  if (maximum >= 80) return 'warning'
  return 'available'
}

function formatWindowTitle(window) {
  const kind = WINDOW_LABELS[window.kind] || '額度視窗'
  return window.label ? `${window.label} · ${kind}` : kind
}

function formatCountdown(resetAt, nowMs = Date.now(), kind = '', used = NaN) {
  if (!resetAt) return kind === 'rolling-5h' && Number(used) === 0 ? '尚未啟動' : '上游未提供重置時間'
  const target = Date.parse(resetAt)
  if (!Number.isFinite(target)) return '上游未提供重置時間'
  const remaining = target - nowMs
  if (remaining <= 0) return '即將同步'
  const totalMinutes = Math.floor(remaining / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor(totalMinutes % 1440 / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}天 ${hours}小時後重置`
  if (hours > 0) return `${hours}小時 ${minutes}分後重置`
  if (minutes > 0) return `${minutes}分後重置`
  return `${Math.max(1, Math.ceil(remaining / 1000))}秒後重置`
}

/** 條上用的短倒數：`2天3時`／`4時12分`／`8分` */
function shortCountdown(resetAt, nowMs = Date.now()) {
  const target = Date.parse(resetAt || '')
  if (!Number.isFinite(target)) return ''
  const remaining = target - nowMs
  if (remaining <= 0) return '已重置'
  const totalMinutes = Math.floor(remaining / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor(totalMinutes % 1440 / 60)
  if (days > 0) return `${days}天${hours}時`
  if (hours > 0) return `${hours}時${totalMinutes % 60}分`
  return `${Math.max(1, totalMinutes)}分`
}

function createElement(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

// ===== 詳情卡 =====

/** 詳情那一格的倒數：沒有重置時間就講清楚是哪一種沒有（完整句子放 title） */
function rowCountdown(resetAt, nowMs, kind, used) {
  if (!resetAt) return kind === 'rolling-5h' && Number(used) === 0 ? '未啟動' : '未提供'
  return shortCountdown(resetAt, nowMs)
}

function createQuotaRow(window) {
  const row = createElement('div', 'usage-quota-row')
  const value = percentage(window)
  const name = WINDOW_NAMES[window.kind] || '額度'
  row.appendChild(createElement('span', 'usage-quota-name', window.label ? `${window.label} ${name}` : name))

  const track = createElement('div', 'usage-progress-track')
  track.setAttribute('role', 'progressbar')
  track.setAttribute('aria-label', `${formatWindowTitle(window)} 已使用`)
  track.setAttribute('aria-valuemin', '0')
  track.setAttribute('aria-valuemax', '100')
  track.setAttribute('aria-valuenow', String(value))
  const fill = createElement('span', 'usage-progress-fill')
  fill.style.width = `${value}%`
  track.appendChild(fill)

  const reset = createElement('span', 'usage-reset-label', rowCountdown(window.resetAt, Date.now(), window.kind, window.used))
  reset.title = formatCountdown(window.resetAt, Date.now(), window.kind, window.used)
  reset.dataset.resetAt = window.resetAt || ''
  reset.dataset.windowKind = window.kind
  reset.dataset.windowUsed = String(window.used)
  row.append(track, createElement('span', 'usage-percentage', `${value}%`), reset)
  return row
}

/** `10/23 到期`；不是今年的帶年份 */
function formatExpiry(expiresAt) {
  const time = Date.parse(expiresAt || '')
  if (!Number.isFinite(time)) return '不會過期'
  const date = new Date(time)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const text = date.toLocaleDateString('zh-TW', sameYear ? { month: 'numeric', day: 'numeric' } : undefined)
  return `${text} 到期`
}

/** 正在用掉哪一次重置：卡片每次同步都會重畫，所以記在這裡 */
let redeeming = ''

async function redeemReset(provider, credit) {
  const { label } = PROVIDER_META.get(provider)
  // Antigravity 一次只補某幾條，上游會說是哪幾條；Codex 是方案有的那幾條一起
  const codexWindows = provider === 'codex' ? state.accounts.find((account) => account.provider === provider)?.windows || [] : []
  const scope = credit.scope || codexWindows.map((window) => WINDOW_NAMES[window.kind]).filter(Boolean).join('與')
  const ok = await askConfirm(`用掉一次 ${label} 重置？`, {
    desc: `${scope ? `${scope}額度` : '額度'}會立刻歸零重算，這一次用掉就沒了。`,
    confirmText: '用掉一次'
  })
  if (!ok) return
  if (redeeming) return
  redeeming = `${provider}:${credit.id}`
  render()
  try {
    const { outcome, state: next } = unwrap(await electronAPI.usage.redeemReset(provider, credit.id))
    if (next) state = next
    const [message, type] = RESET_OUTCOMES[outcome] || [`${label} 回了看不懂的結果`, 'error']
    showToast(message, type)
  } catch (error) {
    showToast(error.message || `${label} 重置失敗`, 'error')
  } finally {
    redeeming = ''
    render()
  }
}

/** Codex／Antigravity 的重置次數：還有幾次、每一次什麼時候到期，旁邊直接用 */
function createResetSection(provider, resetCredits) {
  const section = createElement('section', 'usage-resets')
  const head = createElement('div', 'usage-resets-head')
  head.append(createElement('span', '', '重置次數'), createElement('strong', '', String(resetCredits.available)))
  section.appendChild(head)
  if (!resetCredits.available) return section
  const list = createElement('ul', 'usage-resets-list')
  for (const credit of resetCredits.credits) {
    const item = createElement('li', 'usage-resets-item')
    const text = [credit.scope, formatExpiry(credit.expiresAt), credit.count && `${credit.count} 次`].filter(Boolean).join(' · ')
    const expiry = createElement('span', 'usage-resets-expiry', text)
    if (credit.title) expiry.title = credit.title
    if (credit.blocked) expiry.appendChild(createElement('span', 'usage-resets-note', RESET_BLOCKED[credit.blocked]))
    const running = redeeming === `${provider}:${credit.id}`
    const use = createElement('button', 'btn btn-secondary btn-sm', running ? '重置中…' : '使用')
    if (running) use.setAttribute('aria-busy', 'true')
    use.type = 'button'
    use.setAttribute('aria-label', `使用一次 ${PROVIDER_META.get(provider).label} 重置（${text}）`)
    // 其他原因不鎖：面板的資料最多舊 30 分鐘，額度可能剛好用完了；按下去會先問一次最新的，不能用就不扣
    use.disabled = Boolean(redeeming) || credit.blocked === 'planManagerOnly'
    use.addEventListener('click', () => void redeemReset(provider, credit))
    item.append(expiry, use)
    list.appendChild(item)
  }
  section.appendChild(list)
  return section
}

/**
 * 訂閱方案文字。同步後 main 會把真實方案寫進 planName；沒同步過時它等於 provider 名稱，不顯示。
 * @param {{ provider: string, planName: string, status: string }} account
 * @param {string} label
 * @returns {string}
 */
function planLabel(account, label) {
  if (account.status === 'disconnected') return ''
  const plan = String(account.planName || '').trim()
  if (!plan || plan === label) return ''
  // 標題已經寫著 provider 名字，`Antigravity Google AI Pro` 只留後半段
  return plan.startsWith(`${label} `) ? plan.slice(label.length + 1) : plan
}

/** Claude 多帳號：一個帳號一段（email、方案、使用中），底下是它自己的額度 */
function createProfile(profile, label) {
  const section = createElement('section', `usage-profile ${deriveStatus(profile)}`)
  section.setAttribute('aria-label', profile.email || label)
  const head = createElement('div', 'usage-profile-head')
  head.appendChild(createElement('span', 'usage-profile-email', profile.email || label))
  if (profile.active) head.appendChild(createElement('span', 'cc-badge is-active', '使用中'))
  const plan = planLabel({ ...profile, status: 'connected' }, label)
  if (plan) head.appendChild(createElement('span', 'usage-profile-plan', plan))
  section.appendChild(head)
  if (profile.windows.length) {
    const quotaList = createElement('div', 'usage-quota-list')
    for (const window of profile.windows) quotaList.appendChild(createQuotaRow(window))
    section.appendChild(quotaList)
  }
  if (profile.notes) section.appendChild(createElement('p', profile.windows.length ? 'usage-card-note' : 'usage-empty', profile.notes))
  if (!profile.active) section.appendChild(profileActions(profile))
  return section
}

function createCard(account) {
  const meta = PROVIDER_META.get(account.provider) || { label: account.provider, accent: '#818cf8' }
  // 多帳號時顏色跟著各帳號那一段走，不讓使用中那個染到別人
  const card = createElement('article', `usage-card ${account.profiles?.length ? '' : deriveStatus(account)}`)
  card.dataset.provider = account.provider
  card.style.setProperty('--provider-accent', meta.accent)

  const header = createElement('header', 'usage-card-head')
  header.appendChild(createElement('h2', 'usage-provider-name', meta.label))
  // 多帳號時方案名寫在各帳號那一段，標題不再重複
  const plan = account.profiles?.length ? '' : planLabel(account, meta.label)
  if (plan) header.appendChild(createElement('span', 'usage-card-plan', plan))
  card.appendChild(header)

  if (account.profiles?.length) {
    for (const profile of account.profiles) card.appendChild(createProfile(profile, meta.label))
  } else if (account.windows.length) {
    const quotaList = createElement('div', 'usage-quota-list')
    for (const window of account.windows) quotaList.appendChild(createQuotaRow(window))
    card.appendChild(quotaList)
  } else {
    card.appendChild(createElement('p', 'usage-empty', account.notes || '尚未取得額度資料'))
  }
  if (account.resetCredits) card.appendChild(createResetSection(account.provider, account.resetCredits))
  // 只有「這是舊資料」要講；平常的「已從某某 API 讀取」不佔位子
  if (account.windows.length && account.accuracy === 'estimated' && account.notes) {
    card.appendChild(createElement('p', 'usage-card-note', account.notes))
  }
  if (account.provider === 'claude-code') card.appendChild(accountFooter())
  return card
}

// ===== 條上的一顆 =====

/**
 * 這一家在條上要畫哪幾個視窗。
 * @param {object} account
 * @param {typeof DEFAULT_BAR} bar
 */
function barWindows(account, bar) {
  const kinds = new Set(bar.kinds)
  const picked = agyPoolWindows(account, bar).filter((window) => kinds.has(window.kind))
  if (!bar.compact || picked.length < 2) return picked
  // 精簡：只留最緊的那一條（同分取先出現的，通常是 5 小時）
  return [picked.reduce((best, window) => (percentage(window) > percentage(best) ? window : best))]
}

/** Antigravity 條上只留選的那池，兩池都留時 Gemini 在前；詳情不經過這裡，一律全顯示 */
function agyPoolWindows(account, bar) {
  if (account.provider !== 'antigravity') return account.windows
  const gemini = account.windows.filter((window) => window.label === 'Gemini')
  const others = account.windows.filter((window) => window.label !== 'Gemini')
  if (bar.agyPools === 'gemini') return gemini
  if (bar.agyPools === 'claude') return others
  return [...gemini, ...others]
}

function createMeter(window, bar) {
  const value = percentage(window)
  const level = value >= 100 ? 'limited' : value >= 80 ? 'warning' : 'available'
  const meter = createElement('span', `quota-meter ${level}`)
  const short = WINDOW_SHORT[window.kind] || ''
  meter.appendChild(createElement('span', 'quota-meter-label', window.label ? `${window.label} ${short}` : short))
  const track = createElement('span', 'quota-meter-track')
  const fill = createElement('span', 'quota-meter-fill')
  fill.style.width = `${value}%`
  track.appendChild(fill)
  meter.append(track, createElement('span', 'quota-meter-value', `${value}%`))
  if (bar.showReset && window.resetAt) {
    const reset = createElement('span', 'quota-meter-reset', shortCountdown(window.resetAt))
    reset.dataset.shortResetAt = window.resetAt
    meter.appendChild(reset)
  }
  return meter
}

function describeAccount(account, windows) {
  const meta = PROVIDER_META.get(account.provider)
  const parts = [meta?.label || account.provider, STATUS_LABELS[deriveStatus(account)]]
  for (const window of windows) parts.push(`${formatWindowTitle(window)} 已用 ${percentage(window)}%`)
  return keyHint(`${parts.join('，')}。按 Enter 看詳情，Alt+左右鍵調整順序`)
}

function createChip(account, bar, reorder) {
  const meta = PROVIDER_META.get(account.provider) || { label: account.provider, accent: '#818cf8' }
  const status = deriveStatus(account)
  const item = createElement('div', `quota-item ${status}`)
  item.dataset.id = account.provider
  item.setAttribute('role', 'listitem')
  item.style.setProperty('--provider-accent', meta.accent)

  const open = createElement('button', 'quota-item-open')
  open.type = 'button'
  open.setAttribute('aria-haspopup', 'dialog')
  open.appendChild(createElement('span', 'quota-item-dot'))
  open.appendChild(createElement('span', 'quota-item-name', meta.label))
  const windows = barWindows(account, bar)
  if (windows.length) {
    for (const window of windows) open.appendChild(createMeter(window, bar))
  } else {
    open.appendChild(createElement('span', 'quota-item-state', STATUS_LABELS[status]))
  }
  const plan = bar.showPlan ? planLabel(account, meta.label) : ''
  if (plan) open.appendChild(createElement('span', 'quota-item-plan', plan))
  open.setAttribute('aria-label', describeAccount(account, windows))
  const activeEmail = account.profiles?.find((profile) => profile.active)?.email
  open.title = activeEmail ? `${meta.label}：${activeEmail}` : account.notes || meta.label
  open.addEventListener('click', () => {
    if (performance.now() < suppressClickUntil) return
    togglePopover(account.provider, open)
  })
  item.appendChild(open)
  item.addEventListener('pointerdown', reorder.onPointerDown)
  item.addEventListener('keydown', reorder.onKeydown)
  return item
}

function visibleAccounts() {
  const visible = new Set(state.settings.visibleProviders)
  const hideDisconnected = barSettings().hideDisconnected
  const accountByProvider = new Map(state.accounts.map((account) => [account.provider, account]))
  return state.settings.providerOrder
    .filter((provider) => visible.has(provider))
    .map((provider) => accountByProvider.get(provider))
    .filter((account) => account && !(hideDisconnected && account.status === 'disconnected' && !account.hasConnected))
}

// ===== 排序 =====

const reorder = createListReorder({
  getList: () => byId('quotaItems'),
  itemSelector: '.quota-item',
  ignoreSelector: 'input',
  axis: 'x',
  onCommit: () => void commitOrder()
})

async function commitOrder() {
  suppressClickUntil = performance.now() + 250
  const host = byId('quotaItems')
  if (!host || !state) return
  const shown = [...host.querySelectorAll('.quota-item')].map((el) => el.dataset.id)
  // 條上只有看得到的那幾家；藏起來的保持原位（跟以前卡片排序同一套規則）
  const shownSet = new Set(shown)
  let index = 0
  const providerOrder = state.settings.providerOrder.map((provider) => (
    shownSet.has(provider) ? shown[index++] : provider
  ))
  const previous = state
  try {
    state = unwrap(await electronAPI.usage.saveSettings({ ...state.settings, providerOrder }))
    const label = PROVIDER_META.get(shown[0])?.label || ''
    byId('quotaSortStatus').textContent = label ? `順序已儲存，第一個是 ${label}` : '順序已儲存'
  } catch (error) {
    state = previous
    showToast(error.message || '額度順序儲存失敗', 'error')
  }
  render()
}

// ===== 詳情 =====

function placePopover(pop, anchor) {
  const rect = anchor.getBoundingClientRect()
  const width = pop.offsetWidth
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
  pop.style.left = `${Math.round(left)}px`
  // 貼著整條的上緣（條比顆高），不要蓋到條本身
  const top = byId('quotaBar')?.getBoundingClientRect().top ?? rect.top
  pop.style.bottom = `${Math.round(window.innerHeight - top + 4)}px`
}

function fillPopover(provider) {
  const pop = byId('quotaPopover')
  const account = state?.accounts.find((item) => item.provider === provider)
  if (!pop || !account) return false
  const scrolled = pop.firstElementChild?.scrollTop || 0
  pop.replaceChildren(createCard(account))
  pop.firstElementChild.scrollTop = scrolled
  return true
}

function togglePopover(provider, anchor) {
  const pop = byId('quotaPopover')
  if (!pop?.showPopover) return
  if (pop.matches(':popover-open') && popoverProvider === provider) {
    pop.hidePopover()
    return
  }
  if (!fillPopover(provider)) return
  popoverProvider = provider
  if (!pop.matches(':popover-open')) pop.showPopover()
  placePopover(pop, anchor)
}

/**
 * 詳情是 popover="manual"，收合自己管：auto 的「點外面就關」在按下條上那一家時就先關掉，
 * 放開的 click 又把它打開，變成再點同一家永遠收不起來。
 */
function bindPopoverDismiss() {
  const pop = byId('quotaPopover')
  if (!pop) return
  const close = () => { if (pop.matches(':popover-open')) pop.hidePopover() }
  document.addEventListener('pointerdown', (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('#quotaPopover, .quota-item-open, dialog, .ws-menu, .custom-select-menu')) return
    close()
  }, true)
  // 點進網頁（Telegram、網頁版 AI）收不到 pointerdown，看焦點落到 <webview>
  document.addEventListener('focusin', (event) => {
    if (event.target instanceof Element && event.target.tagName === 'WEBVIEW') close()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !pop.matches(':popover-open') || document.querySelector('dialog[open]')) return
    const provider = popoverProvider
    close()
    byId('quotaItems')?.querySelector(`.quota-item[data-id="${CSS.escape(provider)}"] .quota-item-open`)?.focus()
  })
}

// ===== 畫面 =====

function renderLastSync() {
  const element = byId('quotaLastSync')
  if (!element) return
  const bar = barSettings()
  element.classList.toggle('is-error', Boolean(lastError))
  element.title = lastError || ''
  if (syncing) {
    element.textContent = '同步中…'
  } else if (lastError) {
    element.textContent = '同步失敗'
  } else if (!bar.showLastSync) {
    element.textContent = ''
  } else {
    element.textContent = state?.lastSyncedAt
      ? new Date(state.lastSyncedAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      : '尚未同步'
  }
}

function render() {
  const host = byId('quotaItems')
  if (!state || !host) return
  const bar = barSettings()
  const hadFocus = host.contains(document.activeElement) ? document.activeElement.closest('.quota-item')?.dataset.id : ''
  const fragment = document.createDocumentFragment()
  for (const account of visibleAccounts()) fragment.appendChild(createChip(account, bar, reorder))
  if (!fragment.childNodes.length) {
    fragment.appendChild(createElement('span', 'quota-empty', '沒有要顯示的工具'))
  }
  host.replaceChildren(fragment)
  paintOverflow()
  if (hadFocus) host.querySelector(`.quota-item[data-id="${CSS.escape(hadFocus)}"] .quota-item-open`)?.focus()
  renderLastSync()
  const pop = byId('quotaPopover')
  if (pop?.matches?.(':popover-open') && popoverProvider) fillPopover(popoverProvider)
}

/** 右邊還有看不到的顆就淡出邊緣（捲到底就拿掉） */
function paintOverflow() {
  const host = byId('quotaItems')
  if (!host) return
  host.classList.toggle('has-more', host.scrollLeft + host.clientWidth < host.scrollWidth - 1)
}

function updateCountdowns() {
  const now = Date.now()
  let expired = false
  document.querySelectorAll('#quotaItems [data-short-reset-at]').forEach((element) => {
    const target = Date.parse(element.dataset.shortResetAt || '')
    if (Number.isFinite(target) && target <= now) expired = true
    element.textContent = shortCountdown(element.dataset.shortResetAt, now)
  })
  document.querySelectorAll('#quotaPopover [data-reset-at]').forEach((element) => {
    const { resetAt, windowKind, windowUsed } = element.dataset
    element.textContent = rowCountdown(resetAt, now, windowKind, windowUsed)
    element.title = formatCountdown(resetAt, now, windowKind, windowUsed)
  })
  if (expired && !syncing && Date.now() - lastAttemptAt >= 15_000) void runSync()
}

function isBarVisible() {
  const bar = byId('quotaBar')
  return Boolean(bar && bar.offsetParent !== null && !document.hidden)
}

// ===== 自動同步 =====

async function runSync() {
  if (syncing) return
  syncing = true
  lastAttemptAt = Date.now()
  renderLastSync()
  try {
    state = unwrap(await electronAPI.usage.sync())
    lastError = ''
  } catch (error) {
    lastError = error.message || '額度同步失敗'
  } finally {
    syncing = false
    render()
  }
}

/** 上次「試著」同步的時間：整個同步失敗時 lastSyncedAt 不會動，只看它會變成每 5 秒重打一次 */
let lastAttemptAt = 0

function isStale() {
  const last = Math.max(Number(state?.lastSyncedAt) || 0, lastAttemptAt)
  return Date.now() - last >= AUTO_SYNC_MS
}

function startTimers() {
  if (!tickTimer) {
    tickTimer = window.setInterval(() => { if (isBarVisible()) updateCountdowns() }, 1000)
  }
  if (!syncTimer) {
    syncTimer = window.setInterval(() => {
      if (isBarVisible() && isStale()) void runSync()
    }, 5000)
  }
}

// ===== 抽屜：供應商／用量統計 =====

const DRAWERS = {
  providers: { button: 'quotaProviderBtn', panel: 'quotaDrawerProviders' },
  stats: { button: 'quotaStatsBtn', panel: 'quotaDrawerStats' },
  resources: { button: 'quotaResBtn', panel: 'quotaDrawerResources' },
  settings: { button: 'quotaSettingsBtn', panel: 'quotaDrawerSettings' }
}
/** 小面板：高度跟著內容走、對齊自己那顆按鈕（其他抽屜蓋滿上面那一塊） */
const FIT_DRAWERS = new Set(['providers', 'settings'])
/** @type {'' | keyof typeof DRAWERS} */
let drawerOpen = ''

/** @param {'' | keyof typeof DRAWERS} name 空字串＝收起來 */
function setDrawer(name) {
  drawerOpen = name
  const drawer = byId('quotaDrawer')
  if (drawer) {
    drawer.hidden = !name
    drawer.classList.toggle('is-narrow', name === 'resources')
    // 供應商、額度設定：對齊按鈕的小面板，高度跟著內容走（fitDrawer 只給上限）
    drawer.classList.toggle('is-fit', FIT_DRAWERS.has(name))
    drawer.classList.toggle('is-settings', name === 'settings')
    if (name === 'settings') populateSettingsDialog()
    fitDrawer()
  }
  for (const [key, ids] of Object.entries(DRAWERS)) {
    const panel = byId(ids.panel)
    if (panel) panel.hidden = key !== name
    byId(ids.button)?.setAttribute('aria-expanded', String(key === name))
  }
  // 兩塊都是第一次打開才載模組；用量統計會掃本機記錄，不開就不碰
  if (name === 'providers') void import('./ccswitch-page.js').then((mod) => mod.refreshProviders({ drawer: true }))
  if (name === 'stats') void import('./code-usage-page.js').then((mod) => mod.refreshCodeUsagePage())
  const monitorOpen = name === 'resources'
  void import('./port-panel.js').then((mod) => mod.setPortsOpen(monitorOpen))
  void import('./app-resources-bar.js').then((mod) => mod.setResourcesOpen(monitorOpen))
}

/**
 * 抽屜蓋滿額度條上面那一塊（專案模式＝終端機那一塊，其他模式＝主區），
 * 側欄拖寬拖窄、收合、視窗縮放都跟著重算；寬度由 left/right 0 對齊條本身。
 */
function fitDrawer() {
  const bar = byId('quotaBar')
  const drawer = byId('quotaDrawer')
  const area = bar?.parentElement
  if (!bar || !drawer || !area || drawer.hidden) return
  const style = getComputedStyle(area)
  const gap = parseFloat(style.rowGap) || 0
  const top = area.getBoundingClientRect().top + (parseFloat(style.paddingTop) || 0)
  drawer.style.bottom = `calc(100% + ${gap}px)`
  const room = `${Math.max(120, Math.round(bar.getBoundingClientRect().top - gap - top))}px`
  const fit = drawer.classList.contains('is-fit')
  drawer.style.height = fit ? '' : room
  drawer.style.maxHeight = fit ? room : ''
  // 小面板對齊自己那顆按鈕的左緣，右邊放不下就往左縮
  const btn = fit && drawerOpen ? byId(DRAWERS[drawerOpen].button) : null
  const parent = drawer.offsetParent
  if (btn && parent) {
    const base = parent.getBoundingClientRect()
    const x = btn.getBoundingClientRect().left - base.left
    drawer.style.left = `${Math.round(Math.max(0, Math.min(x, base.width - drawer.offsetWidth)))}px`
  } else drawer.style.left = ''
}

/** 點條以外的地方就收起來；彈窗、選單裡的點擊不算（編輯供應商、改單價都會開彈窗） */
function onOutsidePointer(event) {
  if (!drawerOpen) return
  const target = event.target instanceof Element ? event.target : null
  if (!target || target.closest('#quotaBar, #quotaDock, dialog, [popover], .ws-menu, .custom-select-menu')) return
  setDrawer('')
}

function bindDrawer() {
  for (const [key, ids] of Object.entries(DRAWERS)) {
    byId(ids.button)?.addEventListener('click', () => setDrawer(drawerOpen === key ? '' : /** @type {keyof typeof DRAWERS} */ (key)))
  }
  document.addEventListener('pointerdown', onOutsidePointer, true)
  // 條會在 .chat-stage 與 #termMain 之間搬家（si-layout.js）：兩邊都看著
  const observer = new ResizeObserver(() => fitDrawer())
  for (const area of [document.querySelector('#page-chat .chat-stage'), byId('termMain')]) if (area) observer.observe(area)
  document.addEventListener('quota:layout', fitDrawer)
  // 點進網頁（Telegram、網頁版 AI）時滑鼠事件只到網頁裡、這邊收不到 pointerdown；焦點會落到 <webview> 上，看這個
  document.addEventListener('focusin', (event) => {
    if (drawerOpen && event.target instanceof Element && event.target.tagName === 'WEBVIEW') setDrawer('')
  })
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !drawerOpen || document.querySelector('dialog[open]')) return
    const { button } = DRAWERS[drawerOpen]
    setDrawer('')
    byId(button)?.focus()
  })
}

// ===== 設定 =====

/** 一顆可切換的小膠囊（裡面是 checkbox，送出時照樣讀 :checked） */
function chip(value, label, checked) {
  const row = createElement('label', 'usage-chip')
  const checkbox = document.createElement('input')
  checkbox.type = 'checkbox'
  checkbox.value = value
  checkbox.checked = checked
  row.append(checkbox, createElement('span', '', label))
  return row
}

/** 開關列：左邊名字＋說明，右邊開關 */
function switchRow(value, title, desc, checked) {
  const row = createElement('label', 'setting-row usage-row')
  const text = createElement('span', 'setting-row-text')
  text.append(createElement('span', 'setting-row-title', title), createElement('span', 'setting-row-desc', desc))
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.className = 'switch'
  input.value = value
  input.checked = checked
  row.append(text, input)
  return row
}

function populateSettingsDialog() {
  const visible = new Set(state.settings.visibleProviders)
  byId('usageProviderToggles').replaceChildren(...PROVIDERS.map(([provider, label]) => chip(provider, label, visible.has(provider))))
  const bar = barSettings()
  byId('usageBarToggles').replaceChildren(...BAR_TOGGLES.map(([key, label]) => (
    chip(key, label, key.startsWith('kind:') ? bar.kinds.includes(key.slice(5)) : Boolean(bar[key])))))
  byId('usageAgyPools').value = bar.agyPools
  byId('usageResetReminder').checked = state.settings.alerts?.resetReminder !== false
  const warm = state.settings.warmup || {}
  byId('usageWarmToggles').replaceChildren(...WARM_TOGGLES.map(([key, title, desc]) => switchRow(key, title, desc, warm[key] === true)))
}

const checkedValues = (id) => new Set([...byId(id).querySelectorAll('input:checked')].map((input) => input.value))

function readDialogSettings() {
  const checked = checkedValues('usageBarToggles')
  const warm = checkedValues('usageWarmToggles')
  return {
    ...state.settings,
    visibleProviders: [...checkedValues('usageProviderToggles')],
    bar: {
      kinds: ['rolling-5h', 'weekly', 'monthly'].filter((kind) => checked.has(`kind:${kind}`)),
      showReset: checked.has('showReset'),
      showPlan: checked.has('showPlan'),
      compact: checked.has('compact'),
      hideDisconnected: checked.has('hideDisconnected'),
      showLastSync: checked.has('showLastSync'),
      agyPools: byId('usageAgyPools').value
    },
    alerts: { resetReminder: byId('usageResetReminder').checked },
    warmup: Object.fromEntries(WARM_TOGGLES.map(([key]) => [key, warm.has(key)]))
  }
}

async function saveUsageSettings(settings) {
  try {
    state = unwrap(await electronAPI.usage.saveSettings(settings))
    render()
    return true
  } catch (error) {
    showToast(error.message || '額度設定儲存失敗', 'error')
    return false
  }
}

/** 面板上任何一個開關一動就存（連點幾下只存最後一次），右上角短暫顯示「已儲存」 */
let autosaveTimer = 0
let savedHintTimer = 0
function scheduleAutosave() {
  window.clearTimeout(autosaveTimer)
  autosaveTimer = window.setTimeout(async () => {
    if (!(await saveUsageSettings(readDialogSettings()))) return
    const hint = byId('usageSettingsState')
    if (!hint) return
    hint.textContent = '已儲存'
    hint.classList.add('is-saved')
    window.clearTimeout(savedHintTimer)
    savedHintTimer = window.setTimeout(() => {
      hint.textContent = '自動儲存・拖曳額度條可排序'
      hint.classList.remove('is-saved')
    }, 1600)
  }, 250)
}

function bindControls() {
  // ⚙ 的開關由抽屜管（DRAWERS.settings）；這裡只管自動儲存
  byId('quotaDrawerSettings')?.addEventListener('change', scheduleAutosave)

  // 條很窄、顆數多時會超出去：直向滾輪也拿來左右捲
  byId('quotaItems')?.addEventListener('wheel', (event) => {
    const host = event.currentTarget
    if (host.scrollWidth <= host.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
    host.scrollLeft += event.deltaY
    event.preventDefault()
  }, { passive: false })
  byId('quotaItems')?.addEventListener('scroll', paintOverflow, { passive: true })
  if (typeof ResizeObserver === 'function' && byId('quotaItems')) {
    new ResizeObserver(paintOverflow).observe(byId('quotaItems'))
  }
  byId('quotaPopover')?.addEventListener('toggle', (event) => {
    if (event.newState === 'closed') popoverProvider = ''
  })
  bindPopoverDismiss()
  // 條被藏起來的期間沒同步；一回來就補（不等下一個 5 秒）
  document.addEventListener('visibilitychange', () => {
    if (isBarVisible() && isStale()) void runSync()
  })
}

async function initQuotaBar() {
  if (initialized || !byId('quotaBar')) return
  initialized = true
  state = initialState()
  bindControls()
  bindDrawer()
  bindClaudeAccounts({ applyState: applyQuotaState, repaint: render })
  render()
  // 條上的「供應商」按鈕要顯示目前用哪家：先讀一次（很輕）
  void import('./ccswitch-page.js').then((mod) => mod.refreshProviders())
  try {
    state = unwrap(await electronAPI.usage.load())
  } catch (error) {
    lastError = error.message || '額度快取讀取失敗'
  }
  render()
  startTimers()
  if (isBarVisible() && isStale()) void runSync()
  void import('./app-resources-bar.js').then((mod) => mod.initResourcesBar(isBarVisible))
}

/** Claude 帳號有變動時 main 已經重查過：直接換上新狀態，不用等下一輪 */
function applyQuotaState(next) {
  if (!next) return
  state = next
  lastError = ''
  render()
}

/** 工作區主區剛顯示出來時叫：先把快取畫上去，太舊就馬上同步一次 */
export function refreshQuotaBar() {
  void (async () => {
    await initQuotaBar()
    render()
    if (isBarVisible() && isStale()) void runSync()
  })()
}
