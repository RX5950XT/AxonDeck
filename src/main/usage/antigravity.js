'use strict'

const { execFile } = require('child_process')
const path = require('path')
const { promisify } = require('util')
const { ENDPOINTS, API_MAX_BYTES } = require('./constants')
const {
  createBaseAccount,
  createWindow,
  fetchJson,
  normalizeAccount
} = require('./shared')

const execFileAsync = promisify(execFile)
// 上游看 User-Agent 決定給哪些模型：報 agy CLI 才拿得到 Gemini 4 系列（舊的 vscode UA 型錄沒有 Argon、generate 回 404，2026-10-20 實測）
const USER_AGENT = 'antigravity/cli/1.4.2'
const EXPECTED_WINDOWS = Object.freeze([
  // 上游這池也含 GPT-OSS，但使用者不用、介面一律只寫 Claude（2026-11-27）
  ['antigravity-claude-5h', 'Claude', 'rolling-5h'],
  ['antigravity-claude-weekly', 'Claude', 'weekly'],
  ['antigravity-gemini-5h', 'Gemini', 'rolling-5h'],
  ['antigravity-gemini-weekly', 'Gemini', 'weekly']
])

function parseCredential(text) {
  try {
    const raw = JSON.parse(text)
    const token = raw?.token
    const accessToken = typeof token?.access_token === 'string' ? token.access_token.trim() : ''
    const refreshToken = typeof token?.refresh_token === 'string' ? token.refresh_token.trim() : ''
    if (!accessToken || !refreshToken) return null
    return {
      accessToken,
      refreshToken,
      expiry: typeof token.expiry === 'string' ? token.expiry : ''
    }
  } catch {
    return null
  }
}

function resolveCredentialScriptPath(baseDir = __dirname) {
  const script = path.join(baseDir, 'read-windows-credential.ps1')
  const asarSegment = `${path.sep}app.asar${path.sep}`
  return script.replace(asarSegment, `${path.sep}app.asar.unpacked${path.sep}`)
}

/**
 * 把各種常見 OAuth JSON 收成 parseCredential 吃的 `{ token: { access_token, refresh_token, expiry } }`。
 * @param {string} raw
 * @returns {string|null} 正規化後的 JSON 字串；認不得就回 null
 */
function normalizeCredentialBlob(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  if (parseCredential(text)) return text
  try {
    const obj = JSON.parse(text)
    const token = obj?.token && typeof obj.token === 'object' ? obj.token : obj
    const access = typeof token?.access_token === 'string'
      ? token.access_token
      : typeof token?.accessToken === 'string' ? token.accessToken : ''
    const refresh = typeof token?.refresh_token === 'string'
      ? token.refresh_token
      : typeof token?.refreshToken === 'string' ? token.refreshToken : ''
    if (!access.trim() || !refresh.trim()) return null
    const expiry = typeof token?.expiry === 'string'
      ? token.expiry
      : typeof token?.expires_at === 'string'
        ? token.expires_at
        : typeof token?.expiry === 'number'
          ? new Date(token.expiry).toISOString()
          : ''
    return JSON.stringify({
      token: {
        access_token: access.trim(),
        refresh_token: refresh.trim(),
        expiry
      }
    })
  } catch {
    return null
  }
}

/**
 * agy CLI 用 zalando/go-keyring 存登入；它在 Mac 上會把內容包一層再放進鑰匙圈。
 * @param {string} secret
 */
function decodeKeyringSecret(secret) {
  const text = String(secret || '').trim()
  for (const [prefix, encoding] of [['go-keyring-base64:', 'base64'], ['go-keyring-encoded:', 'hex']]) {
    if (text.startsWith(prefix)) return Buffer.from(text.slice(prefix.length), /** @type {BufferEncoding} */ (encoding)).toString('utf8')
  }
  return text
}

