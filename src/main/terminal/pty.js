'use strict'

/**
 * 終端機工作階段（Main Process）。
 *
 * 每個工作階段 = 一顆 ConPTY。metadata 在 `store.js`、忙碌判定在 `status.js`，
 * 這裡只負責生命週期、scrollback 與往 renderer 推資料。
 *
 * node-pty 是原生模組，第一次真的要開終端機才 require（比照 ASR／LLM 的做法，
 * 不拖慢啟動）。`@lydell/node-pty` 是 N-API prebuilt，Electron 43 直接可用、不需 rebuild。
 */

const path = require('node:path')
const store = require('./store')
// 不 require('../platform')：這支會被複製進終端機宿主的執行環境（host-runtime.js 的 HOST_FILES），那裡沒有它
const platform = { isWindows: process.platform === 'win32', isDarwin: process.platform === 'darwin', isLinux: process.platform === 'linux' }
const status = require('./status')

/** 每個階段留多少輸出，供切回分頁時重畫（整段字串，超過從頭砍） */
const SCROLLBACK_CHARS = 256 * 1024
/** 單次 write 上限：renderer 只是鍵盤與貼上，正常遠低於此 */
const MAX_WRITE_CHARS = 8192
const MAX_COLS = 1000
const MAX_ROWS = 500
/** 輸出合併視窗：一次按鍵可能觸發好幾個小 chunk，逐個過 IPC 太貴 */
const FLUSH_MS = 16
/** 靜默判定的巡檢頻率 */
const TICK_MS = 1000
/** 啟動指令等 shell 準備好再送 */
const PRESET_DELAY_MS = 400

/**
 * PowerShell 系列的 shell integration 注入。
 *
 * 刻意**完全不含雙引號**：這整串會變成 `-Command` 的單一 argv，Windows 命令列裡
 * 的內嵌雙引號跳脫規則很容易出錯，用字串相接就沒這個問題。
 *
 * `$ok = $?` 必須是第一句，否則會被後面的敘述蓋掉；history id 用來讓 renderer 端
 * 分辨「真的跑完一條」與「PSReadLine 重繪」（見 status.js）。
 */
const PS_INTEGRATION = [
  '$global:__viPrompt = $function:prompt',
  'function global:prompt {',
  '$ok = $?',
  '$h = (Get-History -Count 1).Id',
  'if ($null -eq $h) { $h = 0 }',
  '$c = 0',
  'if (-not $ok) { $c = 1 }',
  '$e = [char]27',
  '$b = [char]7',
  '($e + \']133;D;\' + $c + \';\' + $h + $b) + (& $global:__viPrompt)',
  '}'
].join('; ')

/** @type {import('@lydell/node-pty') | null} */
let ptyModule = null

/** @type {((channel: string, payload: object) => void) | null} */
let emit = null

/**
 * @typedef {{
 *   id: string,
 *   term: import('@lydell/node-pty').IPty,
 *   tracker: ReturnType<typeof status.createTracker>,
 *   buffer: string,
 *   seq: number,
 *   pendingOut: string,
 *   flushTimer: NodeJS.Timeout | null,
 *   cols: number,
 *   rows: number,
 *   integrated: boolean
 * }} LiveSession
 */

/** @type {Map<string, LiveSession>} */
const live = new Map()
/** 已結束的畫面也留著，直到使用者明確關掉該終端機。 */
const finished = new Map()

/** @type {NodeJS.Timeout | null} */
let tickTimer = null

/**
 * @param {(channel: string, payload: object) => void} fn
 */
function setEmitter(fn) {
  emit = typeof fn === 'function' ? fn : null
}

function loadPty() {
  if (!ptyModule) ptyModule = require('@lydell/node-pty')
  return ptyModule
}

/**
 * @param {unknown} value
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampDim(value, max, fallback) {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(n, max)
}

/**
 * @param {string} id
 */
