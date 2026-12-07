'use strict'

const {
  DEFAULT_USAGE_SETTINGS,
  MAX_DIAGNOSTICS,
  PROVIDER_IDS
} = require('./constants')
const {
  createInitialAccounts,
  normalizeAccount
} = require('./shared')
const { WARM_SETTINGS } = require('./warmup')

const WINDOW_KINDS = ['rolling-5h', 'weekly', 'monthly']

let storePromise = null

function cloneDefaults() {
  return {
    visibleProviders: [...DEFAULT_USAGE_SETTINGS.visibleProviders],
    providerOrder: [...DEFAULT_USAGE_SETTINGS.providerOrder],
    bar: { ...DEFAULT_USAGE_SETTINGS.bar, kinds: [...DEFAULT_USAGE_SETTINGS.bar.kinds] },
    alerts: { ...DEFAULT_USAGE_SETTINGS.alerts },
    warmup: { ...DEFAULT_USAGE_SETTINGS.warmup }
  }
}

/**
 * 工作區底下那條額度條要顯示什麼（來自 IPC，逐欄驗）。
 * 缺欄位就用預設；`kinds` 只收認得的視窗種類，全部取消也是合法的（只剩名字與狀態）。
 * @param {unknown} raw
 */
const AGY_POOL_CHOICES = ['both', 'gemini', 'claude']

function sanitizeBar(raw) {
  const defaults = DEFAULT_USAGE_SETTINGS.bar
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const kinds = Array.isArray(source.kinds)
    ? WINDOW_KINDS.filter((kind) => source.kinds.includes(kind))
    : [...defaults.kinds]
  const flag = (key) => (typeof source[key] === 'boolean' ? source[key] : defaults[key])
  return {
    kinds,
    showReset: flag('showReset'),
    showPlan: flag('showPlan'),
    compact: flag('compact'),
    hideDisconnected: flag('hideDisconnected'),
    showLastSync: flag('showLastSync'),
    agyPools: AGY_POOL_CHOICES.includes(source.agyPools) ? source.agyPools : defaults.agyPools
  }
}

/**
 * 預熱：每家一個開關（時間點固定，見 warmup.js）。舊版存的是時間清單，有填任何時間就當作打開。
 * @param {unknown} raw
 */
function sanitizeWarmup(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return Object.fromEntries(WARM_SETTINGS.map((key) => {
    const value = source[key]
    return [key, typeof value === 'boolean' ? value : Array.isArray(value) ? value.length > 0 : DEFAULT_USAGE_SETTINGS.warmup[key] === true]
  }))
}

function uniqueProviders(raw) {
  if (!Array.isArray(raw)) return null
  const seen = new Set()
  return raw.filter((id) => {
    if (!PROVIDER_IDS.includes(id) || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function sanitizeSettings(raw) {
  const defaults = cloneDefaults()
  const visible = uniqueProviders(raw?.visibleProviders)
  const suppliedOrder = uniqueProviders(raw?.providerOrder)
  const providerOrder = suppliedOrder
    ? [...suppliedOrder, ...PROVIDER_IDS.filter((id) => !suppliedOrder.includes(id))]
    : defaults.providerOrder
  return {
    visibleProviders: visible || defaults.visibleProviders,
    providerOrder,
    bar: sanitizeBar(raw?.bar),
    alerts: { resetReminder: typeof raw?.alerts?.resetReminder === 'boolean' ? raw.alerts.resetReminder : defaults.alerts.resetReminder },
    warmup: sanitizeWarmup(raw?.warmup)
  }
}

function sanitizeDiagnostics(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((line) => typeof line === 'string')
    .map((line) => line.slice(0, 500))
    .slice(-MAX_DIAGNOSTICS)
}

function sanitizeState(raw, nowMs = Date.now()) {
  const settings = sanitizeSettings(raw?.settings)
  const diagnostics = sanitizeDiagnostics(raw?.diagnostics)
  // 升級前已斷線的舊資料沒有 hasConnected，從成功診斷補回；只恢復卡片，不恢復額度。
  const claudeHasConnected = diagnostics.some((line) => /^\[[^\]]+\] claude: API OK\b/.test(line))
  const byProvider = new Map()
  if (Array.isArray(raw?.accounts)) {
    for (const account of raw.accounts) {
      try {
        const normalized = normalizeAccount(account)
        const migrated = normalized.provider === 'claude-code' && claudeHasConnected
          ? { ...normalized, hasConnected: true } : normalized
        if (!byProvider.has(normalized.provider)) byProvider.set(normalized.provider, migrated)
      } catch { /* invalid stored account */ }
    }
  }
  const initial = createInitialAccounts(nowMs)
  const accounts = PROVIDER_IDS.map((provider) => byProvider.get(provider) || initial.find((item) => item.provider === provider))
  const lastSyncedAt = Number(raw?.lastSyncedAt)
  return {
    accounts,
    settings,
    lastSyncedAt: Number.isFinite(lastSyncedAt) && lastSyncedAt > 0 ? lastSyncedAt : null,
    diagnostics
  }
}

async function getStore() {
  if (!storePromise) {
    storePromise = import('electron-store').then(({ default: Store }) => new Store({ name: 'usage' }))
  }
  return storePromise
}

async function loadState() {
  const store = await getStore()
  return sanitizeState(store.get('state', null))
}

async function updateState(update) {
  const store = await getStore()
  // 讀取、合併與寫入之間不讓出執行權，避免同步與設定互相蓋掉。
  const sanitized = sanitizeState(update(sanitizeState(store.get('state', null))))
  store.set('state', sanitized)
  return sanitized
}

function resetStoreForTests() {
  storePromise = null
}

module.exports = {
  loadState,
  resetStoreForTests,
  sanitizeSettings,
  sanitizeState,
  updateState
}