/**
 * macOS 鑰匙圈：服務名 `gemini`、帳號 `antigravity`；後面幾個是舊版／IDE 用過的名稱。
 * @param {(service: string, account?: string) => string} [read]
 * @returns {string|null}
 */
function readAntigravityCredentialDarwin(read = require('../platform/darwin').keychainRead) {
  for (const [service, account] of [['gemini', 'antigravity'], ['gemini:antigravity'], ['antigravity'], ['com.google.antigravity']]) {
    const normalized = normalizeCredentialBlob(decodeKeyringSecret(read(service, account)))
    if (normalized) return normalized
  }
  return null
}

/**
 * Linux：Secret Service（secret-tool／libsecret）→ 檔案退路。
 * 服務名 `gemini`、帳號 `antigravity`（與 Windows `gemini:antigravity` 同一對）；go-keyring 的帳號欄位叫 `username`。
 * @param {{ homeDir?: string, execFile?: Function, readFile?: (p: string) => Promise<string> }} [deps]
 */
async function readAntigravityCredentialLinux(deps = {}) {
  const home = deps.homeDir || process.env.HOME || require('os').homedir() || ''
  const run = deps.execFile || execFileAsync
  const readFile = deps.readFile || ((target) => require('../raw-fs').promises.readFile(target, 'utf8'))

  for (const field of ['username', 'account']) {
    try {
      const { stdout } = await run('secret-tool', [
        'lookup', 'service', 'gemini', field, 'antigravity'
      ], { timeout: 8_000, maxBuffer: API_MAX_BYTES, encoding: 'utf8' })
      const normalized = normalizeCredentialBlob(stdout || '')
      if (normalized) return normalized
    } catch {
      // 沒裝 secret-tool／金鑰環鎖住／沒有項目 → 試下一種，最後試檔案
    }
  }

  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    path.join(home, '.config', 'antigravity', 'credentials.json'),
    path.join(home, '.config', 'agy', 'credentials.json')
  ]
  for (const filePath of candidates) {
    try {
      const raw = await readFile(filePath)
      const normalized = normalizeCredentialBlob(String(raw || ''))
      if (normalized) return normalized
    } catch {
      // ENOENT／權限 → 下一條
    }
  }
  return null
}

async function readAntigravityCredential() {
  if (process.platform === 'darwin') {
    // macOS：先讀 Keychain（Antigravity CLI／IDE 憑證），沒有再走跟 Linux 一樣的憑證檔退路
    const secret = readAntigravityCredentialDarwin()
    if (secret) return secret
  }
  if (process.platform !== 'win32') {
    return readAntigravityCredentialLinux()
  }
  const windowsRoot = process.env.SystemRoot || 'C:\\Windows'
  const executable = path.join(
    windowsRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const script = resolveCredentialScriptPath()
  try {
    const { stdout } = await execFileAsync(executable, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      'gemini:antigravity'
    ], {
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: API_MAX_BYTES
    })
    return stdout || null
  } catch {
    return null
  }
}

function tokenIsStale(expiry, nowMs) {
  const expiryMs = Date.parse(expiry)
  return !Number.isFinite(expiryMs) || nowMs + 15 * 60 * 1000 >= expiryMs
}

/**
 * 叫 agy CLI 續期有沒有用：它到最後 5 分鐘才肯換新（2026-12-18 實測，剩 5～15 分鐘時跑十次都沒換），
 * 太早叫只是白開一堆 MCP 子程序。上游回 401 時不看這個，一律叫。
 */
function cliRenewDue(expiry, nowMs) {
  const expiryMs = Date.parse(expiry)
  return !Number.isFinite(expiryMs) || nowMs + 5 * 60 * 1000 >= expiryMs
}

function familyFor(groupName, bucketId) {
  const group = String(groupName || '').toLowerCase()
  const bucketName = String(bucketId || '').toLowerCase()
  if (group.includes('gemini')) return 'gemini'
  if (group.includes('claude') || group.includes('gpt') || group.includes('third')) return 'claude'
  if (bucketName.includes('gemini')) return 'gemini'
  if (bucketName.includes('claude') || bucketName.includes('3p')) return 'claude'
  return ''
}

