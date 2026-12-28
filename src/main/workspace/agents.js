'use strict'

/**
 * 「這個專案跑過哪些 AI CLI 對話」（Main Process）。
 *
 * 只讀不寫；Claude Code／Codex／Grok／OpenCode／Antigravity CLI 都以記錄的工作目錄對專案。
 *
 * **家目錄不是只有 `~/.claude`／`~/.codex` 一個**：CLI 認 `CLAUDE_CONFIG_DIR`／`CODEX_HOME`，
 * 而且被別的工作台（Orca）代跑時，記錄會整包落在它自己的 runtime home 底下
 * （實測 `CODEX_HOME=%APPDATA%\orca\codex-runtime-home\home`）。只看預設家目錄的話，
 * 明明剛跑過的對話在面板上一筆都不會出現。同一個 session 可能同時出現在好幾個家目錄
 * （備份／回填），所以最後要照 `agent + id` 去重。
 *
 * `codeusage/index.js` 的 `jsonlSources()` 是另一組事實（它要游標與桶子，形狀不同），
 * 那邊維持只掃預設家目錄——**改這裡不必連動那裡**。
 *
 * 恢復指令是 main 的固定表（跟 `terminal/store.js` 的 shell／preset 同一條規則）：
 * renderer 只送 `{ agent, sessionId }`，指令字串在這裡組。
 */

const fs = require('../raw-fs')
const fsp = require('../raw-fs').promises
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { promisify } = require('util')
const formats = require('./agent-formats')
const { fail } = require('../user-error')

/** 最多回幾筆（側欄看得完的量） */
const MAX_SESSIONS = 30
/** 只看這麼多天內動過的 */
const WINDOW_DAYS = 60
/** 掃描時最多碰幾個檔案（Codex 一天好幾份，半年下來上千） */
const MAX_SCAN_FILES = 600
/** 往下找幾層；從這個數字開始掃＝只看那一層 */
const MAX_DEPTH = 6
/** 每個檔案只讀開頭這麼多位元組來找標題（Codex 的第一行帶著整份系統提示，很大） */
const HEAD_BYTES = 256 * 1024
/** 標題長度：側欄整段攤開顯示；ponytail: 貼了整份 log 當第一句的話只留前面這麼多 */
const MAX_TITLE = 500
/** 每頁只留有限內容；單一巨型訊息也分段，可繼續讀到最後。 */
const PAGE_CHARS = 256 * 1024
const TEXT_CHARS = 64 * 1024
const PAGE_TURNS = 40
/** 「改過／讀過」各列幾個檔案 */
const MAX_FILE_LIST = 30

/** session id 的樣子（會被組進指令，一定要卡死） */
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/

/** 別的工作台（Orca）的資料夾。它會用自己的 runtime home 代跑 Claude／Codex。 */
const ORCA_DATA = process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  : process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca')

/**
 * 去掉不存在的、解開連結、去重。順序＝優先序（環境變數最前面）。
 * @param {string[]} list
 * @returns {string[]}
 */
function existingDirs(list) {
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const dir = typeof raw === 'string' ? raw.trim() : ''
    if (!dir) continue
    let real = ''
    try {
      if (!fs.statSync(dir).isDirectory()) continue
      real = fs.realpathSync.native(dir)
    } catch {
      continue
    }
    const key = process.platform === 'win32' ? real.toLowerCase() : real
    if (seen.has(key)) continue
    seen.add(key)
    out.push(real)
  }
  return out
}

/**
 * Claude Code 的家目錄。`CLAUDE_CONFIG_DIR` 是官方的覆寫，可以用逗號給好幾個。
 * @returns {string[]}
 */
function claudeHomes() {
  return existingDirs([
    ...String(process.env.CLAUDE_CONFIG_DIR || '').split(','),
    path.join(os.homedir(), '.claude'),
    path.join(ORCA_DATA, 'claude-runtime-home', 'home')
  ])
}

/**
 * Codex 的家目錄。`CODEX_HOME` 是官方的覆寫——被 Orca 代跑時整份記錄都在那裡。
 * @returns {string[]}
 */
function codexHomes() {
  return existingDirs([
    process.env.CODEX_HOME || '',
    path.join(os.homedir(), '.codex'),
    path.join(ORCA_DATA, 'codex-runtime-home', 'home')
  ])
}

