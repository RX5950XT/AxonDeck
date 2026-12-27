'use strict'

const path = require('path')
const { syncAntigravity, mergeExpectedWindows } = require('./antigravity')
const { claimAntigravityReset } = require('./antigravity-reset')
const { syncClaude } = require('./claude')
const claudeAccounts = require('./claude-accounts')
const { syncCommandCode } = require('./commandcode')
const { syncCodex } = require('./codex')
const { consumeCodexReset } = require('./codex-reset')
const { APP_VERSION, CACHE_TTL_MS, MAX_DIAGNOSTICS, PROVIDER_IDS } = require('./constants')
const { syncGrok } = require('./grok')
const { syncOllama } = require('./ollama')
const { syncOpenCode } = require('./opencode')
const {
  createBaseAccount,
  normalizeAccount,
  publicError,
  resetRateLimitsForTests,
  UsageError
} = require('./shared')
const usageStore = require('./store')

let syncInFlight = null

function coalesceSync(work) {
  if (syncInFlight) return syncInFlight
  let current
  try {
    current = Promise.resolve(work())
  } catch (error) {
    current = Promise.reject(error)
  }
  syncInFlight = current
  const clear = () => {
    if (syncInFlight === current) syncInFlight = null
  }
  current.then(clear, clear)
  return current
}

function appendCacheNote(notes) {
  const base = typeof notes === 'string' ? notes.trim().replace(/。+$/, '') : ''
  return `${base ? `${base}；` : ''}顯示上次成功同步的資料。`
}

function mergeAccountState(currentRaw, previousRaw, nowMs = Date.now()) {
  const current = normalizeAccount(currentRaw)
  let previous = null
  try { previous = previousRaw ? normalizeAccount(previousRaw) : null } catch { /* invalid cache */ }
  current.hasConnected = current.hasConnected || previous?.hasConnected === true

  let restoredAntigravity = false
  // 只在上游真的回了至少一個視窗時才補缺槽。空陣列代表 API 失敗或沒給額度，
  // 空窗交給下面的 6h soft cache；沒快取就維持空，跟其他家同一套降級。
  if (
    current.provider === 'antigravity' &&
    current.status !== 'disconnected' &&
    current.windows.length > 0
  ) {
    const present = new Set(current.windows.map((window) => window.id))
    const merged = mergeExpectedWindows(current.windows, previous, nowMs)
    restoredAntigravity = merged.some((window) => !present.has(window.id))
    current.windows = merged
  }

  // 換了帳號（或上一份沒記是誰的）就不沿用：上一個人的額度掛到這個人名下比沒有數字還糟
  const sameAccount = !current.accountKey || current.accountKey === previous?.accountKey
  const previousTime = Date.parse(previous?.lastUpdated || '')
  const cacheIsFresh = Number.isFinite(previousTime) && nowMs - previousTime < CACHE_TTL_MS
  const canUseSoftCache = sameAccount && current.windows.length === 0 &&
    previous?.windows?.length > 0 &&
    current.status === 'connected'

  if (canUseSoftCache && cacheIsFresh) {
    current.windows = previous.windows.map((window) => ({ ...window }))
    if (previous.resetCredits && !current.resetCredits) current.resetCredits = previous.resetCredits
    // 失敗那一輪的 planName 是預設值（方案名來自成功的回應或登入檔），跟著舊資料一起沿用
    current.planName = previous.planName
    current.lastUpdated = previous.lastUpdated
    current.accuracy = 'estimated'
    current.notes = appendCacheNote(current.notes)
  } else if (restoredAntigravity && current.accuracy === 'official') {
    current.accuracy = 'estimated'
    current.notes = '部分 Antigravity 額度未回傳，先保留上次的資料。'
  }
  if (current.profiles && previous?.profiles) current.profiles = mergeProfiles(current.profiles, previous.profiles, nowMs)
  return normalizeAccount(current)
}

