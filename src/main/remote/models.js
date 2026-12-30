'use strict'

/**
 * 手機「選模型」用的清單，一律問各家 CLI 自己：Codex、Grok 讀它們存在電腦上的模型表，
 * Claude Code、Antigravity、OpenCode 叫它列出來。每列 `{ id, label, efforts, effort?, note?, old?, match?, variants? }`：
 * `effort`＝這個模型的預設強度；`old`＝舊版，手機先收起來；`match`＝對話紀錄裡會寫的完整代號；
 * `variants`＝思考強度是模型名稱的一部分時，強度 → 要送的名稱；`ultra`、`fast`＝能不能開 UltraCode、快速模式；`window`＝上下文多大。
 */

const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { execFile, spawn } = require('child_process')

const ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
const KEEP_MS = 10 * 60 * 1000
const ASK_MS = 20 * 1000
const byOrder = (list) => ORDER.filter((name) => list.includes(name))
const homeOf = (own, name) => (own || '').trim() || path.join(os.homedir(), name)
const readCache = async (dir) => JSON.parse(await fs.readFile(path.join(dir, 'models_cache.json'), 'utf8')).models

async function codex() {
  const rows = await readCache(homeOf(process.env.CODEX_HOME, '.codex'))
  return rows.filter((row) => row.visibility === 'list').sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((row) => ({
      id: String(row.slug), label: String(row.display_name || row.slug), effort: String(row.default_reasoning_level || ''),
      efforts: byOrder((row.supported_reasoning_levels || []).map((level) => level.effort)), fast: Boolean(row.service_tiers?.length)
    }))
}

async function grok() {
  const rows = Object.values(await readCache(homeOf(process.env.GROK_HOME, '.grok'))).map((row) => row.info).filter((row) => row && !row.hidden)
  return rows.map((row) => ({ id: String(row.id), label: String(row.name || row.id), effort: String(row.reasoning_effort || ''), efforts: byOrder((row.reasoning_efforts || []).map((level) => level.value)) }))
}

/**
 * 打個招呼就會回這個帳號能用的模型與強度；沒送出訊息，不花額度。
 * `--setting-sources ''`＝不跑使用者的 hooks。
 * @returns {Promise<any[]>}
 */
function askClaude() {
  const exe = require('../usage/claude-accounts').findClaude(os.homedir(), process.env)
  if (!exe) return Promise.resolve([])
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''],
      { cwd: os.homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const done = (finish, value) => { clearTimeout(timer); child.kill(); finish(value) }
    const timer = setTimeout(() => done(reject, new Error('TIMEOUT')), ASK_MS)
    let rest = ''
    child.once('error', (error) => done(reject, error))
    child.once('exit', () => done(reject, new Error('EXITED')))
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8').on('data', (text) => {
      const lines = (rest + text).split('\n')
      rest = lines.pop() || ''
      const reply = lines.filter((line) => line.includes('"control_response"')).map((line) => { try { return JSON.parse(line) } catch { return null } }).find(Boolean)
      if (reply) done(resolve, reply.response?.response?.models || [])
    })
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`)
  })
}
/** UltraCode 要開著動態工作流程才有；使用者明確關掉的就不列 */
async function workflowsOn() {
  const file = path.join(homeOf(process.env.CLAUDE_CONFIG_DIR, '.claude'), 'settings.json')
  try { return JSON.parse(await fs.readFile(file, 'utf8')).enableWorkflows !== false } catch { return true }
}
async function claude() {
  const [rows, ultra] = await Promise.all([askClaude(), workflowsOn()])
  return rows.filter((row) => row.value !== 'default').map((row) => ({
    id: String(row.value), label: String(row.displayName || row.value), old: Boolean(row.overflow), match: String(row.resolvedModel || ''),
    efforts: byOrder(row.supportedEffortLevels || []), ultra: ultra && (row.supportedEffortLevels || []).includes('xhigh'), fast: Boolean(row.supportsFastMode)
  }))
}

/** `agy models` 一行一個 `代號<Tab>名稱 (High)`，同一個模型每種強度各一行 @param {string} text */
function agyRows(text) {
  const rows = new Map()
  for (const line of text.split(/\r?\n/)) {
    const [id, name] = line.split('\t').map((part) => part.trim())
    if (!name) continue
    const effort = /-(none|minimal|low|medium|high|xhigh|max)$/.exec(id)?.[1] || ''
    if (!effort) { rows.set(id, { id, label: name, efforts: [] }); continue }
    const base = id.slice(0, -effort.length - 1)
    const variants = { ...rows.get(base)?.variants, [effort]: id }
    rows.set(base, { id: base, label: name.replace(/\s*\([^()]*\)$/, ''), efforts: byOrder(Object.keys(variants)), variants })
  }
  return [...rows.values()]
}

async function agy() {
  const { agyCliPath, NO_BG_UPDATER } = require('../agy/credential')
  const exe = agyCliPath()
  if (!exe) return []
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['models'], { env: { ...process.env, ...NO_BG_UPDATER }, encoding: 'utf8', timeout: ASK_MS, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(agyRows(stdout))))
    // 留著收不到結尾的輸入管線，它會一直等
    child.stdin?.end()
  })
}

/** 強度的名稱是各模型自己定的，照它給的順序；空字串＝用那個模型的預設 */
async function opencode() {
  const rows = await require('./opencode-api').listModels()
  return rows.filter((row) => row.enabled && row.status !== 'deprecated').map((row) => {
    const levels = (row.variants || []).map((item) => String(item.id)).filter((name) => /^[a-z]{2,12}$/.test(name))
    return { id: `${row.providerID}/${row.id}`, label: String(row.id), note: String(row.name || ''), group: String(row.providerID), efforts: levels.length ? ['', ...levels] : [], window: Number(row.limit?.context) || 0 }
  })
}

const SOURCES = { claude, codex, grok, agy, opencode }
/** @type {Map<string, { at: number, rows: Promise<any[]> }>} */
const kept = new Map()

/** 讀不到就回空的，手機照樣能用預設值開 @param {string} agent @returns {Promise<any[]>} */
function modelsOf(agent) {
  if (!Object.hasOwn(SOURCES, agent)) return Promise.resolve([])
  const old = kept.get(agent)
  if (old && Date.now() - old.at < KEEP_MS) return old.rows
  const rows = SOURCES[agent]().then((found) => {
    // 空的不留著，不然接下來十分鐘選單都打不開
    if (!found.length) kept.delete(agent)
    return found
  }).catch((error) => {
    kept.delete(agent)
    console.warn('[remote] 讀不到模型清單：', agent, error?.code || error?.message)
    return []
  })
  kept.set(agent, { at: Date.now(), rows })
  return rows
}

module.exports = { modelsOf }
