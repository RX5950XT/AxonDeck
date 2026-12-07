'use strict'

/**
 * 終端機工作階段的側欄 metadata 持久化（Main Process）。
 *
 * 寫在 `<userData>/terminals.json`，比照 `chat-store.js`：獨立 electron-store 實例、
 * 所有讀寫走同一條 chain，避免並行 IPC 互相覆蓋整份檔案。
 *
 * **只存 metadata，不存畫面內容**：scrollback 是暫時的（重開 App 之後那個 pty 早就沒了），
 * 塞進 JSON 只會讓每次改名都重寫好幾 MB。重開後階段還在側欄，點下去才在記住的 cwd 重開 shell。
 *
 * shell 與啟動指令都是這裡的固定表，renderer 只送 key——這是整個終端機功能的信任邊界，
 * 讓 renderer 指定執行檔路徑等於把 App 變成「幫你執行任意程式」的跳板。
 */

const fs = require('fs')
const path = require('path')
const os = require('os')

// 這支也會被複製進終端機宿主的執行環境（host-runtime.js 的 HOST_FILES：Windows 退路與 macOS），
// 那裡只有同資料夾那幾支：../platform、./linux-containers、../serial-store 都不能在載入時 require
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const IS_LINUX = process.platform === 'linux'
/** Linux（終端機在主程序內跑）才用得到的容器 shell，懶載入 */
let containers = null
const linuxContainers = () => (containers ||= require('./linux-containers'))

/** 最多幾個工作階段（每個都是一顆真的 conhost，沒有上限會把機器吃光） */
const MAX_SESSIONS = 20
/** 標題長度上限 */
const MAX_TITLE = 60

/** Windows 可用的 shell。renderer 只送 key，執行檔在這裡解析。 */
const WINDOWS_SHELLS = {
  pwsh: { label: 'PowerShell 7', exe: 'pwsh.exe' },
  powershell: { label: 'Windows PowerShell', exe: 'powershell.exe' },
  cmd: { label: '命令提示字元', exe: 'cmd.exe' },
  // 預設發行版的 bash；不帶參數 wsl.exe 會把目前的 Windows 資料夾換成 /mnt/<碟>/… 開在那裡。
  // ponytail: 只看 wsl.exe 在不在，沒裝發行版的機器點下去會看到 WSL 自己的安裝說明
  wsl: { label: 'WSL（Linux）', exe: 'wsl.exe' }
}

/** Linux／POSIX：bash／zsh／fish（有裝才 available）。 */
const LINUX_SHELLS = {
  bash: { label: 'Bash', exe: 'bash' },
  zsh: { label: 'Zsh', exe: 'zsh' },
  fish: { label: 'Fish', exe: 'fish' }
}

/** 可用的 shell（依平台；Windows 行為不變）。 */
/** macOS：系統內建 zsh／bash 指名 /bin，fish／pwsh 多半是 Homebrew 裝的 */
const MAC_SHELLS = {
  zsh: { label: 'Zsh', exe: '/bin/zsh' },
  bash: { label: 'Bash', exe: '/bin/bash' },
  fish: { label: 'Fish', exe: 'fish' },
  pwsh: { label: 'PowerShell 7', exe: 'pwsh' }
}

const SHELLS = IS_WIN ? WINDOWS_SHELLS : IS_MAC ? MAC_SHELLS : LINUX_SHELLS

/**
 * 應用內終端機的 AI 一律免逐項批准；Claude、agy 另外開 Remote Control（手機／網頁可接手）。
 * Codex 的遙控要背景 daemon（跟 --no-daemon 衝突）、OpenCode 是另外 `opencode pair`，都不是啟動旗標；Grok 沒有。
 * 新開與接續對話都從這裡組；旗標放在 resume／session 旗標前面（agent-processes 從指令列抓 id）。
 */
const AUTO = {
  claude: 'claude --dangerously-skip-permissions --remote-control',
  codex: 'codex --dangerously-bypass-approvals-and-sandbox',
  opencode: 'opencode --auto',
  agy: 'agy --dangerously-skip-permissions --remote-control',
  grok: 'grok --permission-mode bypassPermissions --minimal --no-alt-screen'
}
// ponytail: Codex 的 Windows 背景 daemon 會彈出工具視窗；macOS 不需 --no-daemon。
const CODEX_UI = IS_WIN ? '--no-daemon --no-alt-screen' : '--no-alt-screen'

