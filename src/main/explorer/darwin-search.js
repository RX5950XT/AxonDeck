'use strict'

/**
 * macOS Spotlight (`mdfind`) 整機檔名搜尋，取代 Windows 的 UFFS。
 *
 * macOS 內建 Spotlight 索引，免下載、免提權、毫秒級回應整機檔名搜尋；
 * 輸出結構與 `uffs.js` 完全一致，讓檔案頁搜尋列與篩選器零改動沿用。
 */

const path = require('node:path')
const { spawn } = require('node:child_process')
const fsp = require('../raw-fs').promises
const { sanitizeSearchFilters, matchesSearchFilters } = require('./search-filter')

const SEARCH_LIMIT = 200
const SEARCH_SCAN_LIMIT = 2000
const SEARCH_TIMEOUT_MS = 30_000
const MAX_STDOUT = 8 * 1024 * 1024

/** @type {import('node:child_process').ChildProcess | null} */
let activeChild = null

function status() {
  return {
    installed: true,
    engine: 'spotlight',
    exe: '/usr/bin/mdfind',
    broker: { present: false, installed: false },
    daemon: { running: true },
    downloading: false
  }
}

function cancelSearch() {
  if (activeChild && activeChild.exitCode === null) {
    try { activeChild.kill('SIGTERM') } catch { /* 已結束 */ }
  }
  activeChild = null
}

/**
 * 組出 mdfind 參數（陣列傳入，絕不經 shell）。
 * @param {string} pattern
 * @param {{ dir?: string }} filters
 * @returns {string[]}
 */
function buildMdfindArgs(pattern, filters) {
  const args = []
  if (filters?.dir && typeof filters.dir === 'string' && filters.dir.startsWith('/')) {
    args.push('-onlyin', filters.dir)
  }
  args.push('-name', pattern)
  return args
}

/**
 * 解析 mdfind 逐行輸出為去重路徑清單（純函式）。
 * @param {string} stdout
 * @param {number} [limit]
 * @returns {string[]}
 */
function parseMdfindLines(stdout, limit = SEARCH_SCAN_LIMIT) {
  const seen = new Set()
  const out = []
  for (const line of String(stdout || '').split('\n')) {
    const p = line.trim()
    if (!p || !p.startsWith('/') || seen.has(p)) continue
    seen.add(p)
    out.push(p)
    if (out.length >= limit) break
  }
  return out
}

/**
 * @param {string} pattern 已由呼叫端驗證過的搜尋字
 * @param {object} [rawFilters]
 */
async function search(pattern, rawFilters = {}) {
  const startedAt = Date.now()
  cancelSearch()
  const filters = sanitizeSearchFilters(rawFilters)
  const args = buildMdfindArgs(pattern, filters)

  const rawPaths = await new Promise((resolve) => {
    let stdout = ''
    let settled = false
    const finish = (text) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (activeChild === child) activeChild = null
      resolve(parseMdfindLines(text, SEARCH_SCAN_LIMIT))
    }
    const child = spawn('/usr/bin/mdfind', args, { stdio: ['ignore', 'pipe', 'ignore'] })
    activeChild = child
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      finish(stdout)
    }, SEARCH_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.length >= MAX_STDOUT) {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        finish(stdout)
      }
    })
    child.on('error', () => finish(''))
    child.on('close', () => finish(stdout))
  })

  const hits = []
  const batchSize = 48
  for (let i = 0; i < rawPaths.length && hits.length < SEARCH_LIMIT; i += batchSize) {
    const slice = rawPaths.slice(i, i + batchSize)
    const stats = await Promise.all(slice.map((full) => fsp.lstat(full).catch(() => null)))
    for (let j = 0; j < slice.length && hits.length < SEARCH_LIMIT; j += 1) {
      const st = stats[j]
      if (!st) continue
      const full = slice[j]
      const name = path.basename(full)
      const dir = st.isDirectory()
      const entry = {
        name,
        path: full,
        dir,
        size: dir ? 0 : st.size,
        mtimeMs: Math.round(st.mtimeMs || 0),
        ext: dir ? '' : path.extname(name).slice(1).toLowerCase()
      }
      if (!matchesSearchFilters(entry, filters)) continue
      hits.push(entry)
    }
  }

  return {
    query: pattern,
    hits,
    total: hits.length,
    truncated: rawPaths.length >= SEARCH_SCAN_LIMIT || hits.length >= SEARCH_LIMIT,
    elapsedMs: Date.now() - startedAt
  }
}

module.exports = {
  status,
  search,
  cancelSearch,
  buildMdfindArgs,
  parseMdfindLines
}
