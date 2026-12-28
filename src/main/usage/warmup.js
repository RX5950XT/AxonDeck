'use strict'

/**
 * 5 小時窗口預熱（參考 magpie `provider/warmup_daily.go`、`gateway/claude_warmup.go`）。
 *
 * 5 小時窗口從「第一個請求」才開始算：等開工才送第一句，要整整 5 小時後才重置；先送一句，
 * 開工時窗口早就在倒數，一天多一輪。時間不固定：quota-watch 看到窗口沒在跑（剛重置、還沒開始）
 * 就送一句最小的「hi」，一窗接一窗，使用者只開關每一家。
 * Claude／Codex 用官方 CLI，Antigravity 直接打上游（Gemini、Claude 兩池各自一個窗口，各送一次）。
 * 送過先冷卻（記號存檔，重開 App 不會連送），等額度 API 反映出窗口已經在跑。
 *
 * 只預熱 CLI 目前登入的那個帳號（Claude 多帳號的其他帳號不碰，換帳號要動憑證檔）。
 */

const { spawn } = require('child_process')
const fsp = require('fs').promises

const WINDOW_MS = 5 * 3600_000
const JITTER_MS = 10 * 60_000
/** 送成功後多久不再送：有的窗口從整點起算、不到 5 小時就重置，所以比 5 小時短 */
const SENT_COOLDOWN_MS = 4 * 3600_000
/** 送失敗（沒網路、CLI 壞掉）多久後再試 */
const FAILED_COOLDOWN_MS = 3600_000
const RUN_TIMEOUT_MS = 120_000

/**
 * 要預熱的窗口：`setting` 是設定裡的開關（settings.warmup.<setting>），`key` 是記號。
 * Antigravity 兩池各一個窗口，共用一個開關。
 */
const WARM_TARGETS = Object.freeze([
  { key: 'claude', setting: 'claude', provider: 'claude-code', windowId: 'claude-5h' },
  { key: 'codex', setting: 'codex', provider: 'codex', windowId: 'codex-5h' },
  { key: 'antigravity-gemini', setting: 'antigravity', provider: 'antigravity', windowId: 'antigravity-gemini-5h', pool: 'gemini' },
  { key: 'antigravity-claude', setting: 'antigravity', provider: 'antigravity', windowId: 'antigravity-claude-5h', pool: 'claude' }
].map(Object.freeze))
const WARM_SETTINGS = Object.freeze([...new Set(WARM_TARGETS.map((t) => t.setting))])

/**
 * 這張卡的 5 小時窗口需不需要預熱。只信剛從官方 API 讀到的，讀不到、沿用舊資料的都不送。
 * 沒在跑的樣子：Claude 沒有這格或沒有重置時間；Codex 重置時間永遠是「現在＋整整 5 小時」。
 * 方案沒有 5 小時窗口（Codex 免費）、或每週額度用完了，送也沒用。
 * @returns {boolean}
 */
function needsWarm(account, windowId, nowMs) {
  if (account?.status !== 'available' || account.accuracy !== 'official') return false
  const windows = account.windows || []
  const weekly = windows.find((w) => w.id === windowId.replace(/-5h$/, '-weekly'))
  if (weekly && weekly.used >= weekly.limit && !(Date.parse(weekly.resetAt) <= nowMs)) return false
  const win = windows.find((w) => w.id === windowId)
  if (!win) return account.provider === 'claude-code'
  const reset = Date.parse(win.resetAt)
  if (!Number.isFinite(reset) || reset <= nowMs) return true
  return win.used === 0 && Math.abs(reset - nowMs - WINDOW_MS) <= JITTER_MS
}

/** @param {{ at: number, ok: boolean } | undefined} mark 上次送的記號 */
function coolingDown(mark, nowMs) {
  return nowMs - (mark?.at || 0) < (mark?.ok ? SENT_COOLDOWN_MS : FAILED_COOLDOWN_MS)
}