/**
 * 這份記錄是誰跑的（給 UI 標一下）。預設家目錄不標，免得每一列都掛個沒資訊量的標籤。
 * @param {string} home
 * @returns {string}
 */
function sourceLabel(home) {
  const key = process.platform === 'win32' ? home.toLowerCase() : home
  const orca = process.platform === 'win32' ? ORCA_DATA.toLowerCase() : ORCA_DATA
  if (key.startsWith(orca)) return 'Orca'
  const base = path.basename(home)
  return base === '.claude' || base === '.codex' ? '' : base
}

/**
 * 這些工具是真的動到磁碟。**判斷只看這一條**：不認得的工具名一律算「讀過」——
 * 不可以憑空說 agent 改過人家的檔案。所以刻意沒有對應的 READ_TOOLS
 * （多一份「看起來會參與判斷、其實不會」的清單只會誤導下一個人）。
 */
const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch|str_replace(_based)?_edit_tool|create_file)$/i

/**
 * 恢復指令的固定表。**renderer 不准送指令字串。**
 * @type {Record<string, { label: string, resume: (id: string) => string }>}
 */
const AGENTS = {
  claude: { label: 'Claude Code', resume: (id) => `claude --resume ${id}` },
  codex: { label: 'Codex', resume: (id) => `codex resume --no-daemon --no-alt-screen ${id}` },
  grok: { label: 'Grok', resume: (id) => `grok --minimal --no-alt-screen --resume ${id}` },
  opencode: { label: 'OpenCode', resume: (id) => `opencode --session ${id}` },
  agy: { label: 'Antigravity', resume: (id) => `agy --conversation ${id}` }
}

/**
 * Claude Code 用「把工作目錄裡所有非英數字元換成 `-`」當資料夾名。
 * 例：`D:\Code\My_Project\App` → `D--Code-My-Project-App`（底線也算非英數字元）。
 * @param {string} full
 * @returns {string}
 */
function encodeClaudeDir(full) {
  return full.replace(/[^A-Za-z0-9-]/g, '-')
}

const zstdDecompress = promisify(zlib.zstdDecompress)

/**
 * 讀檔案開頭（或結尾）。整份讀進來會爆（單一 session 可以到幾十 MB）。
 * Codex 會把舊對話壓成 `.jsonl.zst`，只解得開的那一段就夠用。
 * @param {string} file
 * @param {boolean} [fromEnd]
 * @returns {Promise<string[]>} 那一段的每一行
 */
async function edgeLines(file, fromEnd = false) {
  let handle
  try {
    handle = await fsp.open(file, 'r')
  } catch {
    return []
  }
  try {
    const buf = Buffer.alloc(HEAD_BYTES)
    const start = fromEnd ? Math.max(0, (await handle.stat()).size - HEAD_BYTES) : 0
    const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, start)
    const bytes = buf.subarray(0, bytesRead)
    const text = file.endsWith('.zst')
      ? (await zstdDecompress(bytes, { finishFlush: zlib.constants.ZSTD_e_flush })).subarray(0, HEAD_BYTES)
      : bytes
    return text.toString('utf8').split('\n')
  } catch {
    return []
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * 這段文字適不適合當標題。CLI 開場都會先塞一整份 AGENTS.md／系統提示進第一則
 * 「使用者訊息」，拿它當標題的話每一筆看起來都一模一樣。
 * @param {unknown} text
 * @returns {boolean}
 */
function looksLikePrompt(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length < 2) return false
  if (trimmed.startsWith('<')) return false
  if (trimmed.startsWith('#') && /INSTRUCTIONS|AGENTS\.md/i.test(trimmed.slice(0, 200))) return false
  if (/^Caveat: The messages below/i.test(trimmed)) return false
  return true
}

/**
 * @param {string} text
 * @returns {string}
 */
function toTitle(text) {
  return text.trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE)
}

/**
 * 從 Claude 的 jsonl 開頭找第一則真的是使用者打的訊息。
 * @param {string[]} lines
 * @returns {string}
 */