function slotFor(windowName) {
  const value = String(windowName || '').trim().toLowerCase()
  if (value === '5h') return '5h'
  if (value === 'weekly') return 'weekly'
  return ''
}

function upsertSlot(slots, family, slot, remaining, resetAt) {
  const key = `${family}:${slot}`
  const safeRemaining = Math.max(0, Math.min(1, Number.isFinite(remaining) ? remaining : 0))
  const previous = slots.get(key)
  if (!previous || safeRemaining < previous.remaining) {
    slots.set(key, {
      remaining: safeRemaining,
      resetAt: typeof resetAt === 'string' ? resetAt : ''
    })
  }
}

function parseQuotaSummary(summary, slots = new Map()) {
  if (!Array.isArray(summary?.groups)) return slots
  for (const group of summary.groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : []
    for (const bucket of buckets) {
      const family = familyFor(group?.displayName, bucket?.bucketId)
      const slot = slotFor(bucket?.window)
      if (!family || !slot) continue
      const remaining = Number(bucket?.remainingFraction)
      upsertSlot(slots, family, slot, Number.isFinite(remaining) ? remaining : 0, bucket?.resetTime)
    }
  }
  return slots
}

/**
 * 單模型 quotaInfo 是「目前卡住它的那一道」：Gemini 平常回 5 小時，
 * Claude／GPT 每週用掉一半後改回每週（2026-11-19 實測）。看重置時間離現在多遠才分得出是哪道。
 */
function fallbackSlot(resetAt, nowMs) {
  const resetMs = Date.parse(resetAt)
  return Number.isFinite(resetMs) && resetMs - nowMs > 6 * 60 * 60 * 1000 ? 'weekly' : '5h'
}

function parseModelsFallback(modelsResponse, slots = new Map(), nowMs = Date.now()) {
  const models = modelsResponse?.models
  if (!models || typeof models !== 'object' || Array.isArray(models)) return slots
  const fallback = new Map()
  for (const [name, model] of Object.entries(models)) {
    // 停用的（如 gemini-4-carbon-disabled）沒有額度可言
    if (model?.disabled === true) continue
    const family = name.startsWith('claude') || name.startsWith('gpt-oss')
      ? 'claude'
      : name.startsWith('gemini') ? 'gemini' : ''
    if (!family) continue
    const remaining = Number(model?.quotaInfo?.remainingFraction)
    upsertSlot(
      fallback,
      family,
      fallbackSlot(model?.quotaInfo?.resetTime, nowMs),
      Number.isFinite(remaining) ? remaining : 0,
      model?.quotaInfo?.resetTime
    )
  }
  for (const [key, value] of fallback) {
    if (!slots.has(key)) slots.set(key, value)
  }
  return slots
}

function windowsFromSlots(slots) {
  return EXPECTED_WINDOWS.flatMap(([id, label, kind]) => {
    const family = id.split('-')[1]
    const slot = id.endsWith('-5h') ? '5h' : 'weekly'
    const value = slots.get(`${family}:${slot}`)
    if (!value) return []
    const used = Math.round((1 - value.remaining) * 100_000) / 1000
    return [createWindow(id, label, kind, used, 100, value.resetAt)]
  })
}

/**
 * 上游每組的 description 寫著「Models within this group: …」，照抄成說明，模型換代不用改碼。
 * GPT 系列（GPT-OSS）不列：介面不出現 GPT 字樣。
 */
function poolModelsText(summary) {
  const groups = Array.isArray(summary?.groups) ? summary.groups : []
  return groups.flatMap((group) => {
    const matched = /models within this group:\s*(.+)$/i.exec(String(group?.description || ''))
    const family = familyFor(group?.displayName, '')
    if (!matched || !family) return []
    const label = family === 'claude' ? 'Claude' : 'Gemini'
    const names = matched[1].split(',').map((name) => name.trim()).filter((name) => name && !/\bgpt\b/i.test(name))
    return names.length ? [`${label} 池：${names.join(', ').slice(0, 200)}`] : []
  }).join('；')
}

