'use strict'

/**
 * 一段對話「上下文用了多少、現在用哪個模型與思考強度」（參考 t3code `contextWindow.ts`）。
 * 只讀各家自己存的紀錄，每家寫的地方不一樣：
 *
 * - Codex：`token_count` 事件有用量與上限；`turn_context`／`thread_settings_applied` 有模型與強度。
 * - Claude：最後一則主對話 assistant 的 usage、模型與強度；之後又打 `/model`、`/effort` 換過的，看指令印出來的那行。
 *   紀錄沒有上限，照官方文件寫的各代大小算（見 `claudeWindow`），認不得的就只給用量。
 * - Grok：對話資料夾的 `summary.json`（模型、強度）與 `signals.json`（用量、上限）。
 * - OpenCode：資料庫裡那段對話的模型與最後一則回答的用量；上限要問 CLI，由手機那條（`remote/brain.js`）補。
 * - Antigravity：對話資料庫 `gen_metadata` 最後一列（protobuf，欄位是實測對出來的）。
 */

const path = require('path')
const fsp = require('../raw-fs').promises
const agents = require('./agents')
const { openDb, protoFields } = require('./agent-formats')

/** 一輪的用量一定在尾巴這麼多位元組內（Codex 一筆 token_count 不到 1KB，Claude 一則回答可能很長） */
const TAIL_BYTES = 512 * 1024
/** `agent:id:cwd` → 記錄檔。Codex 找檔要掃整個 sessions 目錄，不能每輪都找一次。 */
const fileCache = new Map()

/** @typedef {{ used: number, max: number | null, model?: string, effort?: string, ultra?: boolean }} Usage `used` 是 0＝還沒開始用 */

const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0)
const parseLine = (line) => { try { return JSON.parse(line) } catch { return null } }

/** 官方文件：Fable 5、Sonnet 5、Haiku 5.5、Opus 4.7 起是 1M，再之前 200K（名稱帶 `[1m]` 的例外） @param {string} model */
function claudeWindow(model) {
  if (/\[1m\]/i.test(model)) return 1_000_000
  const [, family, major, minor] = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model) || []
  if (!family) return null
  const version = Number(major) + Number(minor || 0) / 10
  return version >= { opus: 4.7, sonnet: 5, haiku: 5.5, fable: 5 }[family] ? 1_000_000 : 200_000
}

/** 最後一個符合的先贏；從尾巴往回找 @template T @param {string[]} lines @param {string[]} markers @param {(row: any) => T | null | undefined} read @returns {T | null} */
function lastOf(lines, markers, read) {
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    if (!markers.some((marker) => lines[at].includes(marker))) continue
    const hit = read(parseLine(lines[at]))
    if (hit) return hit
  }
  return null
}

/** @param {string[]} lines @returns {Usage | null} */
function codexContext(lines) {
  const usage = lastOf(lines, ['"token_count"'], (row) => {
    const info = row?.payload?.type === 'token_count' ? row.payload.info : null
    const used = count(info?.last_token_usage?.total_tokens)
    return used ? { used, max: count(info.model_context_window) || null } : null
  })
  const brain = lastOf(lines, ['"turn_context"', '"thread_settings_applied"'], (row) => {
    const settings = row?.type === 'turn_context' ? row.payload : row?.payload?.type === 'thread_settings_applied' ? row.payload.thread_settings : null
    return settings?.model ? { model: String(settings.model), effort: String(settings.effort || settings.reasoning_effort || '') } : null
  })
  return usage || brain ? { used: 0, max: null, ...usage, ...brain } : null
}