function claudeTitle(lines) {
  for (const line of lines) {
    if (!line.includes('"type":"user"')) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const content = obj?.message?.content
    const raw = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.find((part) => part?.type === 'text')?.text
        : ''
    // 貼上的長文會包一層標籤，裡面才是使用者的話
    const text = typeof raw === 'string' ? raw.replace(/<\/?pasted_content[^>]*>/g, '') : ''
    if (looksLikePrompt(text)) return toTitle(text)
  }
  return ''
}

/**
 * Claude 自己取的標題（整份檔案會重複寫，所以看結尾）。第一句讀不到時用：
 * 夾了大圖的話那一行比 `HEAD_BYTES` 還長。
 * @param {string} file
 * @returns {Promise<string>}
 */
async function claudeSavedTitle(file) {
  for (const line of (await edgeLines(file, true)).reverse()) {
    if (!/"type":"(?:custom|ai)-title"/.test(line)) continue
    try {
      const obj = JSON.parse(line)
      const title = toTitle(String(obj.customTitle || obj.aiTitle || ''))
      if (title) return title
    } catch {
      // 切到一半的那行 → 往前找
    }
  }
  return ''
}

/**
 * 從 Codex 的 rollout 檔開頭取 `{ cwd, sessionId, title }`。
 * @param {string[]} lines
 * @returns {{ cwd: string, sessionId: string, title: string }}
 */
function codexHead(lines) {
  let cwd = ''
  let sessionId = ''
  let title = ''
  for (const line of lines) {
    if (!line) continue
    if (!cwd && line.includes('"session_meta"')) {
      try {
        const obj = JSON.parse(line)
        cwd = typeof obj?.payload?.cwd === 'string' ? obj.payload.cwd : ''
        sessionId = typeof obj?.payload?.id === 'string'
          ? obj.payload.id
          : typeof obj?.payload?.session_id === 'string'
            ? obj.payload.session_id
            : ''
        // 子代理是母 thread 的重播，列出來只會多一份一模一樣的；使用者自己 fork 的沒有母 thread，要留
        if (obj?.payload?.parent_thread_id) {
          return { cwd: '', sessionId: '', title: '' }
        }
      } catch {
        // 壞掉的第一行 → 這份跳過
      }
      continue
    }
    if (!title && line.includes('"role":"user"')) {
      try {
        const obj = JSON.parse(line)
        const text = obj?.payload?.content?.find?.((part) => part?.type === 'input_text')?.text
        if (looksLikePrompt(text)) title = toTitle(text)
      } catch {
        // 這行不是就算了
      }
    }
    if (cwd && title) break
  }
  return { cwd, sessionId, title }
}

/**
 * 遞迴收檔案（不追 symlink，跟 `codeusage/scan.js` 同一條規矩）。
 * @param {string} dir
 * @param {number} sinceMs
 * @param {Array<{ file: string, mtime: number }>} out
 * @param {number} depth
 * @returns {Promise<void>} 非同步：Codex 的 sessions 一掃幾百份，同步 stat 會卡住主程序
 */
async function collect(dir, sinceMs, out, depth = 0, sessionId = '') {
  if (depth > MAX_DEPTH || out.length >= MAX_SCAN_FILES) return
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  // Codex 的資料夾與檔名是日期：新的先看，超過上限時丟掉的才是舊的
  entries.sort((a, b) => (a.name < b.name ? 1 : -1))
  for (const entry of entries) {
    if (out.length >= MAX_SCAN_FILES) return
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await collect(full, sinceMs, out, depth + 1, sessionId)
      continue
    }
    if (!entry.isFile() || !/\.jsonl(?:\.zst)?$/.test(entry.name) || (sessionId && !entry.name.includes(sessionId))) continue
    let stat
    try {
      stat = await fsp.stat(full)
    } catch {
      continue
    }
    if (stat.mtimeMs < sinceMs) continue
    out.push({ file: full, mtime: stat.mtimeMs })
  }
}

/**
 * 從 Codex 的工具參數（一整包 JSON 字串）裡挑出檔案路徑。挑不到就回空字串——
 * 猜不到不是問題，硬猜才是（會把不相干的字串當成專案裡的檔案）。
 * @param {string} args
 * @returns {string}
 */
