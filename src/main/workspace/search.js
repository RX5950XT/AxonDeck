'use strict'

/**
 * 專案內搜尋（Main Process）。
 *
 * 兩種模式：
 * - `name`：只比對檔名（UFFS／檔案總管替代；Candy → Candy Circuit.wav）
 * - `content`：逐檔掃文字行，交給 Rust `axondeck-probe search`（native/axondeck-probe/src/search.rs：平行讀檔，
 *   不依賴 ripgrep）；上限與跳過規則由這裡傳過去。
 *
 * 掃哪些檔案：git 專案先看 git 認得的（`git.projectFiles`）。以前一律照資料夾順序走，
 * 被 `.gitignore` 排除的編譯產物（Rust `target/` 動輒上萬個）會先把 `MAX_SCAN_FILES` 吃光，
 * 真正的原始碼反而搜不到。`name` 模式後面再補走一趟資料夾，被排除的檔案照樣找得到檔名；
 * `content` 不補（跟 VS Code 一樣不搜被排除的檔案）。不是 git 的資料夾維持走資料夾。
 *
 * 邊界一律在這裡收：`resolveIn` 決定走得到哪裡，其餘上限決定會不會把 UI 弄死。
 */

const fsp = require('../raw-fs').promises
const path = require('path')
const { spawn } = require('child_process')
const { resolveProbeExe } = require('../native-probe')
const files = require('./files')
const git = require('./git')
const { fail } = require('../user-error')

/** 最多回幾筆命中（UI 一次也讀不完更多） */
const MAX_HITS = 200
/** 最多掃幾個檔案（防「不小心指到 C:\\」那種） */
const MAX_SCAN_FILES = 8000
/** 單檔超過這個大小就跳過（多半是打包產物或資料檔） */
const MAX_FILE_BYTES = 1024 * 1024
/** 整趟搜尋的時間上限 */
const TIMEOUT_MS = 15000
/** 命中那一行最多留幾個字（整行幾萬字的 minified 檔會塞爆 IPC） */
const MAX_LINE_CHARS = 200
let searchVersion = 0
let searchInflight = Promise.resolve()
/** 正在跑的原生搜尋：新查詢進來就砍掉 */
let nativeChild = null

function isStopped(state) {
  return Date.now() > state.deadline || (state.version !== undefined && state.version !== searchVersion)
}

/**
 * 走一層目錄，把檔案推進 `out`。跳過的規則跟檔案總管同一份（`files.SKIP_DIRS`），
 * 這樣「搜尋找得到但檔案總管看不到」的怪事不會發生。
 *
 * @param {string} root
 * @param {string} dirFull
 * @param {string[]} out
 * @param {{ scanned: number, deadline: number }} state
 */
async function walk(root, dirFull, out, state) {
  if (out.length >= MAX_SCAN_FILES || isStopped(state)) return
  let dirents
  try {
    dirents = await fsp.readdir(dirFull, { withFileTypes: true })
  } catch {
    return // 沒權限的資料夾安靜跳過，不要讓整趟搜尋失敗
  }
  for (const dirent of dirents) {
    if (out.length >= MAX_SCAN_FILES || isStopped(state)) return
    const full = path.join(dirFull, dirent.name)
    if (dirent.isDirectory()) {
      if (files.SKIP_DIRS.has(dirent.name.toLowerCase())) continue
      await walk(root, full, out, state)
    } else if (dirent.isFile()) {
      out.push(full)
    }
    // symlink 一律不追（跟 listDir 同一條規則，免得繞著循環走）
  }
}

/**
 * git 認得的檔案（絕對路徑）；不是 git 資料夾回 null。跳過規則跟 `walk` 同一份。
 * @param {string} base
 * @returns {Promise<string[] | null>}
 */
async function gitCandidates(base) {
  const rels = await git.projectFiles(base)
  return rels && rels
    .filter((rel) => !rel.split('/').some((part) => files.SKIP_DIRS.has(part.toLowerCase())))
    .map((rel) => path.join(base, rel))
}

