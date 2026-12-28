'use strict'

/**
 * macOS (Darwin) 平台核心工具：
 * - POSIX 路徑與安全 PATH 補齊（從 Finder／Dock 啟動的 Electron 只帶最小系統 PATH）
 * - `/Volumes` 磁碟列舉與 `df -Pk` 空間解析
 * - Keychain (`/usr/bin/security`) 泛型密碼讀寫（不寫進 log）
 * - AppleScript／JXA (`/usr/bin/osascript`) 與系統設定隱私權限深層連結
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, execFileSync } = require('node:child_process')

const DEFAULT_PATH_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/Library/Apple/usr/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin'
]

function fallbackRoot() {
  return '/'
}

function looksAbsolute(raw) {
  return typeof raw === 'string' && raw.startsWith('/')
}

function trashDir() {
  return path.join(os.homedir() || '/tmp', '.Trash')
}

/**
 * 補齊 macOS GUI App 常漏掉的工具路徑（Homebrew ARM64/Intel、nvm、volta、cargo、uv 等）。
 * @param {string} [basePath]
 * @param {string} [homeDir]
 * @returns {string}
 */
function augmentedPath(basePath = process.env.PATH || '', homeDir = os.homedir() || '') {
  const seen = new Set()
  const out = []
  const add = (dir) => {
    if (!dir || typeof dir !== 'string') return
    const clean = dir.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  for (const part of String(basePath || '').split(':')) add(part)
  if (homeDir) {
    add(path.join(homeDir, '.local', 'bin'))
    add(path.join(homeDir, '.cargo', 'bin'))
    add(path.join(homeDir, '.bun', 'bin'))
    add(path.join(homeDir, '.volta', 'bin'))
    add(path.join(homeDir, '.npm-global', 'bin'))
    add(path.join(homeDir, '.asdf', 'shims'))
    add(path.join(homeDir, '.mise', 'shims'))
    add(path.join(homeDir, '.local', 'share', 'mise', 'shims'))
    add(path.join(homeDir, 'Library', 'pnpm'))
    add(path.join(homeDir, '.deno', 'bin'))
    add(path.join(homeDir, '.opencode', 'bin'))
    add(path.join(homeDir, '.grok', 'bin'))
    add(path.join(homeDir, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'))
    add(path.join(homeDir, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'))
    // 常見 nvm 目前版本路徑（存在才加入，不拖慢啟動）
    try {
      const nvmVersions = path.join(homeDir, '.nvm', 'versions', 'node')
      if (fs.existsSync(nvmVersions)) {
        const latest = fs.readdirSync(nvmVersions).filter((name) => /^v\d/.test(name))
          .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop()
        if (latest) add(path.join(nvmVersions, latest, 'bin'))
      }
    } catch { /* 略過 */ }
  }
  for (const dir of DEFAULT_PATH_DIRS) add(dir)
  return out.join(':')
}

/**
 * 還能拿來用的記憶體（位元組）。`os.freemem()` 在 Mac 只算完全空著的那一點點，
 * 檔案快取與可清除的部分系統隨時會讓出來，要一起算（同「活動監視器」的算法）。
 * @param {{ free?: number, fileBacked?: number, purgeable?: number } | null} [info] KB
 */
function freeMemoryBytes(info = typeof process.getSystemMemoryInfo === 'function' ? process.getSystemMemoryInfo() : null) {
  if (!info) return os.freemem()
  const kb = [info.free, info.fileBacked, info.purgeable].reduce((sum, value) => sum + (Number(value) || 0), 0)
  return Math.min(os.totalmem(), Math.max(os.freemem(), kb * 1024))
}

/**
 * 尋找可執行檔完整路徑（掃描補齊後的 PATH，不仰賴 login shell）。
 * @param {string} cmd
 * @param {string[]} [extraDirs]
 * @returns {string}
 */
function resolveCommand(cmd, extraDirs = []) {
  if (!cmd || typeof cmd !== 'string') return ''
  if (cmd.includes('/')) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK)
      return cmd
    } catch {
      return ''
    }
  }
  const dirs = [...extraDirs, ...augmentedPath().split(':')]
  for (const dir of dirs) {
    if (!dir) continue
    const full = path.join(dir, cmd)
    try {
      fs.accessSync(full, fs.constants.X_OK)
      return full
    } catch { /* 繼續找 */ }
  }
  return ''
}

/**
 * 解析 `df -Pk` 輸出為掛載點清單（純函式，方便單元測試）。
 * @param {string} stdout
 * @returns {Array<{ source: string, totalBytes: number, usedBytes: number, freeBytes: number, mountPoint: string }>}
 */
function parseDfPk(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).slice(1)
  const out = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    // Filesystem 1024-blocks Used Available Capacity Mounted on
    // 掛載點可能含空白（例：/Volumes/Macintosh HD），所以用正規式抓前 5 欄
    const match = trimmed.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/)
    if (!match) continue
    const [, source, blocksK, usedK, availK, mountPoint] = match
    out.push({
      source,
      totalBytes: Number(blocksK) * 1024,
      usedBytes: Number(usedK) * 1024,
      freeBytes: Number(availK) * 1024,
      mountPoint: mountPoint.trim()
    })
  }
  return out
}

