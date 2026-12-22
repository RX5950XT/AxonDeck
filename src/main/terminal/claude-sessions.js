'use strict'

/**
 * Claude Code 自己寫的即時狀態：`<home>/sessions/<pid>.json`。
 *
 * 2.1.354 實測 `status`：`busy`（含背景子代理還在跑）、`idle`、`shell`（停下來了，背景指令還在跑）、
 * `waiting`（`waitingFor`：`permission prompt`／`input needed`／`dialog open`）。
 * Esc 中斷、自動放行、排隊的訊息都會更新，App 重開也讀得到，比 hook 完整。
 */

const path = require('node:path')
const nodeFs = require('node:fs')
const fs = require('../raw-fs').promises

const NAME_RE = /^(\d{1,10})\.json$/
const STATUS = new Set(['busy', 'idle', 'shell', 'waiting'])
const MAX_BYTES = 64 * 1024
/** 監看偶爾會漏事件，低頻兜底 */
const POLL_MS = 15000
const RETRY_MS = 150

/** @type {Map<string, { pid: number, sessionId: string, status: string, waitingFor: string }>} 檔案 → 內容 */
const rows = new Map()
/** @type {Map<string, import('node:fs').FSWatcher>} */
const watchers = new Map()
let timer = null
let onChange = () => {}

/** @param {number} pid */
function alive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

/**
 * @param {unknown} raw
 * @returns {{ pid: number, sessionId: string, status: string, waitingFor: string } | null}
 */
function parseRow(raw) {
  if (!raw || typeof raw !== 'object') return null
  const { pid, sessionId, status, waitingFor } = /** @type {any} */ (raw)
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof sessionId !== 'string' || !STATUS.has(status)) return null
  return { pid, sessionId, status, waitingFor: typeof waitingFor === 'string' ? waitingFor : '' }
}

/** @param {string} file @param {boolean} [retry] 寫到一半讀到半份 JSON 時再讀一次 */
async function read(file, retry = true) {
  const before = JSON.stringify(rows.get(file) || null)
  let row = null
  try {
    const text = await fs.readFile(file, 'utf8')
    row = text.length <= MAX_BYTES ? parseRow(JSON.parse(text)) : null
  } catch (error) {
    if (error instanceof SyntaxError) {
      if (retry) setTimeout(() => { void read(file, false) }, RETRY_MS).unref?.()
      return
    }
    if (error.code !== 'ENOENT') return
  }
  if (row) rows.set(file, row)
  else rows.delete(file)
  if (JSON.stringify(row) !== before) onChange()
}

/** @param {string} dir */
async function scan(dir) {
  let names = []
  try { names = await fs.readdir(dir) } catch { return }
  const files = names.filter((name) => NAME_RE.test(name)).map((name) => path.join(dir, name))
  for (const file of rows.keys()) if (path.dirname(file) === dir && !files.includes(file)) await read(file)
  await Promise.all(files.map((file) => read(file)))
}

/** @param {string} dir */
function watch(dir) {
  if (watchers.has(dir)) return
  try {
    const watcher = nodeFs.watch(dir, (_event, name) => {
      if (name && NAME_RE.test(String(name))) void read(path.join(dir, String(name)))
    })
    watcher.on('error', () => { watcher.close(); watchers.delete(dir) })
    watcher.unref?.()
    watchers.set(dir, watcher)
  } catch { /* 資料夾還沒有（沒裝或沒開過 Claude）：下一輪再試 */ }
}

async function refresh() {
  for (const home of require('../workspace/agents').claudeHomes()) {
    const dir = path.join(home, 'sessions')
    watch(dir)
    await scan(dir)
  }
}

/**
 * 正在跑這段對話的那支 Claude。同一段對話開了兩份就分不出是哪一格，當成不知道。
 * @param {string | undefined} sessionId
 * @returns {{ status: string, waitingFor: string } | null}
 */
function find(sessionId) {
  const hits = [...rows.values()].filter((row) => row.sessionId === sessionId && alive(row.pid))
  return hits.length === 1 ? hits[0] : null
}

/** @param {() => void} listener */
function start(listener) {
  if (timer) return
  onChange = listener
  void refresh()
  timer = setInterval(() => { void refresh() }, POLL_MS)
  timer.unref?.()
}

function stop() {
  clearInterval(timer)
  timer = null
  for (const watcher of watchers.values()) watcher.close()
  watchers.clear()
}

module.exports = { start, stop, find, parseRow }
