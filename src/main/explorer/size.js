'use strict'

/**
 * 遞迴加總資料夾大小（Main Process）。
 *
 * 不跟著 symlink／junction 走；同一時間只算一個，新請求會取消舊的。
 * 路徑過 `paths.resolveExisting`，讀檔用 `raw-fs`。
 *
 * 實際走目錄的是 Rust `axondeck-probe dir-size`（native/axondeck-probe/src/dirsize.rs，呼叫端給 `exe`）：
 * Windows 列目錄本身就帶大小，不必每個檔案 lstat 一次（node_modules 1.6 萬檔約 0.2 秒）。
 */

const { spawn } = require('child_process')
const fs = require('../raw-fs')
const paths = require('./paths')

/** 檔案數上限：實際上由 MAX_MS 決定停在哪 */
const MAX_FILES = 10_000_000
/** 32 層已超過一般專案；再深多半是循環或異常巢狀。 */
const MAX_DEPTH = 32
/** 詳情面板不該空轉十幾秒；SSD 上 5 萬筆約 1–2 秒，8 秒是 HDD／網路的上限。 */
const MAX_MS = 8_000
const PROGRESS_MS = 200

/** @type {{ token: string, cancelled: boolean } | null} */
let current = null

/**
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeToken(raw) {
  const text = String(raw || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
  return text || 'sz'
}

/**
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function clamp(raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

/**
 * @param {{
 *   path: string,
 *   job: { token: string, cancelled: boolean },
 *   bytes: number,
 *   files: number,
 *   dirs: number,
 *   incomplete: boolean,
 *   reason: string
 * }} state
 */
function snapshot(state) {
  const cancelled = Boolean(state.job.cancelled)
  return {
    path: state.path,
    token: state.job.token,
    bytes: state.bytes,
    files: state.files,
    dirs: state.dirs,
    incomplete: Boolean(state.incomplete) || cancelled,
    cancelled,
    reason: cancelled ? (state.reason || 'cancel') : (state.reason || '')
  }
}

/**
 * @param {any} state
 * @param {boolean} done
 */
function emitProgress(state, done) {
  if (typeof state.onProgress !== 'function') return
  const now = Date.now()
  if (!done && now - state.lastEmit < PROGRESS_MS) return
  state.lastEmit = now
  state.onProgress({ ...snapshot(state), done: Boolean(done) })
}

function markIncomplete(state, reason) {
  state.incomplete = true
  if (!state.reason) state.reason = reason
}

/**
 * `P bytes files dirs` 進度、`D bytes files dirs incomplete reason` 結束、`E read` 根目錄讀不到。
 * 取消＝砍程序（`job.kill`）。
 * @param {string} exe
 * @param {string} full
 * @param {any} state
 * @returns {Promise<void>}
 */
function walkNative(exe, full, state) {
  return new Promise((resolve, reject) => {
    let settled = false
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      state.job.kill = null
      fn(value)
    }
    let child
    try {
      child = spawn(exe, ['dir-size', full, String(state.maxFiles), String(state.maxDepth), String(state.maxMs)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } catch {
      reject(paths.fail('SIZE_FAILED', '算不了資料夾大小'))
      return
    }
    state.job.kill = () => child.kill()
    let finished = false
    let rootFailed = false
    let pending = ''
    const apply = (line) => {
      const [tag, bytes, files, dirs, incomplete, reason] = line.trim().split(' ')
      if (tag === 'E') rootFailed = true
      if (tag !== 'P' && tag !== 'D') return
      state.bytes = Number(bytes) || 0
      state.files = Number(files) || 0
      state.dirs = Number(dirs) || 0
      if (tag === 'P') return emitProgress(state, false)
      finished = true
      if (incomplete === '1') {
        state.incomplete = true
        state.reason = reason || 'read'
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) >= 0) {
        apply(pending.slice(0, index))
        pending = pending.slice(index + 1)
      }
    })
    child.on('error', () => settle(reject, paths.fail('SIZE_FAILED', '算不了資料夾大小')))
    child.on('close', () => {
      if (rootFailed) return settle(reject, paths.fail('READ_FAILED', '沒有權限讀這個資料夾'))
      // 被取消或中途當掉：已經數到的留著，標成不完整
      if (!finished) markIncomplete(state, state.job.cancelled ? 'cancel' : 'read')
      return settle(resolve)
    })
  })
}