/**
 * 找檔名用的清單：git 認得的排前面，再補走一趟資料夾（上限只算補的這一段）。
 * @param {string} root
 * @param {string} base
 * @param {{ scanned: number, deadline: number }} state
 * @returns {Promise<{ paths: string[], truncated: boolean }>}
 */
async function nameCandidates(root, base, state) {
  /** @type {string[]} */
  const walked = []
  const [known] = await Promise.all([gitCandidates(base), walk(root, base, walked, state)])
  return { paths: [...new Set([...(known || []), ...walked])], truncated: walked.length >= MAX_SCAN_FILES }
}

/**
 * @param {unknown} raw
 * @returns {'name'|'content'}
 */
function normalizeMode(raw) {
  return raw === 'name' || raw === 'filename' || raw === 'file' ? 'name' : 'content'
}

/**
 * 專案內搜尋。**純字串比對，不收 regex**（防 ReDoS）。
 *
 * @param {string} root 專案根目錄
 * @param {unknown} rawQuery
 * @param {unknown} rawCaseSensitive
 * @param {unknown} [rawMode] `'name'` 檔名／`'content'` 內容（預設）
 * @returns {Promise<{ query: string, mode: string, hits: Array<{ rel: string, line: number, text: string, kind?: string }>, truncated: boolean, scanned: number, cancelled?: boolean }>}
 */
async function search(root, rawQuery, rawCaseSensitive, rawMode) {
  const mode = normalizeMode(rawMode)
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : ''
  const minLen = mode === 'name' ? 1 : 2
  if (query.length < minLen) {
    throw fail('BAD_QUERY', mode === 'name' ? '請輸入要找的檔名' : '至少要輸入兩個字')
  }
  if (query.length > 200) throw fail('BAD_QUERY', '搜尋字串太長')
  const version = ++searchVersion
  if (nativeChild) nativeChild.kill()
  const previous = searchInflight
  const pending = (async () => {
    await previous.catch(() => {}) // 前一輪的錯誤由它自己的 caller 處理。
    if (mode === 'name') return searchNamesOnce(root, query, rawCaseSensitive, version)
    return searchOnce(root, query, rawCaseSensitive, version)
  })()
  searchInflight = pending
  try { return await pending } finally {
    if (searchInflight === pending) searchInflight = Promise.resolve()
  }
}

/**
 * 只比對檔名（basename 含子字串；大小寫可關）。
 * @param {string} root
 * @param {string} query
 * @param {unknown} rawCaseSensitive
 * @param {number} version
 */
async function searchNamesOnce(root, query, rawCaseSensitive, version) {
  const caseSensitive = rawCaseSensitive === true
  const needle = caseSensitive ? query : query.toLowerCase()
  const base = files.resolveIn(root, '')
  const state = { scanned: 0, deadline: Date.now() + TIMEOUT_MS, version }
  const { paths: candidates, truncated: partial } = await nameCandidates(root, base, state)

  /** @type {Array<{ rel: string, line: number, text: string, kind: string }>} */
  const hits = []
  let truncated = partial
  for (const full of candidates) {
    if (hits.length >= MAX_HITS || isStopped(state)) {
      truncated = true
      break
    }
    state.scanned += 1
    const name = path.basename(full)
    const hay = caseSensitive ? name : name.toLowerCase()
    if (!hay.includes(needle)) continue
    const rel = files.toRel(root, full)
    hits.push({ rel, line: 0, text: name, kind: 'name' })
  }
  // 檔名完全符合／開頭符合排前面
  hits.sort((a, b) => {
    const an = caseSensitive ? a.text : a.text.toLowerCase()
    const bn = caseSensitive ? b.text : b.text.toLowerCase()
    const sa = an === needle ? 0 : an.startsWith(needle) ? 1 : 2
    const sb = bn === needle ? 0 : bn.startsWith(needle) ? 1 : 2
    if (sa !== sb) return sa - sb
    return a.rel.localeCompare(b.rel, 'zh-Hant', { numeric: true, sensitivity: 'base' })
  })
  if (version !== searchVersion) {
    return { query, mode: 'name', hits: [], truncated: false, scanned: state.scanned, cancelled: true }
  }
  return {
    query,
    mode: 'name',
    hits,
    truncated: truncated || Date.now() > state.deadline,
    scanned: state.scanned
  }
}