/** 這次重置會補滿哪幾條：`Gemini 5 小時＋每週、Claude 每週`。上游沒說就回空字串 */
function bankedScope(bucketIds, groups) {
  const ids = new Set(Array.isArray(bucketIds) ? bucketIds : [])
  return (Array.isArray(groups) ? groups : []).flatMap((group) => {
    const family = familyFor(group?.displayName, '')
    const slots = (Array.isArray(group?.buckets) ? group.buckets : [])
      .filter((bucket) => ids.has(bucket?.bucketId))
      .map((bucket) => slotFor(bucket.window))
    const names = [slots.includes('5h') && '5 小時', slots.includes('weekly') && '每週'].filter(Boolean)
    return family && names.length ? [`${family === 'claude' ? 'Claude' : 'Gemini'} ${names.join('＋')}`] : []
  }).join('、')
}

function bankedBlocked(reset) {
  if (reset.claimable === true) return ''
  const reason = String(reset.ineligibleReason || '')
  if (reason.endsWith('USAGE_BELOW_THRESHOLD')) return 'belowThreshold'
  return reason.endsWith('PLAN_MANAGER_ONLY') ? 'planManagerOnly' : 'notClaimable'
}

/**
 * 重置次數（agy 叫 banked reset）。欄位照 agy 1.6.4 內嵌的 protobuf 描述檔 `QuotaSummaryBankedReset`；
 * 沒有重置的帳號整個 `bankedResets` 不會出現（2026-12-25 實測），那時回 null、面板不顯示這一塊。
 * proto3 的 JSON 會省略 0／false：沒有 `remainingCount` 又不能用的就是用完了，不列。
 */
function parseBankedResets(summary) {
  if (!Array.isArray(summary?.bankedResets)) return null
  const credits = summary.bankedResets.flatMap((reset) => {
    if (typeof reset?.resetId !== 'string' || !reset.resetId) return []
    const remaining = Number(reset.remainingCount)
    const count = Number.isInteger(remaining) && remaining > 0 ? remaining : reset.claimable === true ? 1 : 0
    if (!count) return []
    return [{
      id: reset.resetId,
      title: typeof reset.displayLabel === 'string' ? reset.displayLabel : '',
      expiresAt: typeof reset.expireTime === 'string' ? reset.expireTime : '',
      count,
      scope: bankedScope(reset.bucketIds, summary.groups),
      blocked: bankedBlocked(reset)
    }]
  })
  return { available: credits.reduce((sum, credit) => sum + credit.count, 0), credits }
}

function applyAntigravityQuota({ summary, models, tier, nowMs }) {
  const account = createBaseAccount('antigravity', nowMs)
  const slots = parseQuotaSummary(summary)
  parseModelsFallback(models, slots, nowMs)
  account.status = 'available'
  account.accuracy = 'official'
  account.planName = tier ? `Antigravity ${String(tier).slice(0, 120)}` : 'Antigravity'
  // 上游口徑（2026-11-24 實測）：Gemini 與 Claude 兩池，同池模型共用 5 小時與每週兩道上限，
  // 依 token 成本比例扣（貴的模型扣得快）；Argon 已併進 Gemini 池，不再有獨立每週池
  const pools = poolModelsText(summary)
  account.notes = `已從 Google cloudcode-pa API（Antigravity）讀取真實額度。Gemini 與 Claude 各一池，同池共用 5 小時與每週額度，依 token 成本比例扣${pools ? `（${pools}）` : ''}。`
  account.windows = windowsFromSlots(slots)
  if (!account.windows.length) {
    account.status = 'connected'
    account.notes = 'Antigravity 已連線，但沒有回傳 Claude／Gemini 額度。'
  }
  const resetCredits = parseBankedResets(summary)
  if (resetCredits) account.resetCredits = resetCredits
  return normalizeAccount(account)
}