/** @param {{ cancelled: boolean, kill?: (() => void) | null }} job */
function cancelJob(job) {
  job.cancelled = true
  if (job.kill) job.kill()
}

/**
 * @param {unknown} token
 * @returns {boolean}
 */
function folderSizeCancel(token) {
  if (!current) return true
  const tok = typeof token === 'string' ? sanitizeToken(token) : ''
  if (!tok || current.token === tok) cancelJob(current)
  return true
}

function dropJob(job) {
  if (current === job) current = null
}

function doneEmpty(full, job, onProgress) {
  dropJob(job)
  const out = snapshot({
    path: full,
    job,
    bytes: 0,
    files: 0,
    dirs: 0,
    incomplete: false,
    reason: '',
    onProgress,
    lastEmit: 0
  })
  if (typeof onProgress === 'function') onProgress({ ...out, done: true })
  return out
}

function newState(full, job, input) {
  return {
    path: full,
    job,
    bytes: 0,
    files: 0,
    dirs: 0,
    incomplete: false,
    reason: '',
    lastEmit: 0,
    maxFiles: clamp(input.maxFiles, MAX_FILES, 1, MAX_FILES),
    maxDepth: clamp(input.maxDepth, MAX_DEPTH, 0, 64),
    maxMs: clamp(input.maxMs, MAX_MS, 100, 60_000),
    onProgress: input.onProgress
  }
}

/**
 * @param {unknown} dirPath
 * @param {unknown} token
 * @param {{
 *   maxFiles?: number,
 *   maxDepth?: number,
 *   maxMs?: number,
 *   exe?: string,
 *   onProgress?: (info: object) => void
 * }} [opts] `exe`＝axondeck-probe 的路徑（沒有就丟 SIZE_UNAVAILABLE）
 */
async function folderSize(dirPath, token, opts) {
  if (current) cancelJob(current)
  const job = { token: sanitizeToken(token), cancelled: false }
  current = job
  const input = opts && typeof opts === 'object' ? opts : {}
  let full
  let st
  try {
    full = paths.resolveExisting(dirPath)
    st = fs.lstatSync(full)
  } catch (error) {
    dropJob(job)
    if (error && error.userMessage) throw error
    throw paths.fail('NOT_FOUND', '找不到這個檔案')
  }
  if (!st.isDirectory() && !st.isSymbolicLink()) {
    dropJob(job)
    throw paths.fail('BAD_PATH', '這不是資料夾')
  }
  if (st.isSymbolicLink()) return doneEmpty(full, job, input.onProgress)
  try {
    return await measure(full, job, input)
  } finally {
    dropJob(job)
  }
}

/**
 * 算一個已驗證過的資料夾；不碰 `current`，讓清單的子資料夾大小（dir-sizes.js）跟詳情面板各算各的。
 * @param {string} full
 * @param {{ token: string, cancelled: boolean, kill?: (() => void) | null }} job
 * @param {{ maxFiles?: number, maxDepth?: number, maxMs?: number, exe?: string, onProgress?: (info: object) => void }} input
 */
async function measure(full, job, input) {
  if (!input.exe) throw paths.fail('SIZE_UNAVAILABLE', '找不到算大小的程式（沒跑 npm run build:probe）')
  const state = newState(full, job, input)
  try {
    await walkNative(input.exe, full, state)
  } finally {
    if (job.cancelled) {
      state.incomplete = true
      if (!state.reason) state.reason = 'cancel'
    }
    emitProgress(state, true)
  }
  return snapshot(state)
}

module.exports = {
  folderSize,
  folderSizeCancel,
  measure,
  cancelJob,
  MAX_FILES,
  MAX_DEPTH,
  MAX_MS,
}