async function searchOnce(root, query, rawCaseSensitive, version) {
  const caseSensitive = rawCaseSensitive === true
  const cancelled = { query, mode: 'content', hits: [], truncated: false, scanned: 0, cancelled: true }
  const base = files.resolveIn(root, '')
  if (version !== searchVersion) return cancelled
  const known = await gitCandidates(base)
  if (version !== searchVersion) return cancelled
  const exe = resolveProbeExe()
  if (!exe) throw fail('SEARCH_UNAVAILABLE', '找不到搜尋程式（沒跑 npm run build:probe）')
  const result = await searchNative(exe, base, query, caseSensitive, known)
  if (version !== searchVersion) return cancelled
  if (!result) throw fail('SEARCH_FAILED', '搜尋失敗，請再試一次')
  return { query, mode: 'content', ...result }
}

/**
 * 原生版：搜尋字串（有 `known` 就接著 `\0` 分隔的檔案清單，不自己走目錄）走 stdin，stdout 一列 JSON。
 * 起不來、被砍或輸出壞掉都回 null（被新查詢砍掉的由 caller 判斷成已取消）。
 * @returns {Promise<{ hits: Array<{ rel: string, line: number, text: string }>, truncated: boolean, scanned: number } | null>}
 */
function searchNative(exe, base, query, caseSensitive, known) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, ['search', base, caseSensitive ? '1' : '0', String(MAX_HITS), String(MAX_SCAN_FILES),
        String(MAX_FILE_BYTES), String(TIMEOUT_MS), String(MAX_LINE_CHARS), [...files.SKIP_DIRS].join(',')], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore']
      })
    } catch {
      resolve(null)
      return
    }
    nativeChild = child
    // 原生版自己會在 TIMEOUT_MS 收手；多給一點餘裕仍沒結束就砍
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS + 5000)
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stdin.on('error', () => {})
    child.stdin.end(known ? [query.replaceAll('\0', ''), ...known].join('\0') + '\0' : query)
    const done = (value) => {
      clearTimeout(timer)
      if (nativeChild === child) nativeChild = null
      resolve(value)
    }
    child.on('error', () => done(null))
    child.on('close', (code) => {
      if (code !== 0) return done(null)
      try {
        const out = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        done(Array.isArray(out.hits) ? { hits: out.hits, truncated: out.truncated === true, scanned: Number(out.scanned) || 0 } : null)
      } catch {
        done(null)
      }
    })
  })
}

/**
 * 專案裡所有檔案的相對路徑，給「快速開檔」（Ctrl+P）用。
 *
 * 跟檔名搜尋共用 `nameCandidates`，跳過的資料夾與上限都一致——
 * 「搜尋找得到但快速開檔找不到」這種怪事不會發生。清單只給路徑不讀內容，
 * 所以幾千個檔案也只是一趟 readdir 加一趟 git。
 *
 * @param {string} root 專案根目錄
 * @returns {Promise<{ paths: string[], truncated: boolean }>}
 */
async function listFiles(root) {
  const base = files.resolveIn(root, '')
  const state = { scanned: 0, deadline: Date.now() + TIMEOUT_MS }
  const found = await nameCandidates(root, base, state)
  return {
    paths: found.paths.map((full) => files.toRel(root, full)),
    truncated: found.truncated || Date.now() > state.deadline
  }
}

module.exports = {
  MAX_SCAN_FILES,
  MAX_FILE_BYTES,
  MAX_LINE_CHARS,
  normalizeMode,
  search,
  listFiles
}
