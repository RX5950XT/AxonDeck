'use strict'

const fs = require('../raw-fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { pipeline } = require('stream')
const { fileURLToPath, pathToFileURL } = require('url')

function openDb(file) {
  if (!fs.existsSync(file)) return null
  try { return new (require('node:sqlite').DatabaseSync)(file, { readOnly: true, allowExtension: false }) }
  catch { return null }
}

// OpenCode 2 把對話搬到 session_v2／session_message，舊表不再寫入。
// 回答的內容早期嵌在 data.content；2.6 起另存 session_part（一段一列），data.content 留空。
const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
const opencodeV2 = (db) => hasTable(db, 'session_v2')

/** OpenCode 沒取到標題（模型出錯就不會取）的對話，拿第一句使用者的話當標題的子查詢 */
function opencodePrompt(db) {
  return opencodeV2(db)
    ? "(SELECT substr(json_extract(data, '$.text'), 1, 500) FROM session_message WHERE session_id = s.id AND type = 'user' ORDER BY rowid LIMIT 1)"
    : `(SELECT substr(json_extract(p.data, '$.text'), 1, 500) FROM message m JOIN part p ON p.message_id = m.id
         WHERE m.session_id = s.id AND json_extract(m.data, '$.role') = 'user' AND json_extract(p.data, '$.type') = 'text' ORDER BY m.rowid, p.rowid LIMIT 1)`
}

// 轉成 1.x 的 message＋parts 形狀，讓下游同一套邏輯處理；synthetic／system／compaction 不算對話。
function opencodeV2Message(type, data, stored) {
  if (type === 'user') return { message: { role: 'user', time: data?.time }, parts: [{ type: 'text', text: String(data?.text || '') }] }
  if (type !== 'assistant') return null
  const content = Array.isArray(data?.content) && data.content.length ? data.content : stored()
  const parts = content.map(p => p?.type === 'tool' ? { type: 'tool', callID: p.id, tool: p.name, state: p.state } : p)
  return { message: { role: 'assistant', time: data?.time, finish: data?.finish }, parts }
}

function dataPaths() {
  return {
    grok: process.env.GROK_HOME || path.join(os.homedir(), '.grok'),
    opencode: path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'opencode', 'opencode.db'),
    agy: process.env.AGY_HOME || path.join(os.homedir(), '.gemini/antigravity-cli')
  }
}

/** `history.jsonl` 解析結果，檔案沒變就重用（側欄每 5 秒掃一次） */
let agyHistory = { sig: '', rows: [] }

async function agyHistoryRows(home) {
  const file = path.join(home, 'history.jsonl')
  const stat = await fs.promises.stat(file).catch(() => null)
  if (!stat) return []
  const sig = `${file}:${stat.mtimeMs}:${stat.size}`
  if (agyHistory.sig === sig) return agyHistory.rows
  const seen = new Map()
  for (const line of (await fs.promises.readFile(file, 'utf8')).split('\n')) {
    let row; try { row = JSON.parse(line) } catch { continue }
    if (typeof row?.conversationId !== 'string' || typeof row.workspace !== 'string') continue
    seen.set(`${row.conversationId}|${row.workspace}`, [row.workspace, row.conversationId])
  }
  agyHistory = { sig, rows: [...seen.values()] }
  return agyHistory.rows
}

/**
 * 在這個資料夾講過話的 agy 對話。agy 有些對話不記工作區（`workspace_uris` 是空字串，2026-12-25 實測），
 * 只能從它的輸入歷史與「每個資料夾最後開的對話」認回來。
 */
async function agyIdsIn(project, samePath, home) {
  let last = {}
  try { last = JSON.parse(await fs.promises.readFile(path.join(home, 'cache', 'last_conversations.json'), 'utf8')) || {} } catch { /* 沒有就只看輸入歷史 */ }
  const rows = [...await agyHistoryRows(home), ...Object.entries(last)]
  return [...new Set(rows.filter(([dir, id]) => typeof id === 'string' && samePath(dir, project)).map(([, id]) => id))]
}