/** 開好之後自動送出的第一行指令。同樣只收 key。 */
const PRESETS = {
  shell: { label: '純 shell', command: '' },
  claude: { label: 'Claude Code', command: AUTO.claude },
  codex: { label: 'Codex CLI', command: `${AUTO.codex} ${CODEX_UI}` },
  opencode: { label: 'OpenCode', command: AUTO.opencode },
  agy: { label: 'Antigravity CLI', command: AUTO.agy },
  grok: { label: 'Grok CLI', command: AUTO.grok }
}

const DEFAULT_SHELL = IS_WIN ? 'pwsh' : IS_MAC ? 'zsh' : 'bash'
const DEFAULT_PRESET = 'shell'
/** normalizeShell 找不到指定 key 時，依序試這些（必須都在 SHELLS 裡）。 */
const SHELL_FALLBACKS = IS_WIN
  ? ['pwsh', 'powershell', 'cmd']
  : IS_MAC ? ['zsh', 'bash', 'fish', 'pwsh'] : ['bash', 'zsh', 'fish']

/** 跟宿主 `valid_id` 同一條。hook 與環境變數只收這個形狀。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/
/** Claude Code 的 session id：8-4-4-4-12 十六進位。 */
const CLAUDE_SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_CLAUDE_TRANSCRIPT = 1024

/**
 * 這個工作階段屬於哪個專案（`workspaces.json` 的 `w_...`）。**可選**——
 * 舊的 terminals.json 沒有這個欄位，缺值一律視為「未分類」。
 * @param {unknown} value
 * @returns {string}
 */
function normalizeProjectId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : ''
}

/** @type {Map<string, string>} */
const exeCache = new Map()

/**
 * 在 PATH 上找執行檔。找不到回空字串，讓呼叫端能退回別的 shell。
 * @param {string} name
 * @returns {string}
 */
function resolveExe(name) {
  const cached = exeCache.get(name)
  if (cached !== undefined) return cached
  let found = ''
  if (name.includes('/') || name.includes('\\')) {
    try {
      if (fs.statSync(name).isFile()) found = name
    } catch { /* 找不到 */ }
    exeCache.set(name, found)
    return found
  }
  const extra = !IS_WIN ? ['/opt/homebrew/bin', '/usr/local/bin', '/bin', '/usr/bin'] : []
  const dirs = [...String(process.env.PATH || '').split(path.delimiter), ...extra]
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try {
      if (fs.statSync(candidate).isFile()) {
        found = candidate
        break
      }
    } catch {
      // 這個目錄沒有，繼續找
    }
  }
  // Linux：PATH 偶爾缺 /bin，補幾個常見位置（不接受任意路徑，只認白名單檔名）
  if (!found && !IS_WIN && typeof name === 'string' && /^[A-Za-z0-9._+-]+$/.test(name)) {
    for (const dir of ['/bin', '/usr/bin', '/usr/local/bin']) {
      const candidate = path.join(dir, name)
      try {
        if (fs.statSync(candidate).isFile()) {
          found = candidate
          break
        }
      } catch {
        // 下一個
      }
    }
  }
  exeCache.set(name, found)
  return found
}

/**
 * 目前這台機器裝了哪些 shell（給 renderer 填下拉選單）。
 * @returns {Array<{ key: string, label: string, available: boolean }>}
 */
/** 測試可注入；正式路徑用 linux-containers.listContainersSync。 */
let listLinuxContainers = () => linuxContainers().listContainersSync()
/** @type {Array<{ key: string, exe: string, args?: string[] }>} */
let lastContainerShells = []
function setListLinuxContainers(fn) {
  listLinuxContainers = typeof fn === 'function' ? fn : () => linuxContainers().listContainersSync()
}

/**
 * 內建 shell 或 distrobox／toolbox 容器。
 * @param {unknown} key
 * @returns {{ label: string, exe: string, args?: string[] } | null}
 */
function shellDef(key) {
  if (typeof key === 'string' && SHELLS[key]) return SHELLS[key]
  if (!IS_LINUX) return null
  const parsed = linuxContainers().parseKey(key)
  if (!parsed) return null
  return linuxContainers().commandFor(key)
}

function availableShells() {
  const base = Object.entries(SHELLS).map(([key, def]) => ({
    key,
    label: def.label,
    available: Boolean(resolveExe(def.exe))
  }))
  if (!IS_LINUX) return base
  let extras = []
  try { extras = listLinuxContainers() || [] } catch { extras = [] }
  lastContainerShells = extras
  return base.concat(extras.map((item) => ({
    key: item.key,
    label: item.label,
    available: true
  })))
}

/**
 * @returns {Array<{ key: string, label: string }>}
 */