function codexFileArg(args) {
  const match = /"(?:path|file_path|file)"\s*:\s*"((?:[^"\\]|\\.){1,400})"/.exec(args || '')
  if (!match) return ''
  try {
    return JSON.parse(`"${match[1]}"`)
  } catch {
    return ''
  }
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function samePath(a, b) {
  if (!a || !b) return false
  const norm = (v) => path.resolve(v).replace(/[\\/]+$/, '')
  const x = norm(a)
  const y = norm(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/**
 * 把 agent log 裡的檔案路徑限制在目前專案，並回傳 renderer 可用的相對路徑。
 * Log 常會記絕對路徑；專案外的路徑不能交給 renderer 的開檔 IPC。
 * @param {string} projectPath
 * @param {unknown} rawPath
 * @returns {string}
 */
function normalizeProjectFile(projectPath, rawPath) {
  if (typeof projectPath !== 'string' || typeof rawPath !== 'string') return ''
  const value = rawPath.trim()
  if (!value || value.includes('\0') || value.includes('://')) return ''
  if (/^[A-Za-z]:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return ''

  const root = path.resolve(projectPath)
  const full = path.resolve(root, value)
  const rootKey = root.toLowerCase()
  const fullKey = full.toLowerCase()
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
  const inside = process.platform === 'win32'
    ? (fullKey === rootKey || fullKey.startsWith(rootPrefix.toLowerCase()))
    : (full === root || full.startsWith(rootPrefix))
  if (!inside || samePath(root, full)) return ''
  return path.relative(root, full).split(path.sep).join('/')
}

/**
 * 這個專案底下跑過的 agent 對話。
 * @param {string} projectPath 專案根目錄（絕對路徑，由 main 從 store 取）
 * @returns {Promise<Array<{ agent: string, agentLabel: string, id: string, title: string, mtime: number }>>}
 */
async function codexTitles(home) {
  const file = path.join(home, 'session_index.jsonl')
  try {
    if ((await fsp.stat(file)).size > 8 * 1024 * 1024) return new Map()
    const titles = new Map()
    for (const line of (await fsp.readFile(file, 'utf8')).split('\n')) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (typeof row?.id === 'string' && ID_RE.test(row.id) && typeof row.thread_name === 'string') titles.set(row.id, toTitle(row.thread_name))
    }
    return titles
  } catch (error) {
    // Codex 寫入中會鎖住檔案；沒有標題不該讓整份 AI 記錄失敗
    if (error.code !== 'ENOENT') console.error('[workspace] 讀 Codex 標題失敗:', error.code || error)
    return new Map()
  }
}

/** OpenCode 沒取名時存的預設標題（`New session - <ISO 時間>`），等於沒有標題 */
const PLACEHOLDER_TITLE = /^New session - \d{4}-\d\d-\d\dT/

/** 有沒有可以顯示的標題；沒標題的多半是開了沒講話的空對話 */
function hasTitle(row) {
  const title = String(row.sessionTitle || row.title || '').trim()
  return Boolean(title) && !PLACEHOLDER_TITLE.test(title)
}

/**
 * @param {string} projectPath
 * @param {string} [agent]
 * @param {{ titledOnly?: boolean }} [options] titledOnly：拿掉沒有標題的空白對話（側欄顯示用；接續綁定要全部）
 */
async function sessions(projectPath, agent = '', { titledOnly = false } = {}) {
  const sinceMs = Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000
  /** @type {Array<{ agent: string, agentLabel: string, id: string, title: string, mtime: number, source: string }>} */
  const out = []

  // Claude：資料夾名就是編碼過的 cwd，不必逐檔開來確認
  for (const home of !agent || agent === 'claude' ? claudeHomes() : []) {
    /** @type {Array<{ file: string, mtime: number }>} */
    const found = []
    // 只看這一層：底下 `<對話>/subagents/` 是子代理的紀錄，不能接續，還會把真的對話擠出名額
    await collect(path.join(home, 'projects', encodeClaudeDir(projectPath)), sinceMs, found, MAX_DEPTH)
    found.sort((a, b) => b.mtime - a.mtime)
    // 只要有標題的話，空對話不佔名額；最多多看一倍份數，避免整堆空檔逐個開
    let taken = 0
    for (const item of found.slice(0, titledOnly ? MAX_SESSIONS * 2 : MAX_SESSIONS)) {
      if (taken >= MAX_SESSIONS) break
      const id = path.basename(item.file, '.jsonl')
      if (!ID_RE.test(id)) continue
      const title = claudeTitle(await edgeLines(item.file)) || await claudeSavedTitle(item.file)
      if (titledOnly && !hasTitle({ title })) continue
      taken += 1
      out.push({
        agent: 'claude',
        agentLabel: AGENTS.claude.label,
        id,
        title,
        mtime: item.mtime,
        source: sourceLabel(home)
      })
    }
  }

  // Codex：檔名不含 cwd，只能開第一行看 session_meta
  for (const home of !agent || agent === 'codex' ? codexHomes() : []) {
    const titles = await codexTitles(home)
    /** @type {Array<{ file: string, mtime: number }>} */
    const found = []
    for (const root of ['sessions', 'archived_sessions']) {
      await collect(path.join(home, root), sinceMs, found)
    }
    found.sort((a, b) => b.mtime - a.mtime)
    let taken = 0
    // 限量並行讀檔，避免數百份紀錄逐個等待磁碟；結果仍照原本時間順序取前 30 筆。
    for (let offset = 0; offset < found.length && taken < MAX_SESSIONS; offset += 8) {
      const batch = found.slice(offset, offset + 8)
      const heads = await Promise.all(batch.map(item => edgeLines(item.file).then(codexHead)))
      for (const [index, item] of batch.entries()) {
        if (taken >= MAX_SESSIONS) break
        const head = heads[index]
        if (!head.sessionId || !samePath(head.cwd, projectPath)) continue
        if (!ID_RE.test(head.sessionId)) continue
        taken += 1
        out.push({
          agent: 'codex',
          agentLabel: AGENTS.codex.label,
          id: head.sessionId,
          title: head.title,
          sessionTitle: titles.get(head.sessionId) || '',
          mtime: item.mtime,
          source: sourceLabel(home)
        })
      }
    }
  }

  const extra = !agent || !['claude', 'codex'].includes(agent) ? await formats.extraSessions(projectPath, samePath, ID_RE, '', titledOnly) : []
  out.push(...extra.filter(row => !agent || row.agent === agent).map(row => ({ ...row, agentLabel: AGENTS[row.agent].label, source: sourceLabel(row.home) })))
  // 先去重再過濾：同一段對話只有一份讀得到標題時，去重會把標題補上
  return latestPerAgent(titledOnly ? dedupeSessions(out).filter(hasTitle) : out)
}

/**
 * 同一個 session 可能同時躺在好幾個家目錄（備份／回填）或 `sessions` 與
 * `archived_sessions` 兩邊。留最新的那一份，並依時間由新到舊排好。
 * 純函式，可直接 node 測。
 * @template {{ agent: string, id: string, mtime: number, title?: string }} T
 * @param {T[]} rows
 * @returns {T[]}
 */
function dedupeSessions(rows) {
  /** @type {Map<string, T>} */
  const best = new Map()
  for (const row of rows) {
    const key = `${row.agent}:${row.id}`
    const prev = best.get(key)
    if (!prev) {
      best.set(key, row)
      continue
    }
    // 新的比較新就換掉；標題只有一邊讀得到時，補上有標題的那一份
    const next = row.mtime > prev.mtime ? row : prev
    const other = row.mtime > prev.mtime ? prev : row
    if (!next.title && other.title) next.title = other.title
    best.set(key, next)
  }
  return [...best.values()].sort((a, b) => b.mtime - a.mtime)
}

/**
 * 每家各留最新幾筆。五家混在一起再切一段的話，比較忙的那家會把另一家整段擠掉。
 * @template {{ agent: string, id: string, mtime: number, title?: string }} T
 * @param {T[]} rows
 * @param {number} [limit]
 * @returns {T[]}
 */
function latestPerAgent(rows, limit = MAX_SESSIONS) {
  const taken = new Map()
  const out = []
  for (const row of dedupeSessions(rows)) {
    const count = taken.get(row.agent) || 0
    if (count >= limit) continue
    taken.set(row.agent, count + 1)
    out.push(row)
  }
  return out
}

/**
 * 找出「這個專案的這一段對話」的記錄檔。**這是接續與檢視共用的那道門**：
 * 專案對不上（Codex 的 `session_meta.cwd`、Claude 的資料夾名）就找不到，
 * 也就接續不了——renderer 只送 id，配不配得起來由這裡說了算。
 *
 * 同一個 id 可能在好幾個家目錄各有一份，取最新的。
 * @param {string} projectPath
 * @param {string} agent
 * @param {string} sessionId
 * @returns {Promise<{ file: string, home: string, mtime: number }>}
 */
async function findSessionFile(projectPath, agent, sessionId) {
  if (!AGENTS[agent]) throw fail('BAD_AGENT', '不支援的 AI 工具')
  if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) {
    throw fail('BAD_SESSION', '對話代碼不合法')
  }
  /** @type {{ file: string, home: string, mtime: number } | null} */
  let best = null
  const take = (file, home) => {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return
    }
    if (!best || stat.mtimeMs > best.mtime) best = { file, home, mtime: stat.mtimeMs }
  }
  if (agent === 'claude') {
    for (const home of claudeHomes()) {
      take(path.join(home, 'projects', encodeClaudeDir(projectPath), `${sessionId}.jsonl`), home)
    }
  } else if (agent === 'codex') {
    for (const home of codexHomes()) {
      /** @type {Array<{ file: string, mtime: number }>} */
      const matches = []
      for (const root of ['sessions', 'archived_sessions']) {
        await collect(path.join(home, root), 0, matches, 0, sessionId)
      }
      // 由新到舊，命中第一個就停。不停的話每按一次接續／檢視都要把這個家目錄底下
      // 最多 MAX_SCAN_FILES 份記錄各讀 HEAD_BYTES 的檔頭，只為了挑出同一份的最新版。
      matches.sort((a, b) => b.mtime - a.mtime)
      for (const match of matches) {
        const head = codexHead(await edgeLines(match.file))
        if (head.sessionId !== sessionId || !samePath(head.cwd, projectPath)) continue
        take(match.file, home)
        break
      }
    }
  }
  if (!['claude', 'codex'].includes(agent)) {
    const rows = await formats.extraSessions(projectPath, samePath, ID_RE, sessionId)
    best = rows.filter(row => row.agent === agent && row.id === sessionId).sort((a, b) => b.mtime - a.mtime)[0] || null
  }
  if (!best) throw fail('SESSION_NOT_FOUND', '這個專案底下找不到那一段對話的記錄')
  return best
}

