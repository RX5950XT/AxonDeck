'use strict'

const { spawn } = require('child_process')
const path = require('path')
const os = require('os')
const linux = require('./cli-install-linux')

const IS_WIN = process.platform === 'win32'

// 官方安裝方式；renderer 只能傳工具 key，不能傳指令或 URL。
const INSTALLERS = Object.freeze(IS_WIN
  ? {
    claude: "Invoke-RestMethod 'https://claude.ai/install.ps1' | Invoke-Expression",
    codex: 'npm.cmd install --global @openai/codex@latest --no-audit --no-fund',
    grok: "Invoke-RestMethod 'https://x.ai/cli/install.ps1' | Invoke-Expression",
    // OpenCode 2 起改名 @opencode/cli（舊的 opencode-ai 停在 1.x）。
    opencode: 'npm.cmd install --global @opencode/cli@latest --no-audit --no-fund',
    agy: "Invoke-RestMethod 'https://antigravity.google/cli/install.ps1' | Invoke-Expression"
  }
  : {
    claude: 'curl -fsSL https://claude.ai/install.sh | bash',
    codex: 'npm install --global @openai/codex@latest --no-audit --no-fund',
    grok: 'curl -fsSL https://x.ai/cli/install.sh | bash',
    opencode: 'npm install --global @opencode/cli@latest --no-audit --no-fund',
    agy: 'curl -fsSL https://antigravity.google/cli/install.sh | bash'
  })
const UPDATERS = Object.freeze({ claude: 'claude update', codex: 'codex update', grok: 'grok update', opencode: 'opencode upgrade', agy: 'agy update' })
// OpenCode 1.x 的 `opencode upgrade` 只在 1.x 內升級；跨到 2 要加 --major（官方會一併移除 1.x）。
const OPENCODE_MAJOR = 2
const majorOf = version => Number.parseInt(String(version).split('.')[0], 10) || 0
const updaterFor = (key, local) => key === 'opencode' && majorOf(local) < OPENCODE_MAJOR ? `${UPDATERS.opencode} --major` : UPDATERS[key]
// 1.x 的 --major 失敗時仍以結束碼 0 收尾，只能靠升級後的版本號判斷是否成功。
const reachedTarget = (key, installed) => key !== 'opencode' || majorOf(installed) >= OPENCODE_MAJOR
const NODE_INSTALL = IS_WIN
  ? 'winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity'
  : 'brew install node'
const REGISTRY_PATH = "[Environment]::GetEnvironmentVariable('Path', 'Machine'); [Environment]::GetEnvironmentVariable('Path', 'User')"
const TIMEOUT_MS = 10 * 60_000

function withPath(env, registryPath = '') {
  if (!IS_WIN) {
    const home = env.HOME || os.homedir()
    const darwin = require('../platform/darwin')
    const base = [registryPath, env.PATH || '', path.join(home, '.grok', 'bin'), path.join(home, '.agy', 'bin')].filter(Boolean).join(':')
    return { ...env, PATH: darwin.augmentedPath(base, home) }
  }
  const keys = Object.keys(env).filter(key => /^path$/i.test(key))
  const key = keys[0] || 'Path'
  const home = env.USERPROFILE || os.homedir()
  const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
  const roaming = env.APPDATA || path.win32.join(home, 'AppData', 'Roaming')
  const known = [path.win32.join(home, '.local', 'bin'), path.win32.join(home, '.grok', 'bin'),
    path.win32.join(local, 'agy', 'bin'), path.win32.join(local, 'Microsoft', 'WindowsApps'),
    path.win32.join(roaming, 'npm'), path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs')]
  const entries = [registryPath, env[key] || '', ...known].join(';').split(/[;\r\n]+/).filter(Boolean)
  const result = Object.fromEntries(Object.entries(env).filter(([name]) => !/^path$/i.test(name)))
  return { ...result, [key]: [...new Set(entries)].join(';') }
}

// 不回傳原始行：只把最後三行轉成固定原因，任意 token、網址與上游 body 都出不去。
function outputSummary(output) {
  const lines = String(output).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/[\r\n]+/).filter(Boolean).slice(-3)
  const reasons = lines.map(line => {
    if (/EACCES|EPERM|access.*denied|permission|權限/i.test(line)) return '權限不足或檔案正在使用'
    if (/ETIMEDOUT|ENOTFOUND|ECONN|network|DNS|download.*fail/i.test(line)) return '連線或下載失敗'
    if (/checksum|hash.*mismatch/i.test(line)) return '下載校驗失敗'
    if (/not recognized|not found|CommandNotFound|找不到|無法辨識/i.test(line)) return '找不到所需工具'
    if (/401|403|unauthorized|authentication/i.test(line)) return '下載來源拒絕存取'
    return ''
  }).filter(Boolean)
  return [...new Set(reasons)].join('；') || '工具未完成，請稍後重試'
}