/** Claude 多帳號：某個帳號這輪查不到（429、網路）就沿用它上次的額度，跟整張卡同一套 6h 軟快取 */
function mergeProfiles(profiles, previousProfiles, nowMs) {
  return profiles.map((profile) => {
    const old = previousProfiles.find((item) => item.id === profile.id)
    const oldTime = Date.parse(old?.lastUpdated || '')
    if (profile.windows.length || profile.status !== 'connected' || !old?.windows?.length ||
      !Number.isFinite(oldTime) || nowMs - oldTime >= CACHE_TTL_MS) return profile
    return { ...profile, windows: old.windows, lastUpdated: old.lastUpdated, notes: appendCacheNote(profile.notes) }
  })
}

function resolveHomeDir(env = process.env) {
  const candidate = env.USERPROFILE || env.HOME || ''
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) {
    throw new Error('home directory unavailable')
  }
  return candidate
}

function orderAccounts(accounts, settings) {
  const order = settings.providerOrder
  return [...accounts]
    .sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider))
    .map((account, index) => ({ ...account, order: index }))
}

function createLogger(lines) {
  return (message) => {
    const safe = typeof message === 'string' ? message.slice(0, 450) : 'usage event'
    lines.push(`[${new Date().toISOString()}] ${safe}`)
    while (lines.length > MAX_DIAGNOSTICS) lines.shift()
    console.log(`[usage] ${safe}`)
  }
}

/** @param {string[]} [only] 只查這幾家（預設全部） */
async function runProviders({ previousAccounts, diagnostics, nowMs, only = PROVIDER_IDS }) {
  const homeDir = resolveHomeDir()
  const log = createLogger(diagnostics)
  const args = { homeDir, nowMs, log }
  const jobs = [
    async () => {
      const accountKey = await claudeAccounts.liveAccountId(homeDir)
      const account = await syncClaude({ ...args, accountKey })
      return claudeAccounts.withProfiles({ ...account, accountKey }, args)
    },
    () => syncCodex(args),
    () => syncAntigravity({ nowMs, log }),
    () => syncOpenCode({ ...args, env: process.env }),
    () => syncGrok({ ...args, env: process.env }),
    () => syncOllama({ ...args, env: process.env }),
    // 順序必須跟 PROVIDER_IDS 一致：下面是拿 index 去對 provider 名字的
    () => syncCommandCode({ ...args, env: process.env })
  ]
  const results = await Promise.allSettled(only.map((provider) => jobs[PROVIDER_IDS.indexOf(provider)]()))
  return results.map((result, index) => {
    const provider = only[index]
    let account
    if (result.status === 'fulfilled') {
      account = result.value
    } else {
      log(`${provider}: unexpected provider failure`)
      account = createBaseAccount(provider, nowMs)
      account.status = 'disconnected'
      account.notes = '額度來源處理失敗。'
    }
    const previous = previousAccounts.find((item) => item.provider === provider)
    return mergeAccountState(account, previous, nowMs)
  })
}

/** Claude 帳號每變動一次加一：變動前就開始的那輪同步，查到的 Claude 是舊帳號的，不能蓋回去 */
let claudeRevision = 0

const isClaude = (account) => account.provider === 'claude-code'

async function performSync() {
  const revision = claudeRevision
  const previous = await usageStore.loadState()
  const nowMs = Date.now()
  const diagnostics = [...previous.diagnostics]
  const accounts = await runProviders({
    previousAccounts: previous.accounts,
    diagnostics,
    nowMs
  })
  return usageStore.updateState((current) => {
    const latest = revision !== claudeRevision && current.accounts.find(isClaude)
    return {
      accounts: orderAccounts(latest ? accounts.map((account) => (isClaude(account) ? latest : account)) : accounts, current.settings),
      settings: current.settings,
      lastSyncedAt: nowMs,
      diagnostics
    }
  })
}