function publishStatus(id) {
  const session = live.get(id) || finished.get(id)
  if (!emit) return
  emit('terminal:status', {
    id,
    state: session ? session.tracker.state : 'exited',
    exitCode: session ? session.tracker.exitCode : null,
    // 前景程式自己報的（OSC 0/2 與 OSC 7）：分頁標題要跟著跑什麼變，
    // 連結解析要跟著 `cd` 走。沒報過就是空字串，呼叫端自己退回原本的值。
    title: session ? session.tracker.title : '',
    cwd: session ? session.tracker.cwd : ''
  })
}

/**
 * @param {LiveSession} session
 */
function flush(session) {
  session.flushTimer = null
  if (!session.pendingOut) return
  const data = session.pendingOut
  session.pendingOut = ''
  session.seq += 1
  if (emit) emit('terminal:data', { id: session.id, seq: session.seq, data })
}

/**
 * @param {LiveSession} session
 * @param {string} chunk
 */
function absorb(session, chunk) {
  const t = session.tracker
  const before = `${t.state}|${t.title}|${t.cwd}`
  status.onOutput(t, chunk, Date.now())
  // **不要每個 chunk 都 `slice(-上限)`**：那是每個小封包都複製一份 256KB 字串。
  // AI CLI 串流一秒上百個封包，實測 2 萬個 chunk 要 1912ms；留到超過兩倍才砍一次
  // 是 3.4ms。回放時 `trimBuffer` 再砍回上限，對外的量沒有變多。
  session.buffer += chunk
  if (session.buffer.length > SCROLLBACK_CHARS * 2) session.buffer = trimBuffer(session.buffer)
  session.pendingOut += chunk
  if (!session.flushTimer) session.flushTimer = setTimeout(() => flush(session), FLUSH_MS)
  if (`${t.state}|${t.title}|${t.cwd}` !== before) publishStatus(session.id)
}

/**
 * 砍到 scrollback 上限。**從最近的換行砍**：從字串中間切下去有機會切在跳脫序列
 * 中間，回放的第一行就會冒出半截 `[38;5;12m`。
 * @param {string} text
 * @returns {string}
 */
function trimBuffer(text) {
  if (text.length <= SCROLLBACK_CHARS) return text
  const cut = text.length - SCROLLBACK_CHARS
  const nl = text.indexOf('\n', cut)
  // 找不到換行（或遠得離譜，例如一整段沒斷行的進度條）就照原本的位置砍
  return text.slice(nl >= 0 && nl - cut < 4096 ? nl + 1 : cut)
}