/**
 * 接續一段對話。**指令由 main 組，而且要先確認這段對話真的屬於這個專案**——
 * 光驗 id 格式的話，renderer 送別的專案（甚至別人的）session id 進來照樣接得起來。
 * @param {string} projectPath
 * @param {string} agent
 * @param {string} sessionId
 * @returns {Promise<{ agent: string, agentLabel: string, sessionId: string, command: string, source: string }>}
 */
async function resume(projectPath, agent, sessionId) {
  const found = await findSessionFile(projectPath, agent, sessionId)
  return {
    agent,
    agentLabel: AGENTS[agent].label,
    sessionId,
    command: resumeCommand(agent, sessionId),
    home: found.home,
    source: sourceLabel(found.home)
  }
}

async function conversationSource(projectPath, agent, sessionId, conversationOnly) {
  try {
    return await findSessionFile(projectPath, agent, sessionId)
  } catch (error) {
    if (!(conversationOnly && agent === 'agy' && error.code === 'SESSION_NOT_FOUND')) throw error
    const owned = formats.agyOwnedFile(sessionId)
    if (!owned) throw error
    return owned
  }
}

function ownedConversation(agent, sessionId) {
  return agent === 'agy' ? formats.agyOwnedFile(sessionId) : null
}

/**
 * 讀取並結構化解析單一會話（卡片式檢視，不需 resume）
 * @param {string} projectPath
 * @param {string} agent
 * @param {string} sessionId
 */