function powershell(script, env) {
  const prelude = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $global:LASTEXITCODE=0; "
  const wrapped = `${prelude}try { ${script}; exit $LASTEXITCODE } catch { Write-Output $_; exit 1 }`
  return { exe: path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(wrapped, 'utf16le').toString('base64')] }
}

// Linux：detached 讓子程序自成一個 process group，逾時整組 SIGTERM（curl | bash 的子孫一起停），3 秒後 SIGKILL
function stopGroup(child, done) {
  const signal = sig => { try { process.kill(-child.pid, sig) } catch { try { child.kill(sig) } catch {} } }
  if (!child.pid) { try { child.kill() } catch {} done(); return }
  signal('SIGTERM')
  setTimeout(() => { signal('SIGKILL'); done() }, 3000)
}

function stopTree(child, env, spawnImpl, done) {
  if (!IS_WIN) {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } done() }, 1000).unref?.()
    return
  }
  if (!child.pid) { child.kill(); done(); return }
  let killer
  let stopped = false
  const finish = () => {
    if (stopped) return
    stopped = true
    clearTimeout(fallback)
    child.kill()
    done()
  }
  const fallback = setTimeout(finish, 3000)
  try {
    killer = spawnImpl(path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
  } catch { finish(); return }
  killer.on('error', finish)
  killer.on('close', finish)
}

function runProcess(script, env, timeoutMs, spawnImpl = spawn, platform = 'win32', maxOutput = 16384) {
  const posix = platform !== 'win32'
  return new Promise(resolve => {
    const command = posix ? linux.bashCommand(script) : powershell(script, env)
    let child
    let output = ''
    let settled = false
    let timer
    let timedOut = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const missing = posix && result.code === 'EXIT_FAILED' ? linux.missingTool(output) : ''
      resolve(missing ? { ...result, code: 'MISSING_TOOL', missing, output } : { ...result, output })
    }
    try {
      child = spawnImpl(command.exe, command.args, { env, cwd: os.homedir(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(posix ? { detached: true } : {}) })
    } catch { finish({ code: 'SPAWN_FAILED' }); return }
    const collect = chunk => { output = (output + chunk.toString('utf8')).slice(-maxOutput) }
    // 中文字可能剛好切在兩塊資料中間，交給串流自己接起來
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.on('error', () => finish({ code: 'SPAWN_FAILED' }))
    child.on('close', exitCode => { if (!timedOut) finish({ code: exitCode === 0 ? 'OK' : 'EXIT_FAILED', exitCode }) })
    timer = setTimeout(() => {
      timedOut = true
      // 只清本次 spawn 的 PID tree，避免留下 npm／安裝器繼續修改環境。
      const stopped = () => finish({ code: 'TIMEOUT' })
      if (posix) stopGroup(child, stopped)
      else stopTree(child, env, spawnImpl, stopped)
    }, Math.max(1, timeoutMs))
  })
}