function ensureTick() {
  if (tickTimer || live.size === 0) return
  tickTimer = setInterval(() => {
    const now = Date.now()
    for (const session of live.values()) {
      if (status.tick(session.tracker, now)) publishStatus(session.id)
    }
    if (live.size === 0 && tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }, TICK_MS)
  // 巡檢不該讓 App 因此無法結束
  if (typeof tickTimer.unref === 'function') tickTimer.unref()
}

/**
 * shell key → 執行檔與參數。提權的 host 程序也用同一份（`admin-host.js`），
 * 兩邊各寫一份遲早會不一致。
 * @param {string} shellKey
 * @returns {{ exe: string, args: string[], integrated: boolean }}
 */
function shellCommand(shellKey) {
  const fallbackKey = store.DEFAULT_SHELL
  const extra = store.shellDef && store.shellDef(shellKey)
  const shell = (extra && extra.exe) ? extra : (store.SHELLS[shellKey] || store.SHELLS[fallbackKey])
  const integrated = shellKey === 'pwsh' || shellKey === 'powershell'
  const exe = store.resolveExe(shell.exe) || shell.exe
  if (integrated) {
    return { exe, args: ['-NoLogo', '-NoExit', '-Command', PS_INTEGRATION], integrated: true }
  }
  if (Array.isArray(shell.args) && shell.args.length) return { exe, args: shell.args, integrated: false }
  // macOS 登入互動 shell（從 Finder 開的 App 只帶最小 PATH，要靠 ~/.zprofile 載入 Homebrew 等）
  if (process.platform === 'darwin' && (shellKey === 'zsh' || shellKey === 'bash' || shellKey === 'fish')) {
    return { exe, args: ['-l'], integrated: false }
  }
  return { exe, args: [], integrated: false }
}

/**
 * 真的開一顆 pty。
 * @param {{ id: string, shell: string, preset: string, cwd: string, admin?: boolean }} meta
 * @param {number} cols
 * @param {number} rows
 * @returns {LiveSession}
 */
function spawnSession(meta, cols, rows, editor, editorDir) {
  const { exe, args, integrated } = shellCommand(meta.shell)

  // 管理員：Windows＝ConPTY 提權 host；macOS＝admin.js 用 sudo -s 開；Linux＝同一顆 node-pty，只是程式換成 sudo／run0／pkexec（見 root-linux.js）
  const useAdmin = (platform.isWindows || platform.isDarwin) && meta.admin
  const rootLinux = platform.isLinux && meta.admin ? require('./root-linux') : null
  const rootTool = rootLinux ? rootLinux.detect() : null
  const launch = rootLinux ? rootLinux.rootCommand(rootTool, exe, args, meta.cwd) : { exe, args }
  const term = useAdmin
    ? require('./admin').spawnAdmin(meta, cols, rows)
    : loadPty().spawn(launch.exe, launch.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: store.normalizeCwd(meta.cwd),
      env: shellEnvironment(editor, editorDir, meta.id, meta.preset, meta.agentHome)
    })

  /** @type {LiveSession} */
  const session = {
    id: meta.id,
    term,
    tracker: status.createTracker(Date.now()),
    buffer: '',
    seq: 0,
    pendingOut: '',
    flushTimer: null,
    cols,
    rows,
    integrated
  }
  live.set(meta.id, session)

  // root 分頁先在畫面上講清楚是誰在問密碼（寫進畫面，不是送給 shell）
  if (rootLinux) absorb(session, rootLinux.banner(rootTool))

  // 重開後沒有活著的 pty 才會進到這裡。合法的 Claude 對話 id 改打 `claude --resume <uuid>`。
  // root 分頁一律不自動送指令：第一個輸出是密碼提示，送下去就變成拿指令當密碼
  const command = rootLinux ? '' : store.startupCommand(meta.preset, meta.claudeSessionId, meta.agentSessionId)
  let presetSent = !command
  term.onData((chunk) => {
    absorb(session, chunk)
    if (!presetSent) {
      presetSent = true
      setTimeout(() => {
        if (live.get(meta.id) !== session) return
        writeSession(meta.id, `${command}\r`)
        // 開的是 AI CLI：安靜就是在等人，不必等人先送出第一句才算（同 host.rs）
        session.tracker.interactive = true
      }, PRESET_DELAY_MS)
    }
  })
  term.onExit(({ exitCode }) => {
    // root 分頁沒開成（不在 sudoers、密碼錯三次、取消授權）：補一行中文說明
    const hint = rootLinux ? rootLinux.failureHint(session.buffer.slice(-4096), exitCode) : ''
    if (hint) absorb(session, hint)
    if (session.flushTimer) {
      clearTimeout(session.flushTimer)
      flush(session)
    }
    status.onExit(session.tracker, exitCode)
    live.delete(meta.id)
    if (!session.forgotten) finished.set(meta.id, session)
    publishStatus(meta.id)
  })

  ensureTick()
  return session
}

/**
 * 側欄清單：store 的順序 + 目前的即時狀態。
 * @returns {Promise<Array<object>>}
 */
async function listSessions() {
  const items = await store.list()
  return items.map((item) => {
    const session = live.get(item.id) || finished.get(item.id)
    return {
      ...item,
      state: session ? session.tracker.state : 'stopped',
      exitCode: session ? session.tracker.exitCode : null
    }
  })
}

/**
 * @param {{ shell?: string, preset?: string, cwd?: string, title?: string }} req
 */
async function createSession(req) {
  const meta = await store.create(req || {})
  return { ...meta, state: 'stopped', exitCode: null }
}

/**
 * @param {string} id
 * @param {string} title
 */
function renameSession(id, title) {
  return store.rename(String(id || ''), title)
}

