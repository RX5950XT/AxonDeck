'use strict'

/**
 * 走 SQLite 的兩家用量來源（Main Process）。
 *
 * - **OpenCode**：`~/.local/share/opencode/opencode.db` 的 `message` 表（2 代起是 `session_message`），
 *   `data` 是一份 JSON，assistant 訊息帶 `cost`／`tokens`／`modelID`。
 *   **自帶花費**，不必靠單價表。
 * - **Antigravity**：兩份加總，彼此不重疊（CLI 自己直連上游，不經反代）：
 *   1. **Antigravity CLI** `~/.gemini/antigravity-cli/conversations/<id>.db`（`readAntigravityCli`）；
 *   2. **AxonDeck 自己的 AGY 反代日誌** `<userData>/agy-logs.db`（`readAntigravity`），
 *      只算 OpenAI 協定；Anthropic 協定那些是 Claude Code 打的，它自己的紀錄已經算過一次。
 *   Antigravity IDE 的對話不在這裡，算不到；這個限制要讓 UI 講清楚。
 *
 * OpenCode 與反代日誌用 Electron 內建 `node:sqlite`、`readOnly: true`、`allowExtension: false`
 * 與參數化固定 SQL（跟額度頁讀 OpenCode 同一套規矩）；Antigravity CLI 對話檔交給 Rust（agy.rs）。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads')
const { runUsageProbe } = require('./scan')

/** 單次查詢的列數上限 */
const MAX_ROWS = 50000
/** OpenCode 訊息建立後這麼久還沒完成，就當作放棄了 */
const UNFINISHED_WAIT_MS = 24 * 3600_000

/** @type {(() => object) | null} */
let sqliteModule = null

/**
 * `node:sqlite` 是 Electron 內建，但在純 node 測試環境可能沒有——延後 require，
 * 拿不到就讓呼叫端把這一家標成不可用，而不是讓整個同步掛掉。
 * @returns {object | null}
 */
function loadSqlite() {
  if (sqliteModule) return sqliteModule
  try {
    sqliteModule = require('node:sqlite')
  } catch {
    sqliteModule = null
  }
  return sqliteModule
}

/**
 * @param {string} file
 * @returns {object | null}
 */
function openReadOnly(file) {
  const sqlite = loadSqlite()
  if (!sqlite || !fs.existsSync(file)) return null
  try {
    return new sqlite.DatabaseSync(file, { readOnly: true, allowExtension: false })
  } catch {
    // 檔案被鎖住（OpenCode 正在寫）或版本不合：這一輪跳過，不影響其他家
    return null
  }
}

/** @returns {string} */
function opencodeDbPath() {
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db')
}

/**
 * OpenCode：`message`（1.x）＋`session_message`（2.x）兩表，只取 assistant 且帶 tokens 的那些。
 *
 * @param {number} sinceMs 只取這之後建立的（增量游標）
 * @param {string} [dbPath]
 * @returns {Array<object>} 標準用量事件
 */
function readOpencode(sinceMs, dbPath = opencodeDbPath()) {
  const db = openReadOnly(dbPath)
  if (!db) return []
  try {
    // OpenCode 2 改寫 session_message（角色在 type 欄、模型在 data.model.id），舊 message 表凍結但保留。
    // 升級只搬了大部分舊訊息（同 id、同時間戳）；壓縮摘要等約 1% 沒搬，其用量只在舊表。
    // 所以兩表一起讀，舊表排除已搬過的 id，同一則不會算兩次。
    const has = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
    const v1 = has('message')
    const v2 = has('session_v2') && has('session_message')
    const parts = [
      ...(v2 ? [`SELECT time_created, data, 'assistant' AS role FROM session_message
        WHERE type = 'assistant' AND time_created > ? AND data LIKE '%"tokens"%'`] : []),
      ...(v1 ? [`SELECT time_created, data, NULL AS role FROM message
        WHERE time_created > ? AND data LIKE '%"tokens"%'${v2 ? ' AND id NOT IN (SELECT id FROM session_message)' : ''}`] : [])
    ]
    if (!parts.length) return []
    const rows = db.prepare(`SELECT time_created, data, role FROM (${parts.join(' UNION ALL ')})
      ORDER BY time_created ASC LIMIT ?`).all(...parts.map(() => sinceMs), MAX_ROWS)

    const events = []
    for (const row of rows) {
      let data
      try {
        data = JSON.parse(row.data)
      } catch {
        continue
      }
      if ((row.role || data?.role) !== 'assistant' || !data?.tokens) continue
      // 還在跑的訊息 token 還沒寫完（實測最久 10 小時才寫完）：游標是建立時間，掃過去就不會回頭，
      // 所以停在這裡，下次從它開始。一天還沒完成的當作放棄，不讓它永遠卡住後面
      if (!data.time?.completed && Date.now() - Number(row.time_created) < UNFINISHED_WAIT_MS) break
      const tokens = data.tokens
      const cache = tokens.cache || {}
      const input = Number(tokens.input) || 0
      const cacheRead = Number(cache.read) || 0
      const output = Number(tokens.output) || 0
      const reasoning = Number(tokens.reasoning) || 0
      const cacheWrite = Number(cache.write) || 0
      const costUsd = Number.isFinite(Number(data.cost)) ? Number(data.cost) : null
      if (!input && !output && !reasoning && !cacheRead && !cacheWrite && !costUsd) continue
      events.push({
        ts: Number(row.time_created) || 0,
        model: String(data.modelID || data.model?.id || 'unknown'),
        // OpenCode 的 input 不含 cache（實測 input 152079 / cache.read 128 / total 152528）
        input,
        output,
        reasoning,
        cacheRead,
        cacheWrite,
        requests: 1,
        // 自帶花費，比我們用單價表推算準
        costUsd
      })
    }
    return events
  } catch {
    return []
  } finally {
    try {
      db.close()
    } catch {
      // 已關閉
    }
  }
}