function availablePresets() {
  return Object.entries(PRESETS).map(([key, def]) => ({ key, label: def.label }))
}

/**
 * 把 renderer 給的 shell key 收斂成「這台機器真的有」的一個。
 * @param {unknown} key
 * @returns {string}
 */
function normalizeShell(key) {
  if (IS_LINUX && typeof key === 'string' && lastContainerShells.some((item) => item.key === key)) return key
  const extra = shellDef(key)
  if (extra && !SHELLS[key] && (resolveExe(extra.exe) || linuxContainers().hasCommand(extra.exe))) return key
  if (typeof key === 'string' && SHELLS[key] && resolveExe(SHELLS[key].exe)) return key
  for (const candidate of SHELL_FALLBACKS) {
    if (SHELLS[candidate] && resolveExe(SHELLS[candidate].exe)) return candidate
  }
  // 理論上至少會有一個；都沒有就回預設 key（spawn 時會再失敗）
  return DEFAULT_SHELL
}

/**
 * @param {unknown} key
 * @returns {string}
 */
function normalizePreset(key) {
  return typeof key === 'string' && PRESETS[key] ? key : DEFAULT_PRESET
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value)
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isClaudeSessionId(value) {
  return typeof value === 'string' && CLAUDE_SESSION_RE.test(value)
}

/**
 * 對話檔必須是磁碟機開頭的絕對路徑，而且檔名就是 `<sessionId>.jsonl`。
 * @param {unknown} value
 * @param {string} sessionId
 * @returns {boolean}
 */
function isClaudeTranscript(value, sessionId) {
  if (!isClaudeSessionId(sessionId) || typeof value !== 'string') return false
  if (!value || value.length > MAX_CLAUDE_TRANSCRIPT) return false
  if (/[\u0000-\u001f]/.test(value)) return false
  const slash = value.replace(/\\/g, '/')
  if (IS_WIN ? !/^[A-Za-z]:\//.test(slash) : !slash.startsWith('/')) return false
  if (slash.split('/').includes('..')) return false
  return slash.endsWith(`/${sessionId}.jsonl`)
}

/**
 * 開新 shell 時要打進去的第一行。Claude 且帶著合法對話 id 才接回，其餘照固定表。
 * @param {unknown} preset
 * @param {unknown} sessionId
 * @returns {string}
 */
function isAgentSessionId(preset, value) {
  if (!Object.hasOwn(PRESETS, preset) || preset === 'shell') return false
  return preset === 'claude' ? isClaudeSessionId(value) : typeof value === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(value)
}

function startupCommand(preset, sessionId, agentSessionId) {
  const key = normalizePreset(preset)
  const base = PRESETS[key].command
  if (isAgentSessionId(key, agentSessionId)) {
    const resume = {
      claude: `${AUTO.claude} --resume`,
      codex: `codex resume ${CODEX_UI} --dangerously-bypass-approvals-and-sandbox`,
      opencode: `${AUTO.opencode} --session`, agy: `${AUTO.agy} --conversation`, grok: `${AUTO.grok} --resume`
    }
    return `${resume[key]} ${agentSessionId}`
  }
  if (key === 'claude' && isClaudeSessionId(sessionId)) return `${AUTO.claude} --resume ${sessionId}`
  return base
}

/**
 * 工作目錄：必須真的是個目錄，否則退回家目錄。renderer 給什麼都不能直接信。
 * @param {unknown} value
 * @returns {string}
 */
function normalizeCwd(value) {
  if (typeof value === 'string' && value) {
    try {
      if (fs.statSync(value).isDirectory()) return path.resolve(value)
    } catch {
      // 不存在或沒權限 → 退回家目錄
    }
  }
  return os.homedir()
}

/** main 這邊確認工作目錄最多等多久 */
const CWD_TIMEOUT_MS = 1500

/**
 * `normalizeCwd` 的非同步版，給 main 用：專案常在網路磁碟上，NAS 睡著時同步 stat
 * 會把主程序卡到 SMB 逾時。逾時的絕對路徑先收下（跟 `sanitizeAll` 同一套道理），
 * 真的開 shell 時宿主那邊的 `normalizeCwd` 會再退回家目錄。
 * @param {unknown} value
 * @returns {Promise<string>}
 */
async function normalizeCwdAsync(value) {
  if (typeof value !== 'string' || !value) return os.homedir()
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('slow'), CWD_TIMEOUT_MS) })
  const probe = fs.promises.stat(value).then((st) => (st.isDirectory() ? 'dir' : 'no'), () => 'no')
  const result = await Promise.race([probe, late]).finally(() => clearTimeout(timer))
  if (result === 'dir' || (result === 'slow' && path.isAbsolute(value))) return path.resolve(value)
  return os.homedir()
}