/**
 * @param {string} id
 */
async function deleteSession(id) {
  forgetSession(id)
  await store.remove(String(id || ''))
  return true
}

/**
 * 掛上分頁：沒開過就開一顆，已經在跑就把目前畫面整份給回去。
 *
 * `seq` 讓 renderer 丟掉「快照已經含進去、但監聽器也收到一次」的重複片段。
 * @param {string} id
 * @param {number} cols
 * @param {number} rows
 */
async function openSession(id, cols, rows, editor) {
  const key = String(id || '')
  const meta = await store.get(key)
  if (!meta) {
    const error = new Error('NO_SESSION')
    error.code = 'NO_SESSION'
    error.userMessage = '找不到這個工作階段'
    throw error
  }
  return openSessionWithMeta(meta, cols, rows, editor)
}

/**
 * 背景宿主使用 main 已讀取的 metadata，不另外開 electron-store。
 *
 * `editor` 是 App 那邊算好的「Ctrl+G 要跑什麼」（見 `editor-bridge.js`）；只有這一次
 * 真的要 spawn 新 shell 時用得到，接回既有階段時忽略。
 */
function openSessionWithMeta(meta, cols, rows, editor, editorDir) {
  const key = meta.id
  let session = live.get(key) || finished.get(key)
  // 沒帶尺寸＝只是要看紀錄，不要動到正在用的大小（Rust 宿主同樣行為）
  const c = clampDim(cols, MAX_COLS, session?.cols || 80)
  const r = clampDim(rows, MAX_ROWS, session?.rows || 24)
  if (!session) {
    session = spawnSession(meta, c, r, editor, editorDir)
    publishStatus(key)
  } else if (session.cols !== c || session.rows !== r) {
    resizeSession(key, c, r)
  }
  // 快照已含 pendingOut，先派送並增加 seq，接回的 renderer 才不會重複那一段。
  if (session.flushTimer) {
    clearTimeout(session.flushTimer)
    flush(session)
  }
  return {
    id: key,
    pid: session.term.pid || null,
    state: session.tracker.state,
    exitCode: session.tracker.exitCode,
    title: session.tracker.title,
    cwd: session.tracker.cwd,
    seq: session.seq,
    buffer: trimBuffer(session.buffer)
  }
}

/**
 * Claude Code 塞給自己子程序的工作階段標記。App 若是從某個 Claude 工作階段裡開起來的
 * （發行時跑的 CDP 探針、或在終端機裡手動開），宿主會一路繼承下來，終端機裡再開的
 * Claude 就把自己當成子工作階段：`Transcript saving is off — inherited
 * CLAUDE_CODE_CHILD_SESSION marker`，對話不存檔、之後也 --resume 不回來。
 * 只拿掉「工作階段」這幾個；`CLAUDE_CODE_GIT_BASH_PATH` 這類使用者自己設的要留著。
 * ponytail: 只有 Electron 退路版宿主靠這份黑名單；Rust 宿主（`shell.rs` 的 `user_environment`）
 * 直接拿登錄檔裡的使用者環境，`NO_COLOR`／`WT_SESSION` 這類開 App 時繼承的都不會帶到。
 */
const CLAUDE_SESSION_VARS = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_PID',
  'CLAUDE_EFFORT', 'AI_AGENT'
]

/**
 * 宿主的 Node 模式只給宿主自己用，不污染使用者啟動的程式。
 *
 * `editor` 有值時把 `EDITOR`／`VISUAL` 兩個都指到 App 的編輯器橋接（Claude Code 與
 * Codex 都是先看 `VISUAL` 再看 `EDITOR`，只蓋一個會被另一個壓過去）。**要不要接手是
 * main 決定的**（見 `service.js` 的 `bridgeTakesOver`）——使用者設了 vim 那類真的編輯器
 * 時，main 根本不會把命令送過來，這裡拿到的就是空字串。
 *
 * `editorDir` 接到 PATH 最前面：AGY 把 `$EDITOR` 用空白切開再 spawn，所以值必須是
 * 短檔名 `axondeck-edit.cmd`，真正的資料夾靠 PATH 找。
 *
 * @param {string} [editor]
 * @param {string} [editorDir]
 * @param {string} [terminalId] 工作階段 id，給 Claude hook 的 `AXONDECK_TERMINAL_ID`
 */