/**
 * Antigravity：讀 AxonDeck 自己的 AGY 反代日誌。
 *
 * @param {number} sinceMs 結束時間游標
 * @param {string} dbPath `<userData>/agy-logs.db`
 * @returns {Array<object>}
 */
function readAntigravity(sinceMs, dbPath) {
  const db = openReadOnly(dbPath)
  if (!db) return []
  try {
    const rows = db.prepare(
      // 日誌在請求「結束」才寫入，所以增量要照結束時間（ts + duration_ms）走；
      // 照開始時間走，先開始、後結束的那筆會落在游標之前，永遠漏算
      `SELECT ts, ts + duration_ms AS end_ts, model, mapped_model, input_tokens, output_tokens, thought_tokens, cached_tokens
       FROM request_logs
       WHERE ts + duration_ms > ? AND status < 400 AND protocol <> 'anthropic'
       ORDER BY end_ts ASC LIMIT ?`
    ).all(sinceMs, MAX_ROWS)

    return rows.map((row) => ({
      ts: Number(row.ts) || 0,
      endTs: Number(row.end_ts) || 0,
      model: String(row.mapped_model || row.model || 'unknown'),
      // Gemini 的 promptTokenCount 已含快取，扣掉才不會重複計價
      input: Math.max(0, (Number(row.input_tokens) || 0) - (Number(row.cached_tokens) || 0)),
      output: Number(row.output_tokens) || 0,
      reasoning: Number(row.thought_tokens) || 0,
      cacheRead: Number(row.cached_tokens) || 0,
      cacheWrite: 0,
      requests: 1,
      costUsd: null
    }))
  } catch {
    return []
  } finally {
    try {
      db.close()
    } catch {
      // 已關閉
    }
  }
}

/**
 * Antigravity CLI：每個對話一份 `conversations/<id>.db`。子代理也是自己一份（母對話不含它的用量，
 * 實測 1.5 萬個 request_id 跨檔零重複），所以每份照算。**CLI 會自己刪對話檔**，呼叫端要逐檔記帳。
 * 一列可達上百 MB，交給 `axondeck-probe agy-usage`（agy.rs）用 blob 串流只讀用量欄位。
 *
 * @param {{ root: string, idx: Record<string, number>, sig: Record<string, string>, models: Record<string, string> }} job
 *   `idx`／`sig`：對話 id → 上次讀到的 `gen_metadata.idx`／上次讀到底時的簽章（一樣＝檔案沒動過，不開檔）；
 *   `models`：模型編號 → 名稱（給只有編號的那幾筆用）
 * @returns {Promise<{ models: Record<string, string>, files: Array<{ id: string, path: string, idx?: number, events: Array<object>, sig: string }> }>}
 *   `sig` 只有這次讀到底才有（空字串＝下次要再讀）
 */
function readAntigravityCli(job) {
  return runUsageProbe(['agy-usage'], job, (out) => Boolean(out) && Array.isArray(out.files) && Boolean(out.models) &&
    typeof out.models === 'object' && out.files.every((f) => f && typeof f.id === 'string' && Array.isArray(f.events)))
}

/**
 * OpenCode 與 AGY 反代日誌一次讀完（純資料進出，才能傳進 worker）。
 * @param {{ opencodeSince: number, agyDb: string, agySince: number }} job
 */
function readAll(job) {
  return {
    opencodeEvents: readOpencode(job.opencodeSince),
    agyEvents: job.agyDb ? readAntigravity(job.agySince, job.agyDb) : []
  }
}

/**
 * `readAll` 放到 worker thread 跑：`node:sqlite` 是同步 API，OpenCode 的資料庫大了會讓整個 App 跟著卡。
 * worker 起不來才退回主程序讀（結果一樣，只是會卡）。
 * @param {Parameters<typeof readAll>[0]} job
 * @returns {Promise<ReturnType<typeof readAll>>}
 */
function readAllInWorker(job) {
  return new Promise((resolve) => {
    let settled = false
    const fallback = (why) => {
      if (settled) return
      settled = true
      console.warn(`[codeusage] SQLite worker 失敗，改在主程序讀：${why}`)
      resolve(readAll(job))
    }
    let worker
    try {
      worker = new Worker(__filename, { workerData: { codeusageDbJob: job } })
    } catch (error) {
      fallback(error && error.message)
      return
    }
    worker.once('message', (result) => {
      if (settled) return
      settled = true
      resolve(result)
    })
    worker.once('error', (error) => fallback(error && error.message))
    worker.once('exit', (code) => fallback(`exit ${code}`))
  })
}

if (!isMainThread && workerData && workerData.codeusageDbJob) {
  parentPort.postMessage(readAll(workerData.codeusageDbJob))
}

module.exports = {
  readOpencode,
  readAntigravity,
  readAntigravityCli,
  readAll,
  readAllInWorker
}