async function extraSessions(project, samePath, idRe, sessionId = '', titledOnly = false) {
  const roots = dataPaths(), out = []
  for (const archive of ['sessions', 'archived_sessions']) {
    const parent = path.join(roots.grok, archive)
    const directories = await fs.promises.readdir(parent, { withFileTypes: true }).catch(() => [])
    for (const directory of directories) {
    if (!directory.isDirectory() || directory.isSymbolicLink()) continue
    let cwd; try { cwd = decodeURIComponent(directory.name) } catch { continue }
    if (!samePath(cwd, project)) continue
    const dir = path.join(parent, directory.name)
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !idRe.test(entry.name) || (sessionId && entry.name !== sessionId)) continue
      const full = path.join(dir, entry.name)
      let summary
      try { summary = JSON.parse(await fs.promises.readFile(path.join(full, 'summary.json'), 'utf8')) } catch { continue }
      if (!samePath(summary?.info?.cwd, project) || summary?.info?.id !== entry.name) continue
      // 子代理的紀錄跟真的對話放在一起，列出來會把名額佔滿
      if (!sessionId && String(summary.session_kind || '').startsWith('subagent')) continue
      const file = path.join(full, 'chat_history.jsonl')
      const stat = await fs.promises.stat(file).catch(() => null)
      if (stat && !(titledOnly && !summary.session_summary)) out.push({ agent: 'grok', id: entry.name, title: summary.session_summary || '', mtime: stat.mtimeMs, file, home: roots.grok })
    }
    }
  }
  for (const agent of ['opencode', 'agy']) {
    const file = agent === 'agy' ? path.join(roots.agy, 'conversation_summaries.db') : roots.opencode
    const agyIds = agent === 'agy' ? await agyIdsIn(project, samePath, roots.agy) : []
    const db = openDb(file)
    if (!db) continue
    try {
      const sql = agent === 'agy'
        // 沒標題但真的有人打過字的（agyIds）用第一句當標題；其餘沒標題的是 `agy -p` 之類程式代跑的
        ? `SELECT conversation_id AS id,coalesce(nullif(title, ''), preview) AS title,workspace_uris,last_modified_time FROM conversation_summaries
           WHERE parent_conversation_id = '' AND (?1 = '' OR conversation_id = ?1)
             AND (?2 = 0 OR coalesce(title, '') <> '' OR (preview <> '' AND conversation_id IN (SELECT value FROM json_each(?4))))
             AND CASE WHEN json_valid(workspace_uris) THEN EXISTS (SELECT 1 FROM json_each(workspace_uris) WHERE lower(value) = lower(?3))
               ELSE workspace_uris = '' AND conversation_id IN (SELECT value FROM json_each(?4)) END
           ORDER BY last_modified_time DESC LIMIT 30`
        : `SELECT * FROM (SELECT id,directory,time_updated,
             CASE WHEN coalesce(title, '') = '' OR title GLOB 'New session - *' THEN ${opencodePrompt(db)} ELSE title END AS title
             FROM ${opencodeV2(db) ? 'session_v2' : 'session'} AS s WHERE parent_id IS NULL AND (?1 = '' OR id = ?1)
             AND lower(rtrim(replace(directory, char(92), '/'), '/')) = lower(?3))
           WHERE ?2 = 0 OR coalesce(title, '') <> ''
           ORDER BY time_updated DESC LIMIT 30`
      const location = agent === 'agy' ? pathToFileURL(project).href : project.replace(/\\/g, '/').replace(/\/+$/, '')
      for (const row of db.prepare(sql).iterate(sessionId, titledOnly ? 1 : 0, location, ...(agent === 'agy' ? [JSON.stringify(agyIds)] : []))) {
        if (!idRe.test(row.id)) continue
        let inside = samePath(row.directory, project)
        if (agent === 'agy' && !row.workspace_uris) inside = agyIds.includes(row.id)
        else if (agent === 'agy') { try { inside = JSON.parse(row.workspace_uris).some(uri => samePath(fileURLToPath(uri), project)) } catch { inside = false } }
        if (!inside) continue
        out.push({ agent, id: row.id, title: row.title || '', mtime: agent === 'agy' ? Date.parse(row.last_modified_time) : row.time_updated, home: agent === 'agy' ? roots.agy : path.dirname(file), file: agent === 'agy' ? path.join(roots.agy, 'conversations', row.id + '.db') : file })
      }
    } finally { db.close() }
  }
  return out
}