/** 只有 staged 宿主才知道 userData。原始碼與測試執行檔不猜路徑。 */
function stagedNavFile(terminalId) {
  if (!store.isSessionId(terminalId)) return ''
  const hostDir = path.dirname(__dirname)
  if (path.basename(hostDir) !== 'terminal-host' || !path.basename(__dirname).startsWith('runtime-')) return ''
  return path.join(hostDir, '..', 'terminal-nav', `${terminalId}.json`)
}

/**
 * Linux／macOS 的終端機在 App 自己的程序裡跑（沒有 staged 宿主），userData 拿得到：
 * 跳轉檔放 `<userData>/terminal-nav`（跟 service.navJump 寫的同一處），OpenCode 外掛從 app.asar
 * 複製一份到 `<userData>/terminal-opencode`（外部的 opencode 讀不到 asar 裡的檔案）。
 * 不在 Electron 主程序（測試、Windows 宿主）時回空，行為照舊。
 */
let inProcessDirs
function inProcessUserData() {
  if (inProcessDirs !== undefined) return inProcessDirs
  inProcessDirs = ''
  if (platform.isWindows || process.type !== 'browser') return inProcessDirs
  try { inProcessDirs = require('electron').app.getPath('userData') || '' } catch { inProcessDirs = '' }
  return inProcessDirs
}

function inProcessNavFile(terminalId) {
  const userData = inProcessUserData()
  if (!userData || !store.isSessionId(terminalId)) return ''
  return path.join(userData, 'terminal-nav', `${terminalId}.json`)
}

let inProcessTui
let inProcessPlugin
function inProcessPluginDir() {
  if (inProcessPlugin !== undefined) return inProcessPlugin
  inProcessPlugin = ''
  const userData = inProcessUserData()
  if (!userData) return inProcessPlugin
  try {
    const fsx = require('node:fs')
    const dir = path.join(userData, 'terminal-opencode')
    fsx.mkdirSync(dir, { recursive: true })
    const plugin = path.join(dir, 'navigation.mjs')
    fsx.writeFileSync(plugin, fsx.readFileSync(path.join(__dirname, 'opencode/navigation.mjs')))
    // OpenCode 2 的本機外掛是資料夾，入口寫在 package.json 的 `./tui`（同 host-runtime.js）
    fsx.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'axondeck-navigation', version: '0.0.0', type: 'module', exports: { './tui': './navigation.mjs' }
    }))
    const config = path.join(dir, 'tui.json')
    fsx.writeFileSync(config, JSON.stringify({ plugin: [require('node:url').pathToFileURL(plugin).href] }))
    inProcessTui = config
    inProcessPlugin = dir
  } catch { inProcessTui = ''; inProcessPlugin = '' }
  return inProcessPlugin
}

function inProcessTuiConfig() {
  if (inProcessTui !== undefined) return inProcessTui
  inProcessPluginDir()
  return inProcessTui || ''
}

/**
 * OpenCode 2 不讀 OPENCODE_TUI_CONFIG，外掛改由 OPENCODE_CLI_CONFIG_CONTENT 帶。它的 `plugins` 會整份取代
 * 使用者 cli.json 的那份（2.3.0 實測），所以把原本的清單接在前面；讀不懂就不帶，保住使用者自己的外掛。
 * 同 shell.rs 的 `opencode_cli_config`。
 */