const SAID = {
  model: /Set model to\s+[`*]*([^`*\n]+?)[`*]*(?:\s+(?:and|for|with|\()|\s*$)/m,
  effort: /(?:Set effort level to|Effort stays)\s+(low|medium|high|xhigh|max)\b/,
  ultra: /Ultracode (on|off)\b/
}
/** 指令印出來的字：從最後一則回答之後開始找，才是「換過了但還沒說下一句」 */
function claudeSaid(lines) {
  const said = {}
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const line = lines[at]
    // 對話內容也可能提到這幾句話，只認指令自己的輸出
    if (!line.includes('local-command-stdout') && !line.includes('ultra_effort_')) continue
    const row = parseLine(line)
    const words = row?.type === 'user' ? row.message?.content : row?.type === 'system' ? row.content : ''
    const type = row?.attachment?.type
    if (type === 'ultra_effort_enter' || type === 'ultra_effort_exit') said.ultra ??= { at, value: type === 'ultra_effort_enter' }
    if (typeof words !== 'string' || !words.startsWith('<local-command-stdout>')) continue
    const plain = words.replace(/\u001b\[[0-9;]*m/g, '').replace(/<\/?local-command-stdout>/g, '')
    for (const [key, re] of Object.entries(SAID)) {
      const hit = re.exec(plain)?.[1]
      if (hit) said[key] ??= { at, value: key === 'ultra' ? hit === 'on' : hit.trim() }
    }
  }
  return said
}

/** @param {string[]} lines @returns {Usage | null} */
function claudeContext(lines) {
  const said = claudeSaid(lines)
  let at = lines.length - 1
  let last = null
  for (; at >= 0 && !last; at -= 1) {
    if (!lines[at].includes('"usage"')) continue
    const row = parseLine(lines[at])
    if (row?.type !== 'assistant' || row.isSidechain || row.message?.model === '<synthetic>') continue
    const { usage } = row.message || {}
    const used = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'].reduce((sum, key) => sum + count(usage?.[key]), 0)
    if (used) last = { used, model: String(row.message.model || ''), effort: String(row.effort || '') }
  }
  if (!last && !Object.keys(said).length) return null
  const later = (key) => (said[key] && said[key].at > at ? said[key].value : '')
  const model = later('model') || last?.model || ''
  return { used: last?.used || 0, max: claudeWindow(model) ?? claudeWindow(last?.model || ''), model, effort: later('effort') || last?.effort || '', ultra: said.ultra?.value === true }
}

/** @param {'claude' | 'codex'} agent @param {string} text 記錄檔尾巴（第一行可能被切掉一半） @returns {Usage | null} */
const parseContextTail = (agent, text) => (agent === 'codex' ? codexContext : claudeContext)(String(text || '').split('\n'))

async function readTail(file) {
  const handle = await fsp.open(file, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    await handle.read(buf, 0, buf.length, start)
    return buf.toString('utf8')
  } finally {
    await handle.close()
  }
}

/** @param {string} file 對話資料夾裡的任一個檔 @returns {Promise<Usage>} */
async function grokContext(file) {
  const read = async (name) => parseLine(await fsp.readFile(path.join(path.dirname(file), name), 'utf8').catch(() => '')) || {}
  const [summary, signals] = await Promise.all([read('summary.json'), read('signals.json')])
  return { used: count(signals.contextTokensUsed), max: count(signals.contextWindowTokens) || null, model: String(summary.current_model_id || ''), effort: String(summary.reasoning_effort || '') }
}

/** @param {string} file @param {(db: any) => Usage | null} read */
function fromDb(file, read) {
  const db = openDb(file)
  if (!db) return null
  try { return read(db) } catch (error) {
    // CLI 改版換了表格：當作沒有，不要讓整頁壞掉
    console.warn('[context] 讀不到對話資料庫：', error?.code || error?.message)
    return null
  } finally { db.close() }
}

/** @param {any} db @param {string} sessionId @returns {Usage | null} */
function openCodeContext(db, sessionId) {
  const chosen = parseLine(db.prepare('SELECT model FROM session_v2 WHERE id = ?').get(sessionId)?.model || '')
  const last = parseLine(db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND json_extract(data, '$.tokens.input') IS NOT NULL ORDER BY seq DESC LIMIT 1").get(sessionId)?.data || '')
  const model = chosen || last?.model
  const { input, output, reasoning, cache } = last?.tokens || {}
  return { used: [input, output, reasoning, cache?.read, cache?.write].reduce((sum, value) => sum + count(value), 0), max: null, model: model ? `${model.providerID}/${model.id}` : '', effort: String(model?.variant || '') }
}

const AGY_EFFORTS = { 'extra high': 'xhigh', extra: 'xhigh' }
/** 欄位（實測）：1.21 名稱（強度）、1.19 模型代號、1.9.10.1 用量、1.9.10.4 上限 @param {any} db @returns {Usage | null} */
function agyContext(db) {
  const row = db.prepare('SELECT data FROM gen_metadata WHERE length(data) < 33554432 ORDER BY idx DESC LIMIT 1').get()
  if (!row) return null
  const dig = (input, [field, ...rest]) => {
    const value = protoFields(input, true).find((item) => item.field === field)?.value
    return rest.length && Buffer.isBuffer(value) ? dig(value, rest) : value
  }
  const label = String(dig(row.data, [1, 21]) || '')
  const said = /\(([^()]+)\)$/.exec(label)?.[1].toLowerCase() || ''
  return { used: count(dig(row.data, [1, 9, 10, 1])), max: count(dig(row.data, [1, 9, 10, 4])) || null, model: String(dig(row.data, [1, 19]) || ''), effort: AGY_EFFORTS[said] || said }
}

/** @param {string} agent @param {string} file @param {string} sessionId @returns {Promise<Usage | null>} */
async function read(agent, file, sessionId) {
  if (agent === 'grok') return grokContext(file)
  if (agent === 'opencode') return fromDb(file, (db) => openCodeContext(db, sessionId))
  if (agent === 'agy') return fromDb(file, agyContext)
  return parseContextTail(/** @type {any} */ (agent), await readTail(file))
}

/**
 * @param {string} projectPath
 * @param {string} agent
 * @param {string} sessionId
 * @returns {Promise<Usage | null>}
 */
async function contextUsage(projectPath, agent, sessionId) {
  const key = `${agent}:${sessionId}:${projectPath}`
  for (const fresh of [false, true]) {
    let file = fresh ? '' : fileCache.get(key)
    if (!file) {
      const found = await agents.findSessionFile(projectPath, agent, sessionId).catch((error) => {
        // agy 的對話歸在它自己的工作區，跟終端機的資料夾可以不同
        const owned = agents.ownedConversation(agent, sessionId)
        if (owned) return owned
        throw error
      })
      file = found.file
      fileCache.set(key, file)
    }
    try {
      return await read(agent, file, sessionId)
    } catch (error) {
      // 記錄被搬進 archived_sessions 之類：清快取重找一次
      fileCache.delete(key)
      if (fresh || error?.code !== 'ENOENT') throw error
    }
  }
  return null
}

module.exports = { contextUsage, parseContextTail, readContext: read }