// Antigravity CLI 的 steps.step_payload 是 protobuf；只讀已實測的對話／工具欄位。`numbers`＝整數欄位也要（`value` 就是那個數字）
function protoFields(input, numbers = false) {
  const b = Buffer.from(input || []), out = []; let i = 0
  const number = () => { let n = 0, shift = 0, byte; do { if (i >= b.length || shift > 63) throw Error('BAD_PROTO'); byte = b[i++]; n += (byte & 127) * 2 ** shift; shift += 7 } while (byte & 128); return n }
  while (i < b.length) {
    const key = number(), wire = key % 8, field = Math.floor(key / 8)
    if (!field) throw Error('BAD_PROTO')
    if (wire === 0) { const value = number(); if (numbers) out.push({ field, value }); continue }
    if (wire === 1 || wire === 5) { i += wire === 1 ? 8 : 4; continue }
    if (wire !== 2) throw Error('BAD_PROTO')
    const length = number(); if (i + length > b.length) throw Error('BAD_PROTO')
    out.push({ field, value: b.subarray(i, i + length) }); i += length
  }
  return out
}

function agyTurns(row) {
  const fields = protoFields(row.step_payload)
  if (row.step_type !== 14 && row.step_type !== 15) {
    const metadata = fields.find(x => x.field === 5)
    const parts = metadata ? protoFields(metadata.value) : []
    const call = parts.find(x => x.field === 4)
    if (!call) return []
    const tool = protoFields(call.value), name = tool.find(x => x.field === 2)?.value.toString('utf8') || 'tool'
    const summary = parts.filter(x => x.field === 30 || x.field === 31).map(x => x.value.toString('utf8')).join('\n')
    return [{ role: 'assistant', text: '', tools: [{ name: `${name} · 結果`, detail: summary || '這份工具結果未以明文儲存。' }] }]
  }
  const payload = fields.find(x => x.field === (row.step_type === 14 ? 19 : 20))
  if (!payload || ![14, 15].includes(row.step_type)) return []
  const parts = protoFields(payload.value), get = n => parts.find(x => x.field === n)?.value.toString('utf8') || ''
  if (row.step_type === 14) return get(2) ? [{ role: 'user', text: get(2) }] : []
  const out = [], text = get(1) || get(8), thought = get(3)
  if (thought) out.push({ role: 'assistant', text: thought, thought: true })
  if (text) out.push({ role: 'assistant', text })
  for (const part of parts.filter(x => x.field === 7)) {
    const tool = protoFields(part.value), getTool = n => tool.find(x => x.field === n)?.value.toString('utf8') || ''
    out.push({ role: 'assistant', text: '', tools: [{ name: getTool(2) || 'tool', detail: getTool(3) }] })
  }
  return out
}

function textParts(content) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter(p => ['text', 'input_text', 'output_text', 'thinking', 'reasoning'].includes(p?.type)).map(p => p.text || p.thinking || '').join('\n') : ''
}