async function sessionDetail(projectPath, agent, sessionId, cursor = null, conversationOnly = false) {
  const pageCursor = validateCursor(cursor)
  const found = await conversationSource(projectPath, agent, sessionId, conversationOnly)
  const stat = await fsp.stat(found.file)
  const turns = [], toolUsage = {}, editedFiles = new Set(), readFiles = new Set()
  let chars = 0, nextCursor = null
  for await (const record of formats.records(found, agent, pageCursor.offset, conversationOnly)) {
    const parsed = record.turns.flatMap(turn => [
      ...(turn.text ? [{ ...turn, tools: undefined }] : []),
      ...(turn.tools || []).map(tool => ({ role: 'assistant', text: '', tools: [tool] }))
    ])
    const first = record.offset === pageCursor.offset ? pageCursor.part : 0
    for (let part = first; part < parsed.length; part++) {
      const turn = parsed[part], tool = turn.tools?.[0], value = tool ? String(tool.detail || '') : turn.text
      let textOffset = record.offset === pageCursor.offset && part === pageCursor.part ? pageCursor.text : 0
      do {
        if (turns.length >= PAGE_TURNS || chars >= PAGE_CHARS) {
          nextCursor = { offset: record.offset, part, text: textOffset }
          break
        }
        let end = Math.min(value.length, textOffset + TEXT_CHARS)
        if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--
        const chunk = value.slice(textOffset, end)
        const position = { offset: record.offset, part, text: textOffset }
        turns.push(tool ? { ...turn, tools: [{ ...tool, detail: chunk }], continued: textOffset > 0 }
          : { ...turn, text: chunk, continued: textOffset > 0, ...(conversationOnly ? { cursor: position } : {}) })
        if (tool && textOffset === 0) {
          toolUsage[tool.name] = (toolUsage[tool.name] || 0) + 1
          const file = normalizeProjectFile(projectPath, codexFileArg(value))
          if (file) (EDIT_TOOLS.test(tool.name) ? editedFiles : readFiles).add(file)
        }
        chars += chunk.length; textOffset = end
      } while (textOffset < value.length)
      if (nextCursor) break
    }
    if (nextCursor) break
  }
  const edited = [...editedFiles].slice(0, MAX_FILE_LIST)
  const read = [...readFiles].filter(file => !editedFiles.has(file)).slice(0, MAX_FILE_LIST)
  return {
    agent, agentLabel: AGENTS[agent].label, id: sessionId, sessionId,
    title: turns.find(t => t.role === 'user')?.text?.slice(0, 60) || sessionId,
    mtime: stat.mtimeMs, source: sourceLabel(found.home), file: found.file,
    truncated: false, hasMore: Boolean(nextCursor), pageCursor, nextCursor,
    limitations: agent === 'agy' ? ['Antigravity 的部分工具結果以保護格式儲存；對話文字會完整分頁，工具結果顯示可讀摘要。'] : [],
    prompts: turns.filter(t => t.role === 'user').map(t => ({ text: t.text })),
    toolCallsCount: Object.values(toolUsage).reduce((sum, count) => sum + count, 0),
    toolCallsBreakdown: toolUsage, editedFiles: edited, readFiles: read, turns,
    stats: { totalTurns: turns.length, toolUsage, editedFiles: edited, readFiles: read }
  }
}

