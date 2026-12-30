'use strict'

/**
 * 把各家 CLI 的對話紀錄換成手機要畫的一塊一塊：
 * `{ key, kind: 'user' | 'text' | 'think' | 'tool' | 'result' | 'note', ... }`。
 * 工具跟它的結果靠 `id` 對起來（Antigravity 沒有 id，手機就接在上一個還沒有結果的工具後面）。
 */

const formats = require('../workspace/agent-formats')

const TEXT_CHARS = 24000
const DETAIL_CHARS = 6000
const JUNK_RE = /^(?:# AGENTS\.md instructions|<environment_context>|<user_instructions>|<user_info>|Caveat: The messages below|<system-reminder>|<task-notification>|<local-command-caveat>)/i
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const clip = (value, size) => {
  const text = String(value ?? '')
  return text.length <= size ? text : `${text.slice(0, size)}\n…（後面還有 ${text.length - size} 字）`
}

const TEXT_TYPES = ['text', 'input_text', 'output_text']
const plain = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part) => TEXT_TYPES.includes(part?.type)).map((part) => part.text || '').join('\n') : '')
const json = (value) => (typeof value === 'string' ? value : JSON.stringify(value ?? {}))

/** 使用者那一邊的文字：斜線指令、指令的輸出與系統塞進來的說明要分開 */
function userParts(raw) {
  const text = String(raw || '').trim()
  if (!text || JUNK_RE.test(text)) return []
  const command = text.match(/<command-name>([^<]*)<\/command-name>/)
  if (command) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim()
    return [{ kind: 'user', text: clip(`${command[1].trim()}${args ? ` ${args}` : ''}`, TEXT_CHARS) }]
  }
  const output = text.match(/^<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/)
  if (output) return output[1].trim() ? [{ kind: 'note', text: clip(output[1].replace(ANSI_RE, '').trim(), DETAIL_CHARS) }] : []
  if (/^\[Request interrupted/.test(text)) return [{ kind: 'note', text: '已中斷' }]
  const query = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/)
  const cleaned = (query ? query[1] : text).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  return cleaned ? [{ kind: 'user', text: clip(cleaned, TEXT_CHARS) }] : []
}

const tool = (id, name, detail) => ({ kind: 'tool', id: id || '', name: String(name || 'tool'), detail: clip(json(detail), DETAIL_CHARS) })
const result = (id, text, error = false) => ({ kind: 'result', id: id || '', text: clip(String(text || '').replace(ANSI_RE, ''), DETAIL_CHARS), ...(error ? { error: true } : {}) })
const say = (kind, text) => (String(text || '').trim() ? [{ kind, text: clip(text, TEXT_CHARS) }] : [])

function claude(obj) {
  if (obj.isMeta || obj.isSidechain || obj.isCompactSummary || !['user', 'assistant'].includes(obj.type)) return []
  const content = obj.message?.content
  if (typeof content === 'string') return obj.type === 'user' ? userParts(content) : say('text', content)
  if (!Array.isArray(content)) return []
  return content.flatMap((part) => {
    if (part?.type === 'text') return obj.type === 'user' ? userParts(part.text) : say('text', part.text)
    if (part?.type === 'thinking') return say('think', part.thinking)
    if (part?.type === 'image') return [{ kind: 'user', text: '（圖片）' }]
    if (part?.type === 'tool_use') return [tool(part.id, part.name, part.input)]
    if (part?.type === 'tool_result') return [result(part.tool_use_id, plain(part.content), part.is_error === true)]
    return []
  })
}

function codex(obj) {
  const item = obj.type === 'response_item' ? obj.payload : null
  if (!item) return []
  if (item.type === 'function_call' || item.type === 'custom_tool_call') return [tool(item.call_id, item.name, item.arguments ?? item.input)]
  if (item.type === 'local_shell_call') return [tool(item.call_id, 'shell', item.action)]
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') return [result(item.call_id, typeof item.output === 'string' ? item.output : plain(item.output) || json(item.output))]
  if (item.type === 'reasoning') return (item.summary || []).flatMap((row) => say('think', row?.text))
  if (item.role === 'user') return userParts(plain(item.content))
  return item.role === 'assistant' ? say('text', plain(item.content)) : []
}

function grok(obj) {
  if (obj.type === 'user') return userParts(plain(obj.content))
  if (obj.type === 'reasoning') return (obj.summary || []).flatMap((row) => say('think', row?.text))
  if (obj.type === 'tool_result') return [result(obj.tool_call_id || obj.id, plain(obj.content))]
  if (obj.type !== 'assistant') return []
  return [...say('text', plain(obj.content)), ...(obj.tool_calls || []).map((call) => tool(call.id, call.name || call.function?.name, call.arguments ?? call.function?.arguments))]
}

const PARSERS = { claude, codex, grok }

/** 一行 JSONL → 幾塊；解不開的行略過 @param {string} agent @param {string} line @param {number} offset */
function linesToTurns(agent, line, offset) {
  let value
  try { value = JSON.parse(line) } catch { return [] }
  return PARSERS[agent](value).map((turn, index) => ({ key: `${offset}:${index}`, ...turn }))
}

function opencodeTool(id, name, detail) {
  let state = {}
  try { state = JSON.parse(detail) } catch { return [tool(id, name, detail)] }
  // 還在跑的也可能先有一點輸出，等它說做完才算結果
  const done = state.status && !['completed', 'error'].includes(state.status) ? undefined : state.output ?? state.error ?? (Array.isArray(state.content) ? plain(state.content) : undefined)
  return [tool(id, name, state.input), ...(done === undefined ? [] : [result(id, typeof done === 'string' ? done : json(done), Boolean(state.error))])]
}

/** OpenCode、Antigravity（資料庫）與壓縮過的 Codex 舊對話：沿用現成的讀法 */
function recordToTurns(agent, record) {
  let blocks = 0
  return record.turns.flatMap((turn) => {
    if (turn.tools?.length) {
      const said = turn.text ? say(turn.role === 'user' ? 'user' : 'text', turn.text) : []
      return [...said, ...turn.tools.flatMap(({ id = '', name, detail }) => {
        if (agent === 'opencode') return opencodeTool(id, name, detail)
        return /結果$/.test(name) ? [result('', detail)] : [tool('', name, detail)]
      })]
    }
    if (turn.thought) return say('think', turn.text)
    return turn.role === 'user' ? userParts(turn.text) : say('text', turn.text)
    // 結果另外編號：工具做完會多出一塊結果，後面那幾塊的 key 不能跟著變，不然手機會重畫成兩份
  }).map((turn, index) => ({ key: turn.kind === 'result' ? `${record.offset}:r${index}` : `${record.offset}:${blocks++}`, ...turn }))
}

module.exports = { linesToTurns, recordToTurns, isLines: (agent, file) => Object.hasOwn(PARSERS, agent) && !file.endsWith('.zst'), formats }