// 測試注入 spawnImpl 而沒指定平台時維持 Windows 路徑（既有 mock 都是解 PowerShell -EncodedCommand）
function createRunner({ spawnImpl = spawn, env = process.env, timeoutMs = TIMEOUT_MS, platform } = {}) {
  const target = platform || (spawnImpl === spawn ? process.platform : 'win32')
  const posix = target !== 'win32'
  const installers = posix ? linux.INSTALLERS_LINUX : INSTALLERS
  // macOS 跟 Linux 共用 bash 安裝流程，但 PATH 要補 Homebrew 等位置（從 Finder 開的 App 只帶最小 PATH）
  const posixPath = (e) => (target === 'darwin' ? withPath(e) : linux.withPathLinux(e))
  const tasks = new Map()
  let currentEnv = posix ? posixPath(env) : withPath(env)
  let nodeSetup = null
  const status = key => ({ ...(tasks.get(key) || { phase: 'idle' }) })
  const execute = (script, deadline) => Date.now() >= deadline
    ? Promise.resolve({ code: 'TIMEOUT', output: '' })
    : runProcess(script, currentEnv, deadline - Date.now(), spawnImpl, posix ? 'linux' : 'win32')
  async function refreshEnvironment(deadline = Date.now() + 10000) {
    // Linux 沒有登錄檔 PATH：重新補一次已知位置（nvm 剛裝好新版之類）
    if (posix) { currentEnv = posixPath(env); return }
    const result = await execute(REGISTRY_PATH, deadline)
    if (result.code !== 'OK') throw result
    currentEnv = withPath(env, result.output)
  }
  async function readVersion(key, deadline = Date.now() + 10000) {
    if (!Object.hasOwn(INSTALLERS, key)) return ''
    const result = await execute(posix ? linux.versionCommand(key) : `${key} --version`, deadline)
    if (result.code === 'TIMEOUT') throw result
    return result.code === 'OK' ? (result.output.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] || '') : ''
  }
  async function ensureNode(deadline) {
    if (nodeSetup) return nodeSetup
    nodeSetup = (async () => {
      // Linux 不代裝 Node（要 sudo 或改使用者 shell 設定）：缺就回固定訊息
      if (posix) {
        const check = await execute(linux.NODE_CHECK, deadline)
        if (check.code !== 'OK') throw check
        return
      }
      const node = await execute('node --version', deadline)
      const npm = await execute('npm --version', deadline)
      if (node.code === 'OK' && npm.code === 'OK') return
      const result = await execute(NODE_INSTALL, deadline)
      if (result.code !== 'OK') throw result
      await refreshEnvironment(deadline)
      const verifyCmd = IS_WIN
        ? 'node --version; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm --version'
        : 'node --version && npm --version'
      const verified = await execute(verifyCmd, deadline)
      if (verified.code !== 'OK') throw verified
    })()
    try { await nodeSetup } finally { nodeSetup = null }
  }
  async function perform(key, deadline) {
    try {
      await refreshEnvironment(deadline)
      if (key === 'codex' || key === 'opencode') {
        tasks.set(key, { ...status(key), message: '準備環境中…' })
        await ensureNode(deadline)
      }
      // 先補環境再查版本，避免把「npm shim 存在但缺 Node」誤當尚未安裝。
      const local = await readVersion(key, Math.min(deadline, Date.now() + 10000))
      const action = local ? 'update' : 'install'
      tasks.set(key, { phase: 'running', action, message: action === 'install' ? '安裝中…' : '更新中…' })
      if (Date.now() >= deadline) throw { code: 'TIMEOUT' }
      const result = await execute(action === 'install' ? installers[key] : updaterFor(key, local), deadline)
      if (result.code !== 'OK') throw result
      await refreshEnvironment(deadline)
      const installed = await readVersion(key, Math.min(deadline, Date.now() + 10000))
      if (!installed || !reachedTarget(key, installed)) throw { code: Date.now() >= deadline ? 'TIMEOUT' : 'VERIFY_FAILED', output: result.output }
      tasks.set(key, { phase: 'succeeded', action, local: installed, message: action === 'install' ? '安裝完成' : '更新完成' })
    } catch (error) {
      const code = ['TIMEOUT', 'SPAWN_FAILED', 'EXIT_FAILED', 'VERIFY_FAILED', 'MISSING_TOOL'].includes(error?.code) ? error.code : 'TASK_FAILED'
      const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : undefined
      if (code === 'MISSING_TOOL') {
        tasks.set(key, { ...status(key), phase: 'failed', code, exitCode, missing: error.missing, message: linux.missingMessage(error.missing), summary: `缺少 ${error.missing}` })
        return status(key)
      }
      const message = code === 'TIMEOUT' ? '超過 10 分鐘，已停止' : exitCode === undefined ? '執行失敗' : `執行失敗（結束碼 ${exitCode}）`
      tasks.set(key, { ...status(key), phase: 'failed', code, exitCode, message, summary: outputSummary(error?.output || '') })
    }
    return status(key)
  }
  function run(key) {
    if (typeof key !== 'string' || !Object.hasOwn(INSTALLERS, key)) return Promise.resolve({ phase: 'failed', code: 'INVALID_TOOL', message: '不支援這個工具' })
    if (tasks.get(key)?.phase === 'running') return Promise.resolve({ ...status(key), code: 'BUSY' })
    tasks.set(key, { phase: 'running', message: '準備中…' })
    return perform(key, Date.now() + timeoutMs)
  }
  /** 跑一條 main 自己組好的 CLI 指令（外掛清單的 JSON 可能很長，輸出留 4 MB） @param {string} script @param {number} ms */
  const command = (script, ms) => runProcess(script, currentEnv, ms, spawnImpl, posix ? 'linux' : 'win32', 4 * 1024 * 1024)
  return { run, status, readVersion, refreshEnvironment, command }
}

const runner = createRunner()
module.exports = { INSTALLERS, UPDATERS, withPath, outputSummary, createRunner, runner }