function opencodeCliConfig(env, pluginDir) {
  const fs = require('node:fs')
  if (Object.keys(env).some(key => key.toUpperCase() === 'OPENCODE_CLI_CONFIG_CONTENT' && env[key])) return ''
  if (!fs.existsSync(path.join(pluginDir, 'package.json'))) return ''
  const configKey = Object.keys(env).find(key => key.toUpperCase() === 'XDG_CONFIG_HOME' && env[key])
  const configHome = configKey ? env[configKey] : path.join(require('node:os').homedir(), '.config')
  let plugins = []
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configHome, 'opencode', 'cli.json'), 'utf8').replace(/^﻿/, ''))
    if (Array.isArray(parsed?.plugins)) plugins = parsed.plugins
  } catch (error) {
    if (error?.code !== 'ENOENT') return ''
  }
  return JSON.stringify({ plugins: plugins.includes(pluginDir) ? plugins : [...plugins, pluginDir] })
}

function shellEnvironment(editor, editorDir, terminalId, agent, agentHome) {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  if (process.platform !== 'win32' && !env.LANG) env.LANG = 'en_US.UTF-8'
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ASAR
  for (const name of CLAUDE_SESSION_VARS) delete env[name]
  // Claude 把 GIT_EDITOR 設成 `true`（commit 不開編輯器）；留著的話終端機裡 `git commit` 會直接用空訊息放棄
  if (env.GIT_EDITOR === 'true') delete env.GIT_EDITOR
  if (editor) {
    env.EDITOR = editor
    env.VISUAL = editor
    const folder = safeEditorDir(editorDir)
    if (folder) prependPath(env, folder)
  }
  // 不合法就連繼承來的也拿掉，免得子程序沿用別的分頁的 id。
  if (store.isSessionId(terminalId)) env.AXONDECK_TERMINAL_ID = terminalId
  else delete env.AXONDECK_TERMINAL_ID
  const jump = stagedNavFile(terminalId) || inProcessNavFile(terminalId)
  if (jump) env.AXONDECK_NAV_JUMP = jump
  else delete env.AXONDECK_NAV_JUMP
  const codex = process.platform === 'win32' && agent === 'codex' ? codexNative(store.resolveExe('codex.cmd')) : null
  if (codex) {
    prependPath(env, codex.bin)
    env.CODEX_MANAGED_PACKAGE_ROOT = codex.root
    env.CODEX_MANAGED_BY_NPM = '1'
  }
  // agy 的背景更新器會跳出黑視窗，更新改由 App 藏著跑（agy/credential.js 的 `updateCli`）；使用者自己設了就不動。同 shell.rs
  if (platform.isWindows && !env.AGY_CLI_DISABLE_AUTO_UPDATE) env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  // agy 自己報狀態（OSC 7501）：ConPTY 的 DA 回答會搶在我們前面，它問了等不到，所以直接叫它報。同 shell.rs
  if (!env.AGY_CLI_OSC7501) env.AGY_CLI_OSC7501 = 'on'
  if (agent === 'claude') {
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN') delete env[key]
    env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = '1'
  }
  // 純 shell 裡再打 opencode 也要繼承外掛，否則側欄點列找不到全螢幕裡的訊息。
  const staged = path.join(__dirname, 'opencode/tui.json')
  const config = require('node:fs').existsSync(staged) ? staged : inProcessTuiConfig()
  if (config && !Object.keys(env).some(key => key.toUpperCase() === 'OPENCODE_TUI_CONFIG' && env[key])) {
    env.OPENCODE_TUI_CONFIG = config
  }
  const cliConfig = opencodeCliConfig(env, inProcessPluginDir() || path.join(__dirname, 'opencode'))
  if (cliConfig) env.OPENCODE_CLI_CONFIG_CONTENT = cliConfig
  const homeKey = agent === 'claude' ? 'CLAUDE_CONFIG_DIR' : agent === 'codex' ? 'CODEX_HOME' : ''
  const homeAbsOk = typeof agentHome === 'string' && (
    platform.isWindows ? /^[A-Za-z]:[\\/]/.test(agentHome) : agentHome.startsWith('/')
  )
  if (homeKey && homeAbsOk
    && agentHome.length <= 1024 && !/[\u0000-\u001f]/.test(agentHome) && !agentHome.replace(/\\/g, '/').split('/').includes('..')) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === homeKey) delete env[key]
    const defaultClaude = agent === 'claude' && path.resolve(agentHome).toLowerCase() === path.join(require('os').homedir(), '.claude').toLowerCase()
    if (!defaultClaude) env[homeKey] = agentHome
  }
  return env
}