/**
 * @param {unknown} value
 * @param {string} fallback
 * @returns {string}
 */
function normalizeTitle(value, fallback) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  return (text || fallback).slice(0, MAX_TITLE)
}

/**
 * @param {string} preset
 * @param {string} cwd
 * @returns {string}
 */
function defaultTitle(preset, cwd) {
  const dir = path.basename(cwd) || cwd
  return preset === 'shell' ? dir : `${PRESETS[preset].label} · ${dir}`
}

/**
 * @returns {string}
 */
function newId() {
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 讀檔後正規化：terminals.json 可能被手改或版本不符。
 * @param {unknown} raw
 * @returns {Array<{ id: string, title: string, shell: string, preset: string, cwd: string, createdAt: number }>}
 */
function sanitizeAll(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const shell = normalizeShell(item.shell)
    const preset = normalizePreset(item.preset)
    // 存檔裡的目錄照原樣留著：暫時不在（隨身碟沒插、NAS 離線）就改成家目錄的話，
    // 下一次整份寫回會把它永久洗掉。真的要開 shell 時才由 pty 退回家目錄。
    const cwd = typeof item.cwd === 'string' && path.isAbsolute(item.cwd) ? path.resolve(item.cwd) : normalizeCwd(item.cwd)
    const row = {
      id,
      title: normalizeTitle(item.title, defaultTitle(preset, cwd)),
      // 使用者自己改過名字：前景程式報的標題（OSC 0/2）就不准再蓋掉它
      renamed: item.renamed === true,
      shell,
      preset,
      cwd,
      // Linux：root 終端機（sudo／run0／pkexec，見 root-linux.js）
      admin: item.admin === true,
      projectId: normalizeProjectId(item.projectId),
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now()
    }
    // 重開後要接回的 Claude 對話。兩個都合法才留，少一個就不要讓宿主去 --resume。
    const claudeSessionId = isClaudeSessionId(item.claudeSessionId) ? item.claudeSessionId : ''
    if (claudeSessionId && isClaudeTranscript(item.claudeTranscript, claudeSessionId)) {
      row.claudeSessionId = claudeSessionId
      row.claudeTranscript = item.claudeTranscript
    }
    if (isAgentSessionId(preset, item.agentSessionId)) row.agentSessionId = item.agentSessionId
    if (preset !== 'shell' && Number.isFinite(item.agentStartedAt) && item.agentStartedAt > 0) {
      row.agentStartedAt = item.agentStartedAt
      row.agentKnownSessions = Array.isArray(item.agentKnownSessions)
        ? item.agentKnownSessions.filter(id => isAgentSessionId(preset, id)).slice(0, 100) : []
    }
    out.push(row)
    if (out.length >= MAX_SESSIONS) break
  }
  return out
}

// 懶載入：這支也會被複製進終端機宿主的執行環境（host-runtime.js 的 HOST_FILES），那裡沒有 ../serial-store.js，
// 宿主也只用得到 SHELLS／normalizeCwd 這類純函式，載入時就 require 會讓宿主一啟動就掛掉（macOS 走的就是這條）
let serial = null
const serialStore = () => (serial ||= require('../serial-store').createSerialStore('terminals'))
const getStore = () => serialStore().getStore()
const withStore = (fn) => serialStore().withStore(fn)

async function readAll() {
  const s = await getStore()
  return sanitizeAll(s.get('sessions', []))
}

/**
 * @param {Array<object>} items
 */
async function writeAll(items) {
  const s = await getStore()
  s.set('sessions', items)
  return items
}

/** @returns {Promise<Array<object>>} */
function list() {
  return withStore(readAll)
}

/**
 * @param {{ shell?: string, preset?: string, cwd?: string, title?: string }} req
 */
async function create(req) {
  // 在排隊寫入之前先量好，不讓慢磁碟擋住其他終端機的存檔
  const cwd = await normalizeCwdAsync(req?.cwd)
  return withStore(async () => {
    const items = await readAll()
    if (items.length >= MAX_SESSIONS) {
      const error = new Error('SESSION_LIMIT')
      error.code = 'SESSION_LIMIT'
      error.userMessage = `工作階段最多 ${MAX_SESSIONS} 個，請先關掉一些`
      throw error
    }
    const shell = normalizeShell(req?.shell)
    const rootLinux = IS_LINUX && req?.admin === true
    // Linux root 分頁只開純 shell：預設指令會被打進密碼提示裡
    const preset = rootLinux ? DEFAULT_PRESET : normalizePreset(req?.preset)
    const session = {
      id: newId(),
      title: normalizeTitle(req?.title, defaultTitle(preset, cwd)),
      renamed: false,
      shell,
      preset,
      cwd,
      // 提權：Windows 走另一顆 host 程序（見 admin.js）；Linux 走 sudo／run0／pkexec（見 root-linux.js）
      admin: req?.admin === true,
      projectId: normalizeProjectId(req?.projectId),
      createdAt: Date.now()
    }
    if (isAgentSessionId(preset, req?.agentSessionId)) session.agentSessionId = req.agentSessionId
    await writeAll([...items, session])
    return session
  })
}