/**
 * 這輪沒回的那幾道，上次的還沒過重置時間就先留著；過了、或從來沒有過就不畫
 * （有的方案本來就沒有那一道，補成「已用盡」是騙人）。
 */
function mergeExpectedWindows(current, previous, nowMs) {
  return EXPECTED_WINDOWS.flatMap(([id, label, kind]) => {
    const fresh = current.find((window) => window.id === id)
    if (fresh) return [{ ...fresh }]
    const cached = previous?.windows?.find((window) => window.id === id)
    return cached && Date.parse(cached.resetAt) > nowMs ? [{ ...cached, id, label, kind }] : []
  })
}

function antigravityHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': USER_AGENT
  }
}

async function refreshAccessToken(refreshToken, env, fetchImpl) {
  const clientId = typeof env?.ANTIGRAVITY_CLIENT_ID === 'string'
    ? env.ANTIGRAVITY_CLIENT_ID.trim()
    : ''
  const clientSecret = typeof env?.ANTIGRAVITY_CLIENT_SECRET === 'string'
    ? env.ANTIGRAVITY_CLIENT_SECRET.trim()
    : ''
  if (!clientId || !clientSecret) return ''
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  })
  const response = await fetchJson(ENDPOINTS.googleOauth, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
    body,
    fetchImpl,
    stopStatuses: [400, 401, 403]
  })
  return typeof response.access_token === 'string' ? response.access_token.trim() : ''
}

async function fetchLoadCodeAssist(token, fetchImpl, log) {
  for (const base of ENDPOINTS.antigravityBases) {
    try {
      const data = await fetchJson(`${base}/v1internal:loadCodeAssist`, {
        method: 'POST',
        headers: antigravityHeaders(token),
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
        fetchImpl
      })
      const project = typeof data.cloudaicompanionProject === 'string'
        ? data.cloudaicompanionProject.split('/').filter(Boolean).at(-1) || ''
        : ''
      const tier = data?.paidTier?.name || data?.paidTier?.id || data?.currentTier?.name || ''
      return { project, tier: typeof tier === 'string' ? tier : '' }
    } catch (error) {
      log(`antigravity: loadCodeAssist ${base} failed ${error.status ? `HTTP ${error.status}` : error.code}`)
    }
  }
  return { project: '', tier: '' }
}

/** 叫 agy CLI 自己續期；跟 AGY 反代共用同一個冷卻與 in-flight，兩邊不會各開一個 agy（晚載避免循環 require） */
function renewViaAgyCli(env) {
  return require('../agy/credential').renewViaCli(env)
}

/**
 * 換一顆新 access token：有設 OAuth client 就自己換；沒有（一般情況）就叫 agy 續期再重讀憑證。
 * 換不到回空字串。`useCli` 為 false 時只試自己換，不叫 agy。
 */
async function renewAccessToken(credential, { env, fetchImpl, log, readCredential, renewViaCli }, useCli = true) {
  try {
    const fresh = await refreshAccessToken(credential.refreshToken, env, fetchImpl)
    if (fresh) {
      log('antigravity: access token refreshed')
      return fresh
    }
  } catch (error) {
    log(`antigravity: refresh failed ${error.status ? `HTTP ${error.status}` : error.code}`)
  }
  if (!useCli) return ''
  await renewViaCli(env)
  const next = parseCredential((await readCredential()) || '')
  if (!next || next.accessToken === credential.accessToken) {
    log('antigravity: refresh unavailable')
    return ''
  }
  log('antigravity: token refreshed via agy CLI')
  return next.accessToken
}

function projectBodies(project) {
  return project ? [{ project }, {}] : [{}]
}