/** Claude 帳號有變動：只重查 Claude 這一家，不用等其他家。查不到回 null，下一輪同步會補上 */
async function refreshClaude() {
  claudeRevision += 1
  try {
    const previous = await usageStore.loadState()
    const diagnostics = [...previous.diagnostics]
    const [claude] = await runProviders({ previousAccounts: previous.accounts, diagnostics, nowMs: Date.now(), only: ['claude-code'] })
    return await usageStore.updateState((current) => ({
      ...current,
      accounts: orderAccounts([...current.accounts.filter((account) => !isClaude(account)), claude], current.settings),
      diagnostics
    }))
  } catch (error) {
    console.warn('[usage] Claude 額度重查失敗：', error?.code || 'unknown')
    return null
  }
}

async function load() {
  const state = await usageStore.loadState()
  return { ...state, accounts: orderAccounts(state.accounts, state.settings) }
}

function sync() {
  return coalesceSync(performSync)
}

async function saveSettings(raw) {
  const settings = usageStore.sanitizeSettings(raw)
  return usageStore.updateState((current) => ({
    ...current,
    settings,
    accounts: orderAccounts(current.accounts, settings)
  }))
}

/** 有重置次數可以用的兩家，各自怎麼兌換 */
const RESET_CLAIMERS = new Map([
  ['codex', (creditId) => consumeCodexReset(creditId, { version: APP_VERSION })],
  ['antigravity', (creditId) => claimAntigravityReset(creditId)]
])

/**
 * 用掉一次重置，再同步一次讓面板拿到歸零後的額度與剩下的次數。
 * 兩個參數都來自 renderer：creditId 只收目前快取清單裡真的有的那幾張（不讓外面塞任意 id 進 CLI／上游）。
 * @param {unknown} provider @param {unknown} creditId
 */
async function redeemReset(provider, creditId) {
  const invalid = new UsageError('INVALID_CREDIT', '這張重置已經不在清單裡，請先同步')
  const claim = RESET_CLAIMERS.get(provider)
  if (!claim || typeof creditId !== 'string' || !creditId) throw invalid
  const account = (await usageStore.loadState()).accounts.find((item) => item.provider === provider)
  const known = account?.resetCredits?.credits || []
  if (!known.some((credit) => credit.id === creditId)) {
    throw invalid
  }
  const outcome = await claim(creditId)
  let state = null
  try {
    // 正在跑的那輪可能在重置前就查完這一家；直接共用會拿到舊額度，要等它結束再開新的一輪
    await syncInFlight?.catch(() => {})
    state = await sync()
  } catch {
    // 重置本身已經成功或失敗了；同步不到只是面板晚一點才更新
  }
  return { outcome, state }
}

// ===== Claude 多帳號（claude-accounts.js） =====

/** 三個動作做完都馬上重查，把新的額度狀態一起回給畫面 */
async function switchClaudeAccount(id) {
  const account = await claudeAccounts.switchTo(id, { homeDir: resolveHomeDir() })
  return { account, state: await refreshClaude() }
}

async function removeClaudeAccount(id) {
  await claudeAccounts.remove(id, { homeDir: resolveHomeDir() })
  return { state: await refreshClaude() }
}

async function loginClaudeAccount() {
  const account = await claudeAccounts.beginLogin({ homeDir: resolveHomeDir() })
  return { account, state: await refreshClaude() }
}

function cancelClaudeLogin() {
  return claudeAccounts.cancelLogin()
}

function resetForTests() {
  syncInFlight = null
  resetRateLimitsForTests()
  usageStore.resetStoreForTests()
}

module.exports = {
  cancelClaudeLogin,
  coalesceSync,
  loginClaudeAccount,
  load,
  mergeAccountState,
  publicError,
  redeemReset,
  removeClaudeAccount,
  resetForTests,
  saveSettings,
  switchClaudeAccount,
  sync
}
