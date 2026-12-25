'use strict'

const path = require('path')
const { ENDPOINTS } = require('./constants')
const {
  createBaseAccount,
  createWindow,
  fetchJson,
  normalizeAccount,
  readJsonFile,
  readJwtClaims,
  runCliRefresh,
  windowId,
  windowKind
} = require('./shared')

/**
 * access token 的 `tier` 數字 → 訂閱名稱。x.ai 沒有公開這張表；
 * 1 是從 Grok CLI 自己的 log 對出來的（`jwt_claim: "supergrok"`，內部代號 GrokPro）。
 * 其他數字（Lite／Plus／Heavy／X Premium）沒有實測過，照舊顯示 `Tier N`，不用猜的。
 */
const GROK_TIER_NAMES = Object.freeze({ 1: 'SuperGrok' })

function parseGrokSession(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  for (const entry of Object.values(raw)) {
    const key = typeof entry?.key === 'string' ? entry.key.trim() : ''
    if (!key) continue
    // billing API 不回方案名稱，access token 的 tier claim 是 x.ai 唯一給的方案標示（數字）
    const tier = readJwtClaims(key)?.tier
    return {
      accessToken: key,
      userId: typeof entry.user_id === 'string' ? entry.user_id.slice(0, 200) : '',
      email: typeof entry.email === 'string' ? entry.email.slice(0, 320) : '',
      tier: Number.isInteger(tier) ? GROK_TIER_NAMES[tier] || `Tier ${tier}` : ''
    }
  }
  return null
}

function resolveGrokConfig(raw) {
  if (raw?.config && typeof raw.config === 'object') return raw.config
  if (Number.isFinite(Number(raw?.creditUsagePercent))) return raw
  return null
}

function applyGrokBilling(raw, nowMs) {
  const account = createBaseAccount('grok', nowMs)
  const config = resolveGrokConfig(raw)
  const used = Number(config?.creditUsagePercent)
  if (!config || !Number.isFinite(used)) {
    account.status = 'connected'
    account.accuracy = 'official'
    account.notes = 'Grok billing 已連線，但沒有回傳額度。'
    return normalizeAccount(account)
  }

  const tier = typeof config.subscriptionTier === 'string'
    ? config.subscriptionTier.trim().slice(0, 120)
    : ''
  account.status = 'available'
  account.accuracy = 'official'
  account.planName = tier ? `Grok ${tier}` : 'Grok'
  account.notes = '已從 Grok CLI billing API 讀取真實額度。'
  const [start, end] = typeof config.currentPeriod?.end === 'string'
    ? [config.currentPeriod.start, config.currentPeriod.end]
    : [config.billingPeriodStart, config.billingPeriodEnd]
  const kind = windowKind((Date.parse(end) - Date.parse(start)) / 1000, 'weekly')
  account.windows.push(createWindow(windowId('grok', kind), '', kind, used, 100, typeof end === 'string' ? end : ''))
  return normalizeAccount(account)
}

function resolveAuthPath(homeDir, env) {
  const configured = typeof env?.GROK_HOME === 'string' ? env.GROK_HOME.trim() : ''
  const root = configured && path.isAbsolute(configured)
    ? configured
    : path.join(homeDir, '.grok')
  return path.join(root, 'auth.json')
}

/** Grok CLI 裝在 ~/.grok/bin；`grok models` 會順便把過期的 token 續好寫回 auth.json */
function resolveGrokBin(homeDir, env) {
  return path.join(
    path.dirname(resolveAuthPath(homeDir, env)),
    'bin',
    process.platform === 'win32' ? 'grok.exe' : 'grok'
  )
}

async function readGrokSession(homeDir, env) {
  try {
    return parseGrokSession(await readJsonFile(resolveAuthPath(homeDir, env)))
  } catch {
    return undefined
  }
}

/** access token 只活 6 小時；看得到 exp 且剩不到 5 分鐘才算過期 */
function grokTokenIsStale(token, nowMs) {
  const exp = Number(readJwtClaims(token)?.exp)
  return Number.isFinite(exp) && nowMs + 5 * 60 * 1000 >= exp * 1000
}

function fetchGrokBilling(session, fetchImpl) {
  const headers = {
    Authorization: `Bearer ${session.accessToken}`,
    'X-XAI-Token-Auth': 'xai-grok-cli',
    Accept: 'application/json'
  }
  if (session.userId) headers['x-userid'] = session.userId
  return fetchJson(ENDPOINTS.grok, { fetchImpl, headers })
}

async function syncGrok({
  homeDir,
  env = process.env,
  nowMs = Date.now(),
  fetchImpl,
  log = () => {},
  refreshCli = runCliRefresh
}) {
  const account = createBaseAccount('grok', nowMs)
  let session = await readGrokSession(homeDir, env)
  if (session === undefined) {
    account.status = 'disconnected'
    account.notes = '找不到 Grok 登入憑證，請先執行 grok login。'
    return normalizeAccount(account)
  }
  if (!session) {
    account.status = 'disconnected'
    account.notes = 'Grok auth.json 沒有有效 access token。'
    return normalizeAccount(account)
  }
  if (session.email) account.accountName = session.email
  else if (session.userId) account.accountName = session.userId

  let refreshed = false
  const renew = async () => {
    refreshed = true
    await refreshCli(resolveGrokBin(homeDir, env), ['models'])
    const next = await readGrokSession(homeDir, env)
    if (!next || next.accessToken === session.accessToken) return false
    session = next
    log('grok: token refreshed via grok CLI')
    return true
  }
  if (grokTokenIsStale(session.accessToken, nowMs)) await renew()

  try {
    let billing
    try {
      billing = await fetchGrokBilling(session, fetchImpl)
    } catch (error) {
      if (error.status !== 401 || refreshed || !(await renew())) throw error
      billing = await fetchGrokBilling(session, fetchImpl)
    }
    const result = applyGrokBilling(billing, nowMs)
    result.accountName = account.accountName
    // billing 有回 subscriptionTier 就用它；沒有才退回 token 裡的數字 tier
    if (result.planName === 'Grok' && session.tier) result.planName = `Grok ${session.tier}`
    log(`grok: API OK windows=${result.windows.length}`)
    return normalizeAccount(result)
  } catch (error) {
    log(`grok: API failed ${error.status ? `HTTP ${error.status}` : error.code || 'unknown'}`)
    account.status = 'connected'
    account.accuracy = 'estimated'
    account.notes = error.status === 401
      ? 'Grok 登入已失效，自動續期也沒成功，請執行一次 grok login。'
      : error.status
        ? `Grok billing API 暫時無法使用（HTTP ${error.status}）。`
        : 'Grok billing API 暫時無法使用。'
    return normalizeAccount(account)
  }
}

module.exports = {
  applyGrokBilling,
  syncGrok
}
