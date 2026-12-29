/** 額度的名稱、選項與換算：電腦的額度條（quota-bar.js）與手機的額度頁（mobile/web）共用，不碰畫面。 */

export const PROVIDERS = [
  ['claude-code', 'Claude Code', '#c87955'],
  ['codex', 'Codex', '#46a5ff'],
  ['antigravity', 'Antigravity', '#59c889'],
  ['opencode-go', 'OpenCode', '#f0bd4f'],
  ['grok', 'Grok', '#a8a8b3'],
  ['ollama', 'Ollama Cloud', '#5fc9c9'],
  ['commandcode', 'Command Code', '#b078e8']
]
export const PROVIDER_META = new Map(PROVIDERS.map(([id, label, accent]) => [id, { label, accent }]))
export const STATUS_LABELS = {
  available: '可用',
  warning: '注意',
  limited: '已用盡',
  connected: '已連線',
  disconnected: '未連線'
}
export const WINDOW_LABELS = {
  'rolling-5h': '5 小時視窗',
  weekly: '每週視窗',
  monthly: '每月視窗'
}
/** 詳情一行一個視窗，名字要短 */
export const WINDOW_NAMES = { 'rolling-5h': '5 小時', weekly: '每週', monthly: '每月' }
/** 用掉重置之後的結果（Codex 的 outcome＋Antigravity 的 `antigravity-reset.js`） */
export const RESET_OUTCOMES = {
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
export const RESET_BLOCKED = {
  belowThreshold: '額度還夠用，用得差不多了才能重置',
  planManagerOnly: '只有 Google One 家庭方案的管理員能用',
  notClaimable: '現在還不能用'
}
/** 條上的短名：寬度只有一點點 */
export const WINDOW_SHORT = { 'rolling-5h': '5h', weekly: '週', monthly: '月' }
/** 「條上顯示」的選項：key 對應 settings.bar 的欄位 */
export const BAR_TOGGLES = [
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
export const WARM_TOGGLES = [
  ['claude', 'Claude Code', '官方 CLI 目前登入的帳號'],
  ['codex', 'Codex', '官方 CLI 目前登入的帳號'],
  ['antigravity', 'Antigravity', 'Gemini、Claude 兩池各送一次']
]
export const DEFAULT_BAR = Object.freeze({
  kinds: ['rolling-5h', 'weekly', 'monthly'],
  showReset: true,
  showPlan: false,
  compact: false,
  hideDisconnected: true,
  showLastSync: true,
  agyPools: 'both'
})

export function percentage(window) {
  const value = Number(window.used) / Number(window.limit) * 100
  return Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0
}

export function deriveStatus(account) {
  if (account.status === 'disconnected') return 'disconnected'
  if (!account.windows.length) return 'connected'
  const maximum = Math.max(...account.windows.map(percentage))
  if (maximum >= 100) return 'limited'
  if (maximum >= 80) return 'warning'
  return 'available'
}

export function formatWindowTitle(window) {
  const kind = WINDOW_LABELS[window.kind] || '額度視窗'
  return window.label ? `${window.label} · ${kind}` : kind
}

export function formatCountdown(resetAt, nowMs = Date.now(), kind = '', used = NaN) {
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
export function shortCountdown(resetAt, nowMs = Date.now()) {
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

/** 詳情那一格的倒數：沒有重置時間就講清楚是哪一種沒有（完整句子放 title） */
export function rowCountdown(resetAt, nowMs, kind, used) {
  if (!resetAt) return kind === 'rolling-5h' && Number(used) === 0 ? '未啟動' : '未提供'
  return shortCountdown(resetAt, nowMs)
}

/** `10/23 到期`；不是今年的帶年份 */
export function formatExpiry(expiresAt) {
  const time = Date.parse(expiresAt || '')
  if (!Number.isFinite(time)) return '不會過期'
  const date = new Date(time)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const text = date.toLocaleDateString('zh-TW', sameYear ? { month: 'numeric', day: 'numeric' } : undefined)
  return `${text} 到期`
}

/**
 * 訂閱方案文字。同步後 main 會把真實方案寫進 planName；沒同步過時它等於 provider 名稱，不顯示。
 * @param {{ provider: string, planName: string, status: string }} account
 * @param {string} label
 * @returns {string}
 */
export function planLabel(account, label) {
  if (account.status === 'disconnected') return ''
  const plan = String(account.planName || '').trim()
  if (!plan || plan === label) return ''
  // 標題已經寫著 provider 名字，`Antigravity Google AI Pro` 只留後半段
  return plan.startsWith(`${label} `) ? plan.slice(label.length + 1) : plan
}

/**
 * 這一家在條上要畫哪幾個視窗。
 * @param {object} account
 * @param {typeof DEFAULT_BAR} bar
 */
export function barWindows(account, bar) {
  const kinds = new Set(bar.kinds)
  const picked = agyPoolWindows(account, bar).filter((window) => kinds.has(window.kind))
  if (!bar.compact || picked.length < 2) return picked
  // 精簡：只留最緊的那一條（同分取先出現的，通常是 5 小時）
  return [picked.reduce((best, window) => (percentage(window) > percentage(best) ? window : best))]
}

/** Antigravity 條上只留選的那池，兩池都留時 Gemini 在前；詳情不經過這裡，一律全顯示 */
export function agyPoolWindows(account, bar) {
  if (account.provider !== 'antigravity') return account.windows
  const gemini = account.windows.filter((window) => window.label === 'Gemini')
  const others = account.windows.filter((window) => window.label !== 'Gemini')
  if (bar.agyPools === 'gemini') return gemini
  if (bar.agyPools === 'claude') return others
  return [...gemini, ...others]
}

/** 設定裡缺的欄位用預設補 @param {any} state */
export const barOf = (state) => ({ ...DEFAULT_BAR, ...(state?.settings?.bar || {}) })

/** 要顯示的那幾家，照使用者排的順序 @param {any} state @returns {Array<any>} */
export function visibleAccounts(state) {
  const visible = new Set(state.settings.visibleProviders)
  const { hideDisconnected } = barOf(state)
  const accountByProvider = new Map(state.accounts.map((account) => [account.provider, account]))
  return state.settings.providerOrder
    .filter((provider) => visible.has(provider))
    .map((provider) => accountByProvider.get(provider))
    .filter((account) => account && !(hideDisconnected && account.status === 'disconnected' && !account.hasConnected))
}