/**
 * 把資料夾接到 PATH 最前面，**改的是環境裡本來那個鍵**。
 *
 * Windows 的環境變數不分大小寫，但 `{ ...process.env }` 展開出來的是系統寫的原字
 * （實測是 `Path`）。直接寫 `env.PATH = ...` 等於**另外開一個空的 `PATH`**：`env.PATH`
 * 讀出來是 `undefined`，原本那份 `Path` 一個字都沒動，子程序於是拿到兩個同名的變數。
 *
 * **實測生效的是後寫進去的那個 `PATH`**：子 shell 的 `PATH` 只剩 `<editor-bridge>;`，
 * 整條系統路徑連同尾端那個空項一起蓋掉。後果遠不只 Ctrl+G 沒反應——終端機裡 `node`、
 * `python`、`System32` 全部找不到，Claude Code 每開一個工作階段就噴
 * `SessionStart hook error: node: command not found`，連 `electron-builder` 都會因為
 * `spawn powershell.exe ENOENT` 而建置失敗。
 *
 * 所以這裡**先把同名不同大小寫的鍵收成一個**再寫回去。只改第一個、留著其他的，等於還是
 * 送兩份進子程序（`PATH=<接好的>` 與 `Path=<原本的>`），生效的是哪一個看運氣——Ctrl+G
 * 找不到橋接只是其中一種結果。這不是假想情況：從 Git Bash／MSYS 啟動 App 時，
 * `process.env` 同時有 `PATH` 與 `Path`。基底挑第一個**非空**的（空字串那份沒有資訊，
 * 不可以把有值的那份蓋掉）。
 *
 * @param {Record<string, string>} env
 * @param {string} folder
 */
/**
 * 同 shell.rs 的 `codex_native`：npm 版 codex 原生檔所在資料夾與套件根目錄。PATH 排最前，
 * `codex` 就直接跑原生檔——npm 的 node 外殼會被別處「殺光 node.exe」連帶收掉整個 Codex。
 * @param {string} shim PATH 上的 codex.cmd
 */
function codexNative(shim) {
  if (!shim) return null
  const root = path.join(path.dirname(shim), 'node_modules', '@openai', 'codex')
  const [pkg, triple] = process.arch === 'arm64'
    ? ['codex-win32-arm64', 'aarch64-pc-windows-msvc'] : ['codex-win32-x64', 'x86_64-pc-windows-msvc']
  const bin = path.join(root, 'node_modules', '@openai', pkg, 'vendor', triple, 'bin')
  return require('node:fs').existsSync(path.join(bin, 'codex.exe')) ? { bin, root } : null
}

function prependPath(env, folder) {
  const keys = Object.keys(env).filter((name) => name.toLowerCase() === 'path')
  const key = keys[0] || 'PATH'
  const current = keys.map((name) => env[name]).find(Boolean) || ''
  for (const name of keys.slice(1)) delete env[name]
  env[key] = current ? `${folder}${path.delimiter}${current}` : folder
}

/**
 * 只放行絕對路徑、名叫 `editor-bridge` 的資料夾，且不能含 PATH 分隔符。
 * @param {unknown} value
 */
function safeEditorDir(value) {
  const folder = typeof value === 'string' ? value : ''
  if (!folder || !path.isAbsolute(folder)) return ''
  if (folder.includes(path.delimiter) || folder.includes(';')) return ''
  return path.basename(folder) === 'editor-bridge' ? folder : ''
}

function sessionStates() {
  return [...live.values(), ...finished.values()].map((session) => ({
    id: session.id, state: session.tracker.state, exitCode: session.tracker.exitCode,
    title: session.tracker.title, cwd: session.tracker.cwd,
    pid: session.term.pid || null
  }))
}

function forgetSession(id) {
  const session = live.get(id) || finished.get(id)
  if (!session) return false
  session.forgotten = true
  killSession(id)
  live.delete(id)
  finished.delete(id)
  return true
}

