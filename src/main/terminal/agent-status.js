'use strict'

/**
 * 每個終端機裡的 AI CLI 現在在幹嘛：把各家「自己報的」狀態合成一份，有變才送 `terminal:agent`。
 *
 * | CLI | 來源 |
 * |---|---|
 * | Claude Code | `~/.claude/sessions/<pid>.json` 的 `status`（claude-sessions.js）；讀不到才用 hook |
 * | Codex、OpenCode、agy | 終端機訊號 OSC 7501（program-status.js） |
 * | Grok | 對話的 `events.jsonl`（agent-activity.js） |
 *
 * `sure`＝CLI 自己講的，renderer 不用再拿畫面去猜；只有 hook 時不敢這樣講（排隊的訊息不會再送事件）。
 *
 * @typedef {{ state: 'working'|'waiting'|'idle'|null, sure: boolean, kind: string, failed: boolean,
 *   background: boolean, holding: boolean }} AgentInfo
 */

const programStatus = require('./program-status')
const claudeSessions = require('./claude-sessions')

const NONE = Object.freeze({ state: null, sure: false, kind: '', failed: false, background: false, holding: false })

/** @type {Map<string, { state: string, holding: boolean }>} */
const hooks = new Map()
/** @type {Map<string, string>} 終端機 id → 它現在那段 Claude 對話 */
const claudeIds = new Map()
/** @type {Map<string, string>} */
const grok = new Map()
/** @type {Map<string, string>} 上次送出去的樣子 */
const sent = new Map()
const programs = programStatus.createPrograms()

let emit = () => {}
let watching = false

/**
 * Claude 狀態檔的字 → 我們的狀態。`dialog open` 是它自己跳的問卷或選單，不是這一輪在等人。
 * @param {{ status: string, waitingFor: string } | null} row
 * @param {{ state: string, holding: boolean } | undefined} hook
 * @returns {AgentInfo | null}
 */
function claudeInfo(row, hook) {
  if (!row) return null
  const base = { ...NONE, sure: true }
  if (row.status === 'busy') return { ...base, state: 'working' }
  if (row.status === 'waiting' && row.waitingFor !== 'dialog open') {
    return { ...base, state: 'waiting', kind: row.waitingFor === 'permission prompt' ? 'permission' : 'question' }
  }
  if (row.status === 'waiting' && hook && hook.state !== 'idle') return { ...base, state: /** @type {any} */ (hook.state) }
  const holding = Boolean(hook?.holding)
  if (row.status === 'idle' || row.status === 'waiting') return { ...base, state: 'idle', holding }
  if (row.status === 'shell') return { ...base, state: 'idle', background: true, holding }
  return null
}

/** @param {string} id @returns {AgentInfo} */
function of(id) {
  const hook = hooks.get(id)
  const claude = claudeIds.has(id) ? claudeInfo(claudeSessions.find(claudeIds.get(id)), hook) : null
  if (claude) return claude
  if (hook) return { ...NONE, state: /** @type {any} */ (hook.state), holding: hook.holding, background: hook.holding }
  const program = programs.of(id)
  if (program) return { ...NONE, ...program, sure: true }
  if (grok.has(id)) return { ...NONE, state: /** @type {any} */ (grok.get(id)), sure: true }
  return NONE
}

/** @param {string} id */
function publish(id) {
  const info = of(id)
  const key = JSON.stringify(info)
  if ((sent.get(id) || JSON.stringify(NONE)) === key) return
  sent.set(id, key)
  emit({ id, ...info })
}

/** 第一次用到 Claude 才開始監看，不拖慢開 App。 @param {string} id @param {string} sessionId */
function followClaude(id, sessionId) {
  claudeIds.set(id, sessionId)
  if (watching) return
  watching = true
  claudeSessions.start(() => { for (const key of claudeIds.keys()) publish(key) })
}

/** @param {{ id: string, state: string | null, holding?: boolean, sessionId?: string }} payload */
function fromHook({ id, state, holding, sessionId }) {
  if (state) {
    hooks.set(id, { state, holding: holding === true })
    if (sessionId) followClaude(id, sessionId)
  } else {
    hooks.delete(id)
    claudeIds.delete(id)
  }
  publish(id)
}

/** @param {{ id: string, state: string | null }} payload */
function fromGrok({ id, state }) {
  if (state) grok.set(id, state)
  else grok.delete(id)
  publish(id)
}

/**
 * 沒有 hook 也知道這一格接的是哪段 Claude 對話（App 重開後 hook 的記憶是空的）。
 * @param {string} id @param {string} sessionId
 */
function bindClaude(id, sessionId) {
  if (!sessionId || hooks.has(id)) return
  followClaude(id, sessionId)
  publish(id)
}

/**
 * 終端機輸出。回傳要寫回去的東西（程式問「你看得懂狀態訊號嗎」時的回答），沒有就是空字串。
 * @param {string} id @param {string} data
 * @returns {string}
 */
function feed(id, data) {
  const { changed, reply } = programs.feed(id, data)
  if (changed) publish(id)
  return reply
}

/** 提示字元回來或 shell 結束：裡面的 CLI 已經不在了。 @param {string} id */
function ended(id) {
  programs.drop(id)
  claudeIds.delete(id)
  publish(id)
}

/**
 * shell 底下已經沒有程序。macOS／Linux 的 shell 沒有「指令結束」標記，agy 離開時又不清自己的狀態，
 * 不收的話之後跑什麼都顯示「待命中」。Claude 有 pid 檔可查，不靠這個。
 * @param {string} id
 */
function quit(id) {
  programs.drop(id)
  grok.delete(id)
  publish(id)
}

/** 終端機刪掉了 @param {string} id */
function forget(id) {
  programs.drop(id)
  for (const map of [hooks, claudeIds, grok, sent]) map.delete(id)
}

/** @param {(payload: { id: string } & AgentInfo) => void} emitter */
function start(emitter) {
  emit = emitter
}

function stop() {
  claudeSessions.stop()
}

module.exports = { start, stop, of, feed, fromHook, fromGrok, bindClaude, ended, quit, forget, claudeInfo }