function logTurns(agent, obj) {
  if (agent === 'codex') {
    const p = obj.type === 'response_item' ? obj.payload : obj
    if (p?.type === 'function_call' || p?.type === 'custom_tool_call') return [{ role: 'assistant', text: '', tools: [{ name: p.name || 'tool', detail: typeof p.arguments === 'string' ? p.arguments : p.input || '' }] }]
    if (['function_call_output', 'custom_tool_call_output'].includes(p?.type)) return [{ role: 'assistant', text: '', tools: [{ name: '工具結果', detail: typeof p.output === 'string' ? p.output : JSON.stringify(p.output || '') }] }]
    if (p?.type === 'reasoning') return (p.summary || []).filter(x => x.text).map(x => ({ role: 'assistant', text: x.text, thought: true }))
    if (!['user', 'assistant', 'tool'].includes(p?.role)) return []
    const text = textParts(p.content), tools = (p.tool_calls || []).map(c => ({ name: c.name || c.function?.name || 'tool', detail: c.arguments || c.function?.arguments || '' }))
    return text || tools.length ? [{ role: p.role === 'user' ? 'user' : 'assistant', text, tools }] : []
  }
  if (obj.type === 'tool_result') return [{ role: 'assistant', text: '', tools: [{ name: '工具結果', detail: textParts(obj.content) }] }]
  if (obj.type === 'reasoning') return (obj.summary || []).filter(x => x.text).map(x => ({ role: 'assistant', text: x.text, thought: true }))
  if (!['user', 'assistant', 'tool'].includes(obj.type)) return []
  const content = agent === 'claude' ? obj.message?.content : obj.content
  let text = textParts(content)
  if (agent === 'grok' && obj.type === 'user') {
    const query = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(text)
    if (query) text = query[1]
    else if (text.startsWith('<user_info>')) return []
  }
  const tools = Array.isArray(content) ? content.filter(p => ['tool_use', 'tool_result'].includes(p?.type)).map(p => ({ name: p.name || '工具結果', detail: p.type === 'tool_result' ? textParts(p.content) : JSON.stringify(p.input || {}) })) : []
  tools.push(...(obj.tool_calls || []).map(c => ({ name: c.name || 'tool', detail: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments || {}) })))
  return text || tools.length ? [{ role: obj.type === 'user' && !tools.length ? 'user' : 'assistant', text, tools }] : []
}

/** 完整記錄照發生的順序：想的、說的、做的各自一塊（`id` 拿來把工具跟結果對起來） */
function opencodeTurns(role, parts) {
  return parts.flatMap(p => {
    if (p?.type === 'tool') return [{ role, text: '', tools: [{ id: p.callID || '', name: p.tool || 'tool', detail: JSON.stringify(p.state || {}) }] }]
    const text = textParts([p])
    return text ? [{ role, text, ...(p.type === 'reasoning' ? { thought: true } : {}) }] : []
  })
}

/** 從 offset 開始一段一段讀；`.zst`（Codex 壓過的舊對話）的 offset 是解開後的位置，只能從頭解到那裡 */
async function* fileChunks(file, offset) {
  if (!file.endsWith('.zst')) { yield* fs.createReadStream(file, { start: offset }); return }
  let position = 0
  // 錯誤會由 for await 丟出來，callback 只是 pipeline 規定要給
  for await (const chunk of pipeline(fs.createReadStream(file), zlib.createZstdDecompress(), () => {})) {
    if (position + chunk.length > offset) yield chunk.subarray(Math.max(0, offset - position))
    position += chunk.length
  }
}

async function* jsonRecords(file, offset = 0) {
  let position = offset, start = offset, pending = []
  for await (const chunk of fileChunks(file, offset)) {
    let from = 0, newline
    while ((newline = chunk.indexOf(10, from)) !== -1) {
      pending.push(chunk.subarray(from, newline)); const next = position + newline + 1
      yield { offset: start, next, value: Buffer.concat(pending).toString('utf8') }
      pending = []; start = next; from = newline + 1
    }
    pending.push(chunk.subarray(from)); position += chunk.length
  }
  if (position > start) yield { offset: start, next: position, value: Buffer.concat(pending).toString('utf8') }
}

