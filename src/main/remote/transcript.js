'use strict'

/**
 * 手機看對話：先給最後一段，往上滑再要更早的，有新的就一直送。
 * 對話檔可以有幾十 MB，所以從檔尾倒著讀，不從頭解析。
 */

const fsp = require('../raw-fs').promises
const { linesToTurns, recordToTurns, isLines, formats } = require('./turns')

const STEP = 512 * 1024
/** 一頁至少湊到幾塊才停（工具多的對話，一大段可能全是工具輸出） */
const PAGE_MIN = 40
const PAGE_MAX_BYTES = 8 * 1024 * 1024
const TICK_MS = 900
/** 對話檔還沒出現時多久找一次：找一次要掃資料夾 */
const SEEK_MS = 3000
/** 資料庫裡最後幾筆會就地改寫（還在回答），每次都重讀 */
const REREAD = 3

async function readRange(file, start, end) {
  const handle = await fsp.open(file, 'r')
  try {
    const bytes = Buffer.alloc(Math.max(0, end - start))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start)
    return bytes.subarray(0, bytesRead)
  } finally { await handle.close() }
}

/** 一段位元組 → 完整的行；`first`＝第一個完整行的位置、`last`＝最後一個換行之後 */
function splitLines(bytes, start, whole) {
  let from = 0
  if (!whole) from = bytes.indexOf(10) + 1
  const lines = []
  const first = start + from
  for (let to; (to = bytes.indexOf(10, from)) !== -1; from = to + 1) lines.push({ offset: start + from, text: bytes.toString('utf8', from, to) })
  return { lines, first, last: start + from }
}

async function pageLines(agent, file, before) {
  const { size } = await fsp.stat(file)
  const end = Math.min(before ?? size, size)
  let start = end
  let found = { turns: [], first: end, last: end }
  while (start > 0 && found.turns.length < PAGE_MIN && end - start < PAGE_MAX_BYTES) {
    start = Math.max(0, start - STEP * (end - start ? 2 : 1))
    const cut = splitLines(await readRange(file, start, end), start, start === 0)
    found = { turns: cut.lines.flatMap((line) => linesToTurns(agent, line.text, line.offset)), first: cut.lines.length ? cut.first : start, last: cut.last }
  }
  return { turns: found.turns, before: found.first > 0 ? found.first : null, end: found.last }
}

async function pageRecords(found, agent, before) {
  const kept = []
  for await (const record of formats.records(found, agent, 0)) {
    if (before != null && record.offset >= before) break
    kept.push(record)
    // 只留最後一頁需要的
    if (kept.length > PAGE_MIN * 2) kept.splice(0, PAGE_MIN)
  }
  const turns = kept.flatMap((record) => recordToTurns(agent, record))
  const first = kept[0]?.offset ?? 0
  const more = kept.length > 0 && first > 0 && kept.length >= PAGE_MIN
  return { turns, before: more ? first : null, end: Math.max(0, (kept.at(-1)?.offset ?? 0)) }
}

/** @param {{ file: string, id?: string }} found @param {string} agent @param {number | null} [before] */
const page = (found, agent, before = null) => (isLines(agent, found.file) ? pageLines(agent, found.file, before) : pageRecords(found, agent, before))

async function stamp(file) {
  const parts = await Promise.all([file, `${file}-wal`].map((name) => fsp.stat(name).then((row) => `${row.size}:${row.mtimeMs}`, () => '')))
  return parts.join('|')
}

/**
 * 盯著一段對話。
 * @param {{ locate: () => Promise<{ agent: string, sessionId: string, found: { file: string, id?: string } } | null>, onTurns: (payload: any) => void }} options
 * `locate` 每次都問現在是哪一段：終端機裡下 /clear 或 /resume 就換了一段
 */
function follow({ locate, onTurns }) {
  let stopped = false
  let timer = null
  let current = null
  let marker = ''
  let end = 0
  /** 上次重讀那幾筆的樣子：key → 內容 @type {Map<string, string>} */
  let seen = new Map()

  /** 重讀的那幾筆只送有變的：沒有編號的工具結果送兩次，手機會接到下一個工具上 */
  function changed(turns) {
    const before = seen
    seen = new Map(turns.map((turn) => [turn.key, JSON.stringify(turn)]))
    return turns.filter((turn) => before.get(turn.key) !== seen.get(turn.key))
  }

  async function begin(spot) {
    current = spot
    marker = await stamp(spot.found.file)
    const first = await page(spot.found, spot.agent)
    end = first.end
    if (!isLines(spot.agent, spot.found.file)) changed(first.turns)
    onTurns({ session: spot.sessionId, agent: spot.agent, reset: true, turns: first.turns, before: first.before })
  }

  async function more() {
    const now = await stamp(current.found.file)
    if (now === marker) return
    marker = now
    if (!isLines(current.agent, current.found.file)) {
      const turns = []
      for await (const record of formats.records(current.found, current.agent, Math.max(0, end - REREAD))) {
        turns.push(...recordToTurns(current.agent, record))
        end = record.offset
      }
      const fresh = changed(turns)
      if (fresh.length) onTurns({ session: current.sessionId, turns: fresh })
      return
    }
    const { size } = await fsp.stat(current.found.file)
    if (size < end) { await begin(current); return }
    // 一行可以比一次讀的量還長（貼了好幾張圖）：讀不到換行就加大，不然會永遠卡在同一行
    for (let room = PAGE_MAX_BYTES; end < size && !stopped;) {
      const to = Math.min(size, end + room)
      const cut = splitLines(await readRange(current.found.file, end, to), end, true)
      if (cut.last === end) {
        if (to === size) break
        room *= 2
        continue
      }
      end = cut.last
      const turns = cut.lines.flatMap((line) => linesToTurns(current.agent, line.text, line.offset))
      if (turns.length) onTurns({ session: current.sessionId, turns })
    }
  }

  let empty = false
  async function tick() {
    let wait = TICK_MS
    try {
      const spot = await locate(current)
      if (stopped) return
      if (!spot) {
        if (!empty || current) onTurns({ session: '', reset: true, turns: [], before: null })
        empty = true
        current = null
        wait = SEEK_MS
      } else if (spot.sessionId !== current?.sessionId) { empty = false; await begin(spot) } else await more()
    } catch (error) {
      if (error?.code !== 'ENOENT') console.warn('[remote] 讀對話失敗：', error?.code || error?.message)
      current = null
      wait = SEEK_MS
    }
    if (!stopped) timer = setTimeout(tick, wait)
  }
  void tick()
  return () => { stopped = true; clearTimeout(timer) }
}

module.exports = { page, follow }