/** 側欄與本機首頁用的磁碟短 ID */
function mountLetter(mountPath) {
  if (mountPath === '/') return 'root'
  const base = path.basename(mountPath) || 'disk'
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'disk'
  return safe.slice(0, 24)
}

/**
 * 列出 macOS 主要掛載磁碟（`/` 與 `/Volumes/*`，過濾指向 `/` 的符號連結與虛擬系統卷）。
 * @returns {Array<{ path: string, label: string, fs: string, source: string, totalBytes: number, freeBytes: number, removable: boolean }>}
 */
function listVolumes() {
  let dfRows = []
  try {
    const raw = execFileSync('/bin/df', ['-Pk'], { encoding: 'utf8', timeout: 3000 })
    dfRows = parseDfPk(raw)
  } catch {
    dfRows = []
  }
  const byMount = new Map(dfRows.map((row) => [row.mountPoint, row]))
  const results = []
  const rootRow = byMount.get('/')
  let rootLabel = 'Macintosh HD'
  // 試著從 /Volumes 找出指向 `/` 的符號連結名稱作為系統碟標籤
  try {
    for (const entry of fs.readdirSync('/Volumes', { withFileTypes: true })) {
      const full = path.join('/Volumes', entry.name)
      try {
        if (entry.isSymbolicLink() && fs.realpathSync(full) === '/') {
          rootLabel = entry.name
          break
        }
      } catch { /* 略過無效連結 */ }
    }
  } catch { /* 無 /Volumes */ }

  results.push({
    path: '/',
    label: rootLabel,
    fs: 'apfs',
    source: rootRow?.source || '',
    totalBytes: rootRow?.totalBytes || 0,
    freeBytes: rootRow?.freeBytes || 0,
    removable: false
  })

  try {
    for (const entry of fs.readdirSync('/Volumes', { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = path.join('/Volumes', entry.name)
      try {
        if (entry.isSymbolicLink() && fs.realpathSync(full) === '/') continue
        if (!fs.statSync(full).isDirectory()) continue
      } catch {
        continue
      }
      const row = byMount.get(full)
      results.push({
        path: full,
        label: entry.name,
        fs: '',
        source: row?.source || '',
        totalBytes: row?.totalBytes || 0,
        freeBytes: row?.freeBytes || 0,
        removable: true
      })
    }
  } catch { /* 無外接卷 */ }

  return results
}

/**
 * 執行 AppleScript（陣列參數避免 shell 注入）。
 * @param {string} script
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
function runAppleScript(script, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', String(script || '')], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout || '').trim())
    })
  })
}

/**
 * 執行 JXA (JavaScript for Automation)。
 * @param {string} script
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
function runJxa(script, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', String(script || '')], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout || '').trim())
    })
  })
}

/**
 * 讀取 macOS Keychain 泛型密碼（不輸出密文至錯誤訊息）。
 * @param {string} service
 * @param {string} [account]
 * @returns {string}
 */
function keychainRead(service, account = '') {
  if (!service) return ''
  const args = ['find-generic-password', '-s', service]
  if (account) args.push('-a', account)
  args.push('-w')
  try {
    return execFileSync('/usr/bin/security', args, {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

/**
 * 寫入（或覆寫）macOS Keychain 泛型密碼。
 * @param {string} service
 * @param {string} account
 * @param {string} password
 * @returns {boolean}
 */
function keychainWrite(service, account, password) {
  if (!service || !account || typeof password !== 'string') return false
  try {
    execFileSync('/usr/bin/security', [
      'add-generic-password', '-U', '-s', service, '-a', account, '-w', password
    ], {
      timeout: 3000,
      stdio: 'ignore'
    })
    return true
  } catch {
    return false
  }
}

/**
 * 刪除 macOS Keychain 泛型密碼。
 * @param {string} service
 * @param {string} [account]
 * @returns {boolean}
 */
function keychainDelete(service, account = '') {
  if (!service) return false
  const args = ['delete-generic-password', '-s', service]
  if (account) args.push('-a', account)
  try {
    execFileSync('/usr/bin/security', args, { timeout: 3000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** macOS 系統設定隱私權限深層連結 */
const PRIVACY_PANES = Object.freeze({
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  camera: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  fullDisk: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
  automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation'
})

module.exports = {
  id: 'darwin',
  DEFAULT_PATH_DIRS,
  PRIVACY_PANES,
  fallbackRoot,
  looksAbsolute,
  trashDir,
  augmentedPath,
  freeMemoryBytes,
  resolveCommand,
  parseDfPk,
  mountLetter,
  listVolumes,
  runAppleScript,
  runJxa,
  keychainRead,
  keychainWrite,
  keychainDelete
}