async function fetchAcrossBases(endpoint, token, project, fetchImpl, log, required) {
  let lastError = null
  for (const base of ENDPOINTS.antigravityBases) {
    for (const body of projectBodies(project)) {
      try {
        return await fetchJson(`${base}/v1internal:${endpoint}`, {
          method: 'POST',
          headers: antigravityHeaders(token),
          body: JSON.stringify(body),
          fetchImpl
        })
      } catch (error) {
        lastError = error
        log(`antigravity: ${endpoint} ${base} failed ${error.status ? `HTTP ${error.status}` : error.code}`)
        if (error.status === 401) throw error
        if (error.status !== 403) break
      }
    }
  }
  if (required) throw lastError || new Error(`${endpoint} unavailable`)
  return null
}

async function syncQuota(token, fetchImpl, log) {
  const { project, tier } = await fetchLoadCodeAssist(token, fetchImpl, log)
  const summary = await fetchAcrossBases(
    'retrieveUserQuotaSummary', token, project, fetchImpl, log, false
  )
  const models = await fetchAcrossBases(
    'fetchAvailableModels', token, project, fetchImpl, log, false
  )
  return { summary, models, tier }
}

async function syncAntigravity({
  env = process.env,
  nowMs = Date.now(),
  fetchImpl,
  log = () => {},
  readCredential = readAntigravityCredential,
  renewViaCli = renewViaAgyCli
}) {
  const account = createBaseAccount('antigravity', nowMs)
  const rawCredential = await readCredential()
  const credential = parseCredential(rawCredential || '')
  if (!credential) {
    account.status = 'disconnected'
    account.notes = '找不到 Antigravity 登入憑證，請先在 Antigravity 登入。'
    return normalizeAccount(account)
  }

  const renewDeps = { env, fetchImpl, log, readCredential, renewViaCli }
  let token = credential.accessToken
  let refreshed = false
  if (tokenIsStale(credential.expiry, nowMs)) {
    const useCli = cliRenewDue(credential.expiry, nowMs)
    const fresh = await renewAccessToken(credential, renewDeps, useCli)
    // 這次沒叫 agy 的話，等一下真的 401 還要能叫一次
    refreshed = useCli || !!fresh
    if (fresh) token = fresh
  }

  try {
    let quota
    try {
      quota = await syncQuota(token, fetchImpl, log)
    } catch (error) {
      if (error.status !== 401 || refreshed) throw error
      refreshed = true
      const fresh = await renewAccessToken(credential, renewDeps)
      if (!fresh) throw error
      quota = await syncQuota(fresh, fetchImpl, log)
    }
    // 這裡**不要**先 mergeExpectedWindows：補視窗是 usage/index.js 的工作，
    // 只有它拿得到上一次的快取，也才知道哪幾條是補的（要把 accuracy 降成 estimated）。
    // 只回上游真的給了的視窗。
    return normalizeAccount(applyAntigravityQuota({ ...quota, nowMs }))
  } catch (error) {
    log(`antigravity: quota failed ${error.status ? `HTTP ${error.status}` : error.code || 'unknown'}`)
    account.status = 'connected'
    account.accuracy = 'estimated'
    account.notes = error.status === 401
      ? 'Antigravity 登入已失效，自動續期也沒成功，請在 Antigravity 重新登入一次。'
      : error.status
        ? `Antigravity 額度 API 暫時無法使用（HTTP ${error.status}）。`
        : 'Antigravity 額度 API 暫時無法使用。'
    return normalizeAccount(account)
  }
}

module.exports = {
  antigravityHeaders,
  applyAntigravityQuota,
  fetchLoadCodeAssist,
  mergeExpectedWindows,
  parseBankedResets,
  parseCredential,
  parseModelsFallback,
  parseQuotaSummary,
  normalizeCredentialBlob,
  readAntigravityCredential,
  readAntigravityCredentialDarwin,
  readAntigravityCredentialLinux,
  refreshAccessToken,
  resolveCredentialScriptPath,
  syncAntigravity,
  tokenIsStale,
  cliRenewDue,
  USER_AGENT
}