/** 不帶使用者的 hooks、MCP、工具，也不留對話紀錄；用最便宜的 Haiku */
const COMMANDS = Object.freeze({
  claude: { command: 'claude', args: ['-p', '--output-format', 'json', '--model', 'haiku', '--tools', '',
    '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence'], input: 'hi' },
  // --ephemeral：不留對話紀錄；關掉 MCP 免得為一句 hi 把使用者的 MCP 伺服器全開起來
  codex: { command: 'codex', args: ['exec', '--ephemeral', '--skip-git-repo-check', '-c', 'model_reasoning_effort="low"',
    '-c', 'mcp_servers={}', 'hi'], input: '' }
})

/** Antigravity 先試的便宜模型；Gemini 池用 Hydrogen low（跟連線測試同一顆） */
const AGY_PREFERENCE = Object.freeze({ gemini: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium'] })
const AGY_VARIANT_RANK = ['low', '', 'medium']

/**
 * 某一池拿來送 hi 的模型：可對話、沒淘汰、額度沒歸零；Claude 池挑不思考的 Sonnet、檔位越低越好。
 * @param {Array<object>} models catalog.js 的 models
 * @param {'gemini' | 'claude'} pool
 */
function pickAgyModel(models, pool) {
  const usable = (models || []).filter((m) => m.pool === pool && m.chatCapable && !m.deprecated && !m.image && m.remainingFraction !== 0)
  const preferred = (AGY_PREFERENCE[pool] || []).map((id) => usable.find((m) => m.id === id)).find(Boolean)
  if (preferred) return preferred.id
  const rank = (m) => (AGY_VARIANT_RANK.includes(m.variant) ? AGY_VARIANT_RANK.indexOf(m.variant) : 9) + (/sonnet/i.test(m.id) ? 0 : 10)
  return [...usable].sort((a, b) => rank(a) - rank(b))[0]?.id || ''
}

/**
 * Antigravity：用 CLI 的登入憑證直接打上游送一句 hi（不需要開反向代理）。
 * @param {'gemini' | 'claude'} pool
 */
async function warmAgy(pool, { catalog = require('../agy/catalog'), upstream = require('../agy/upstream') } = {}) {
  const { models } = await catalog.list({})
  const model = pickAgyModel(models, pool)
  if (!model) throw new Error('WARM_NO_MODEL')
  await upstream.once({ inner: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, model,
    signal: AbortSignal.timeout(RUN_TIMEOUT_MS), options: {} })
}

/**
 * 用官方 CLI 送一句 hi。成功＝程序 0 結束；失敗只回固定代碼（輸出可能帶帳號資訊，不外傳）。
 * 工作目錄固定一個：Claude 就算不留紀錄，也會替每個新目錄建 `projects/<目錄>/memory/`，
 * 每次換暫存目錄就會越積越多空資料夾。
 * @param {'claude' | 'codex'} agent
 * @param {{ launch: Function, withPath: Function, cwd: string, spawnImpl?: Function }} deps
 */
async function warm(agent, { launch, withPath, cwd, spawnImpl = spawn }) {
  const spec = COMMANDS[agent]
  if (!spec) throw new Error('BAD_AGENT')
  // 在 Claude Code 裡開 App 時會繼承這些，會讓子 CLI 以為自己是被代跑的
  const env = withPath(Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDECODE$|^CLAUDE_CODE_/i.test(k))))
  await fsp.mkdir(cwd, { recursive: true })
  const target = await launch({ command: spec.command, args: spec.args }, env)
  await new Promise((resolve, reject) => {
    const child = spawnImpl(target.command, target.args, { ...target.options, env, cwd, shell: false, windowsHide: true,
      stdio: [spec.input ? 'pipe' : 'ignore', 'ignore', 'ignore'] })
    const timer = setTimeout(() => { child.kill(); reject(new Error('WARM_TIMEOUT')) }, RUN_TIMEOUT_MS)
    child.once('error', () => { clearTimeout(timer); reject(new Error('WARM_START')) })
    child.once('exit', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('WARM_FAILED')) })
    if (spec.input) {
      child.stdin.on('error', () => {}) // CLI 沒讀完就結束的 EPIPE；成敗看 exit
      child.stdin.end(spec.input)
    }
  })
}

module.exports = { WARM_TARGETS, WARM_SETTINGS, needsWarm, coolingDown, warm, warmAgy, pickAgyModel, COMMANDS }
