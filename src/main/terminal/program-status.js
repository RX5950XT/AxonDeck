'use strict'

/**
 * OSC 7501（Program Status Protocol 0.4）：終端機裡的程式自己報「在忙／等人／做完了」。
 * 規格：https://www.superlogical.com/rex/docs/build/program-status
 *
 * - 報告 `ESC ] 7501 ; key=value:key=value ST`；每個 `id` 一筆，沒有 `id` 是主程式，整筆取代。
 * - 詢問 `ESC ] 7501 ; ? ST`：要回答，OpenCode 才會開始報。ConPTY 會先回 DA，agy 等不到就放棄，
 *   所以宿主另外給它 `AGY_CLI_OSC7501=on`。
 * - 不認得的 state 整筆不理；不認得的 key 略過。
 *
 * 純邏輯，不碰檔案與程序。
 */

const MARK = '\x1b]7501;'
const MAX_SEQ = 4096
const MAX_RECORDS = 64
const REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'
const STATES = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear'])
const KINDS = new Set(['permission', 'question', 'auth'])
const ID_RE = /^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/

/**
 * @param {string} body `state=working:app=codex`
 * @returns {{ id: string, state: string, kind: string } | null}
 */
function parseReport(body) {
  /** @type {Record<string, string>} */
  const pairs = {}
  for (const pair of body.split(':')) {
    const at = pair.indexOf('=')
    if (at > 0) pairs[pair.slice(0, at).trim()] = pair.slice(at + 1).trim()
  }
  if (!STATES.has(pairs.state)) return null
  if (pairs.id !== undefined && !ID_RE.test(pairs.id)) return null
  return { id: pairs.id || '', state: pairs.state, kind: pairs.state === 'blocked' && KINDS.has(pairs.kind) ? pairs.kind : '' }
}

/**
 * 沒收完的那一段留給下一塊接（宿主切塊會把訊號切成兩半）。
 * @param {string} text
 * @returns {string}
 */
function unfinished(text) {
  const mark = text.lastIndexOf(MARK)
  // 結尾可能剛好切在 ST 的 ESC 與 `\` 中間，所以允許最後多一個 ESC
  if (mark >= 0 && text.length - mark <= MAX_SEQ && /^[^\x07\x1b]*\x1b?$/.test(text.slice(mark + MARK.length))) return text.slice(mark)
  const esc = text.lastIndexOf('\x1b')
  return esc >= 0 && MARK.startsWith(text.slice(esc)) ? text.slice(esc) : ''
}

/**
 * 一格裡所有紀錄合成一個：有人在等 > 有人在忙 > 閒著。
 * @param {Map<string, { state: string, kind: string }>} records
 * @returns {{ state: 'working'|'waiting'|'idle', kind: string, failed: boolean } | null}
 */
function summarize(records) {
  const rows = [...records.values()]
  if (!rows.length) return null
  const blocked = rows.find((row) => row.state === 'blocked')
  if (blocked) return { state: 'waiting', kind: blocked.kind, failed: false }
  if (rows.some((row) => row.state === 'working')) return { state: 'working', kind: '', failed: false }
  return { state: 'idle', kind: '', failed: records.get('')?.state === 'error' }
}

function createPrograms() {
  /** @type {Map<string, { tail: string, records: Map<string, { state: string, kind: string }> }>} */
  const terminals = new Map()

  /** @param {Map<string, { state: string, kind: string }>} records @param {{ id: string, state: string, kind: string }} report */
  function apply(records, { id, state, kind }) {
    if (state === 'clear') {
      for (const key of [...records.keys()]) if (!id || key === id || key.startsWith(`${id}/`)) records.delete(key)
      return
    }
    records.delete(id)
    records.set(id, { state, kind })
    if (records.size > MAX_RECORDS) records.delete(records.keys().next().value)
  }

  return {
    /**
     * @param {string} id @param {string} data
     * @returns {{ changed: boolean, reply: string }}
     */
    feed(id, data) {
      const entry = terminals.get(id)
      // 絕大多數輸出跟這個訊號無關：沒有接到一半、也沒有 ESC 就直接走
      if (!entry?.tail && !data.includes('\x1b')) return { changed: false, reply: '' }
      const text = (entry?.tail || '') + data
      const tail = unfinished(text)
      if (!text.includes(MARK)) {
        if (entry) entry.tail = tail
        else if (tail) terminals.set(id, { tail, records: new Map() })
        return { changed: false, reply: '' }
      }
      const next = entry || { tail: '', records: new Map() }
      terminals.set(id, next)
      next.tail = tail
      let changed = false
      let reply = ''
      for (const match of text.matchAll(/\x1b\]7501;([^\x07\x1b]{0,4096})(?:\x07|\x1b\\)/g)) {
        if (match[1] === '?') { reply = REPLY; continue }
        const report = parseReport(match[1])
        if (!report) continue
        apply(next.records, report)
        changed = true
      }
      return { changed, reply }
    },
    /** @param {string} id */
    of: (id) => (terminals.has(id) ? summarize(terminals.get(id).records) : null),
    /** @param {string} id */
    drop: (id) => { terminals.delete(id) }
  }
}

module.exports = { createPrograms, REPLY }