/** 導覽用純對話；舊的完整記錄檢視仍保留思考與工具。 */
function conversationTurns(agent, obj) {
  const message = agent === 'codex' ? (obj.type === 'response_item' ? obj.payload : null)
    : agent === 'claude' ? obj.message : obj
  const role = agent === 'codex' ? message?.role : obj.type
  if (!['user', 'assistant'].includes(role) || !message) return []
  if (obj.isMeta || obj.isCompactSummary || obj.isSidechain) return []
  if (agent === 'claude' && role === 'assistant' && message.stop_reason && message.stop_reason !== 'end_turn') return []
  if (role === 'assistant' && message.channel && message.channel !== 'final') return []
  if (role === 'assistant' && message.phase && message.phase !== 'final_answer') return []
  const content = message.content
  if (Array.isArray(content) && content.some(p => ['tool_use', 'tool_result'].includes(p?.type))) return []
  if (message.tool_calls?.length || obj.tool_calls?.length) return []
  const clean = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(p => ['text', 'input_text', 'output_text'].includes(p?.type)) : []
  const safe = agent === 'codex' ? { ...obj, payload: { ...message, content: clean } }
    : agent === 'claude' ? { ...obj, message: { ...message, content: clean } } : { ...obj, content: clean }
  return logTurns(agent, safe).filter(turn => turn.text && !turn.tools?.length && !turn.thought
    && (turn.role !== 'user' || !/^(?:# AGENTS\.md instructions|<environment_context>|<local-command|<command-name>|Caveat: The messages below|<system-reminder>)/i.test(turn.text.trim())))
}

async function* records(found, agent, offset, conversationOnly = false) {
  if (agent !== 'agy' && agent !== 'opencode') {
    for await (const record of jsonRecords(found.file, offset)) {
      let value; try { value = JSON.parse(record.value) } catch { continue }
      yield { ...record, turns: conversationOnly ? conversationTurns(agent, value) : logTurns(agent, value) }
    }
    return
  }
  const db = openDb(found.file)
  if (!db) throw Object.assign(new Error('SESSION_UNAVAILABLE'), { code: 'SESSION_UNAVAILABLE', userMessage: '這份對話記錄目前無法讀取，請稍後再試' })
  try {
    const v2 = agent === 'opencode' && opencodeV2(db)
    const sql = agent === 'agy' ? 'SELECT idx,step_type,step_payload FROM steps WHERE idx >= ? ORDER BY idx'
      : v2 ? 'SELECT rowid,id,type,data FROM session_message WHERE session_id = ? AND rowid >= ? ORDER BY rowid'
        : 'SELECT rowid,id,data FROM message WHERE session_id = ? AND rowid >= ? ORDER BY rowid'
    const partRows = v2 && hasTable(db, 'session_part') ? db.prepare('SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal') : null
    for (const row of db.prepare(sql).iterate(...(agent === 'agy' ? [offset] : [found.id, offset]))) {
      let turns = []
      const entry = agent === 'agy' ? null : v2 ? opencodeV2Message(row.type, JSON.parse(row.data), () => (partRows?.all(row.id) || []).map(p => JSON.parse(p.data)))
        : { message: JSON.parse(row.data), parts: db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY time_created,id').all(row.id).map(p => JSON.parse(p.data)) }
      if (agent === 'agy') turns = agyTurns(row).filter(t => !conversationOnly || (!t.thought && !t.tools?.length))
      else if (entry) {
        const { message, parts } = entry
        const role = message.role === 'user' ? 'user' : 'assistant'
        const text = conversationOnly ? textParts(parts.filter(p => p.type === 'text' && !p.synthetic && !p.ignored)) : ''
        const pending = message.role === 'assistant' && !message.time?.completed
        if (conversationOnly && message.role !== 'user' && !pending && (message.role !== 'assistant' || ['tool-calls', 'unknown'].includes(message.finish))) continue
        turns = conversationOnly ? (text ? [{ role, text, tools: [] }] : []) : opencodeTurns(role, parts)
      }
      const n = agent === 'agy' ? row.idx : row.rowid
      yield { offset: n, next: n + 1, turns }
    }
  } finally { db.close() }
}

const AGY_DB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 終端機目錄和 AGY 工作區可以不同。只接受這個家目錄裡、路徑沒有跳出去的對話庫。 */
function agyOwnedFile(sessionId) {
  if (!AGY_DB_ID.test(String(sessionId || ''))) return null
  const home = dataPaths().agy
  const dir = path.join(home, 'conversations')
  let real, parent, stat
  try {
    real = fs.realpathSync.native(path.join(dir, `${sessionId}.db`))
    parent = fs.realpathSync.native(dir)
    stat = fs.statSync(real)
  } catch { return null }
  if (!stat.isFile() || path.dirname(real).toLowerCase() !== parent.toLowerCase()) return null
  return { file: real, home, id: sessionId, mtime: stat.mtimeMs }
}

module.exports = { openDb, extraSessions, records, protoFields, logTurns, conversationTurns, dataPaths, agyOwnedFile }