function validateCursor(cursor) {
  if (cursor == null) return { offset: 0, part: 0, text: 0 }
  if (typeof cursor !== 'object' || !['offset', 'part', 'text'].every(key => Number.isSafeInteger(cursor[key]) && cursor[key] >= 0)) {
    throw fail('BAD_CURSOR', '對話頁碼不合法')
  }
  return { offset: cursor.offset, part: cursor.part, text: cursor.text }
}

/**
 * 組出恢復對話的指令字串（安全白名單，防止指令注入）。
 * @param {string} agent
 * @param {string} sessionId
 * @returns {string}
 */
function resumeCommand(agent, sessionId) {
  const spec = AGENTS[agent]
  if (!spec) throw fail('BAD_AGENT', '不支援的 AI 工具')
  if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) {
    throw fail('BAD_SESSION', '對話代碼不合法')
  }
  return spec.resume(sessionId)
}

module.exports = {
  AGENTS,
  MAX_SESSIONS,
  ID_RE,
  EDIT_TOOLS,
  claudeHomes,
  codexHomes,
  dedupeSessions,
  latestPerAgent,
  codexFileArg,
  resume,
  findSessionFile,
  encodeClaudeDir,
  looksLikePrompt,
  codexHead,
  samePath,
  hasTitle,
  sessions,
  list: sessions,
  resumeCommand,
  sessionDetail,
  sessionConversation: (projectPath, agent, sessionId, cursor) => sessionDetail(projectPath, agent, sessionId, cursor, true),
  ownedConversation
}