/**
 * @param {string} id
 * @param {string} data
 */
function writeSession(id, data) {
  const session = live.get(String(id || ''))
  if (!session) return false
  if (typeof data !== 'string' || !data) return false
  const text = data.length > MAX_WRITE_CHARS ? data.slice(0, MAX_WRITE_CHARS) : data
  const before = session.tracker.state
  status.onInput(session.tracker, text, Date.now())
  session.term.write(text)
  if (session.tracker.state !== before) publishStatus(session.id)
  return true
}

/**
 * @param {string} id
 * @param {number} cols
 * @param {number} rows
 */
function resizeSession(id, cols, rows) {
  const session = live.get(String(id || ''))
  if (!session) return false
  const c = clampDim(cols, MAX_COLS, session.cols)
  const r = clampDim(rows, MAX_ROWS, session.rows)
  if (c === session.cols && r === session.rows) return true
  session.cols = c
  session.rows = r
  try {
    session.term.resize(c, r)
  } catch {
    // pty 剛好在這瞬間結束；onExit 會處理狀態
    return false
  }
  return true
}

/**
 * 結束 pty 但保留側欄那一列（可以再點開重跑）。
 * @param {string} id
 */
function killSession(id) {
  const session = live.get(String(id || ''))
  if (!session) return false
  try {
    session.term.kill()
  } catch {
    // 已經死了
  }
  return true
}

/** `before-quit` 要呼叫，否則殘留 conhost／OpenConsole 程序 */
function killAll() {
  for (const id of [...live.keys(), ...finished.keys()]) forgetSession(id)
  // 提權 host 是獨立程序，斷線它才會把管理員 shell 收乾淨再自己結束
  require('./admin').shutdown()
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}

function linuxRoot() {
  return require('./root-linux').detect()
}

function linuxRootCopy() {
  const { COPY } = require('./root-linux')
  const method = linuxRoot().method
  const tool = method === 'root' ? '' : method
  return {
    ...COPY,
    dialog: tool ? `${COPY.dialog}（${tool}）` : COPY.dialog,
    hint: tool
      ? `用 ${tool} 開：密碼在終端機裡輸入，由 ${tool} 直接讀，AxonDeck 不會看到也不會存。帳號沒有權限時終端機會顯示原因。`
      : 'AxonDeck 本身就是 root，直接開 shell。'
  }
}

/** 給 renderer 填「新終端機」表單用 */
function catalog() {
  return {
    shells: store.availableShells(),
    presets: store.availablePresets(),
    maxSessions: store.MAX_SESSIONS,
    // 表單的預設工作目錄。renderer 沒有 os 模組，也不該自己猜路徑。
    homeDir: store.normalizeCwd(''),
    // Linux：有 sudo／run0／pkexec 就能開 root 終端機（密碼在終端機裡輸入）
    supportsAdmin: platform.isWindows || platform.isDarwin || (platform.isLinux && linuxRoot().method !== ''),
    // 介面用字：Windows 不帶（renderer 用原本的字）；Linux 改叫 root 並在分頁上掛標記
    adminCopy: platform.isLinux ? { ...linuxRootCopy(), method: linuxRoot().method } : null,
    defaultShell: store.DEFAULT_SHELL
  }
}

module.exports = {
  PS_INTEGRATION,
  SCROLLBACK_CHARS,
  MAX_WRITE_CHARS,
  setEmitter,
  shellCommand,
  catalog,
  listSessions,
  createSession,
  renameSession,
  deleteSession,
  openSession,
  openSessionWithMeta,
  shellEnvironment,
  sessionStates,
  forgetSession,
  writeSession,
  resizeSession,
  killSession,
  killAll,
  // 測試用
  trimBuffer,
  _clampDim: clampDim,
  // 測試用：同時有 `PATH` 與 `Path` 的環境只能從外面餵進來——Node 在 Windows 上
  // 讀寫 `process.env` 不分大小寫，`child_process` 也會在 spawn 前自己去重，
  // 所以那種環境在同一支程序裡造不出來，只能直接測這支純函式。
  _prependPath: prependPath
}