/**
 * @param {string} id
 * @param {string} title
 */
function rename(id, title) {
  return withStore(async () => {
    const items = await readAll()
    const next = items.map((item) => (
      item.id === id
        ? { ...item, title: normalizeTitle(title, defaultTitle(item.preset, item.cwd)), renamed: true }
        : item
    ))
    await writeAll(next)
    return next.find((item) => item.id === id) || null
  })
}

/**
 * @param {string} id
 */
function remove(id) {
  return withStore(async () => {
    const items = await readAll()
    await writeAll(items.filter((item) => item.id !== id))
    return true
  })
}

/**
 * @param {string} id
 */
function get(id) {
  return withStore(async () => {
    const items = await readAll()
    return items.find((item) => item.id === id) || null
  })
}

/**
 * 採用 SessionStart 時把對話 id 與 jsonl 路徑寫進這一筆。不合法就清掉，不要留半套。
 * @param {string} id
 * @param {string} sessionId
 * @param {string} transcript
 * @returns {Promise<boolean>}
 */
function setClaudeSession(id, sessionId, transcript) {
  return withStore(async () => {
    const items = await readAll()
    let found = false
    const next = items.map((item) => {
      if (item.id !== id) return item
      found = true
      if (!isClaudeSessionId(sessionId) || !isClaudeTranscript(transcript, sessionId)) {
        const rest = { ...item }
        delete rest.claudeSessionId
        delete rest.claudeTranscript
        return rest
      }
      return { ...item, claudeSessionId: sessionId, claudeTranscript: transcript,
        ...(item.preset === 'claude' && item.agentSessionId ? { agentSessionId: sessionId } : {}) }
    })
    if (found) await writeAll(next)
    return found
  })
}

/** 僅 main 的記錄掃描器可寫；renderer 給的 ID 先在 service 驗所屬目錄。 */
function setAgentSession(id, agent, sessionId, expectedStartedAt) {
  return withStore(async () => {
    const items = await readAll()
    if (!isAgentSessionId(agent, sessionId)) return false
    if (expectedStartedAt !== undefined && !items.some(item => item.id === id && item.preset === agent
      && item.agentStartedAt === expectedStartedAt)) return false
    const next = items.map(item => item.id === id ? { ...item, preset: agent, agentSessionId: sessionId } : item)
    if (!items.some(item => item.id === id)) return false
    await writeAll(next)
    return true
  })
}

function setAgentTracking(id, startedAt, knownSessions) {
  return withStore(async () => {
    const items = await readAll()
    const next = items.map(item => item.id === id
      ? { ...item, agentStartedAt: startedAt, agentKnownSessions: knownSessions.slice(0, 100) } : item)
    if (!items.some(item => item.id === id)) return false
    await writeAll(next)
    return true
  })
}

function clearAgentSession(id) {
  return withStore(async () => {
    const items = await readAll()
    const next = items.map(item => {
      if (item.id !== id) return item
      const rest = { ...item }
      delete rest.agentSessionId
      return rest
    })
    await writeAll(next)
  })
}

module.exports = {
  MAX_SESSIONS,
  MAX_TITLE,
  SHELLS,
  WINDOWS_SHELLS,
  LINUX_SHELLS,
  MAC_SHELLS,
  DEFAULT_SHELL,
  SHELL_FALLBACKS,
  PRESETS,
  availableShells,
  shellDef,
  setListLinuxContainers,
  availablePresets,
  resolveExe,
  normalizeShell,
  normalizePreset,
  isSessionId,
  isClaudeSessionId,
  isClaudeTranscript,
  isAgentSessionId,
  startupCommand,
  normalizeProjectId,
  normalizeCwd,
  normalizeCwdAsync,
  normalizeTitle,
  sanitizeAll,
  list,
  get,
  create,
  rename,
  remove,
  setClaudeSession,
  setAgentSession,
  setAgentTracking,
  clearAgentSession
}
