'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const PROTOCOL = 1
// 管道名是舊宿主的連線地址；保留它才能接回更新前仍在跑的 shell。
const HOST_PIPE_PREFIX = 'voiceink-terminal-v'
// 舊 runtime 裡的 exe 也要檢查鎖定並清理，不能因改名永久累積。
const LEGACY_HOST_EXE = 'VoiceInkTerminalHost.exe'
const HOST_FILES = ['host.js', 'host-runtime.js', 'pty.js', 'store.js', 'status.js', 'admin.js', 'admin-host.js',
  ...(process.platform === 'linux' ? ['linux-containers.js', 'root-linux.js'] : [])]
const RUNTIME_FILES = ['icudtl.dat', 'snapshot_blob.bin', 'v8_context_snapshot.bin']
const NAV_FILE = 'opencode/navigation.mjs'

function hostError(code = 'TERMINAL_HOST_ERROR') {
  const error = new Error(code)
  error.code = code
  error.userMessage = '終端機背景程序無法連線，原本的工作階段不會被重新執行。'
  return error
}

const unpacked = (dir) => dir.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked')

/** 系統工具一律指名 System32：PATH 上可能擺著 MSYS／Cygwin 的同名執行檔。 */
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')

/** 背景管道的通行證只給目前 Windows 使用者、SYSTEM 與管理員。 */
function protectDirectory(dir) {
  if (process.platform !== 'win32') { fs.chmodSync(dir, 0o700); return }
  const result = execFileSync(path.join(SYSTEM32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
  const sid = result.match(/S-1-5-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw hostError('HOST_PERMISSIONS')
  execFileSync(path.join(SYSTEM32, 'icacls.exe'), [dir, '/inheritance:r', '/grant:r',
    `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'
  ], { windowsHide: true, stdio: 'ignore' })
}

function checkedRoot(userData, create) {
  const base = fs.realpathSync.native(userData)
  const root = path.join(base, 'terminal-host')
  if (!fs.existsSync(root)) {
    if (!create) return null
    fs.mkdirSync(root, { mode: 0o700 })
    protectDirectory(root)
  }
  if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync.native(root) !== root) throw hostError('HOST_PATH')
  return root
}

function connection(userData, create = false) {
  const root = checkedRoot(userData, create)
  if (!root) return null
  const file = path.join(root, 'connection.json')
  if (!fs.existsSync(file)) {
    if (!create) return null
    protectDirectory(root)
    fs.writeFileSync(file, JSON.stringify({ protocol: PROTOCOL, token: crypto.randomBytes(32).toString('hex') }), { flag: 'wx', mode: 0o600 })
  }
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw hostError('HOST_CONFIG')
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (config.protocol !== PROTOCOL || !/^[a-f0-9]{64}$/.test(config.token)) throw hostError('HOST_CONFIG')
  const name = crypto.createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)
  return { root, token: config.token, protocol: PROTOCOL, pipe: pipePath(root, name) }
}

/**
 * macOS 的 Unix socket 路徑上限只有 104 bytes，放系統暫存目錄（$TMPDIR 本身是 per-user 0700）。
 * Linux 的 /tmp 大家共用，別的帳號可以搶先佔住這個名字騙走通行證：放自己的 0700 資料夾，
 * 真的太長（上限 108 bytes）才退回暫存目錄。
 */
function pipePath(root, name) {
  if (process.platform === 'win32') return `\\\\.\\pipe\\${HOST_PIPE_PREFIX}${PROTOCOL}-${name}`
  const file = `ad-term-${PROTOCOL}-${name.slice(0, 12)}.sock`
  const own = path.join(root, file)
  if (process.platform === 'linux' && Buffer.byteLength(own) < 108) return own
  return path.join(require('node:os').tmpdir(), file)
}

/**
 * 這一版 App 想要的執行環境資料夾名（＝宿主檔案的內容雜湊）。**只算不複製**：
 * 每次連上宿主都要拿它跟對方回報的名字比，看跑著的是不是舊版程式碼
 * （宿主是獨立程序，App 更新不會把它換掉——見 `service.js` 的 `hostState`）。
 *
 * @param {string} [execPath]
 * @returns {{ name: string, version: string, ptyRoot: string, native: string }} `native`＝Rust 宿主的路徑（空字串＝Electron 版）
 */
function runtimeName(execPath = process.execPath) {
  const native = nativeHostExe()
  if (native) {
    // Rust 宿主：整份就是一支 exe，內容雜湊就是版本
    const hash = crypto.createHash('sha256').update(`axondeck-term-${PROTOCOL}`).update(fs.readFileSync(native))
    hash.update(fs.readFileSync(path.join(__dirname, NAV_FILE)))
    return { name: `runtime-${hash.digest('hex').slice(0, 24)}`, version: 'native', ptyRoot: '', native }
  }
  const version = process.versions.electron || fs.readFileSync(path.join(path.dirname(execPath), 'version'), 'utf8').trim()
  const hash = crypto.createHash('sha256').update(version)
  for (const name of HOST_FILES) hash.update(fs.readFileSync(path.join(__dirname, name)))
  hash.update(fs.readFileSync(path.join(__dirname, NAV_FILE)))
  // 打包後 fs.cpSync 讀不了 asar 裡的檔案（會靜靜地留下半套 node_modules），
  // 所以 node-pty 的 JS 與原生檔都改指 app.asar.unpacked。
  const ptyRoot = unpacked(path.dirname(require.resolve('@lydell/node-pty')))
  hash.update(fs.readFileSync(path.join(ptyRoot, 'package.json')))
  return { name: `runtime-${hash.digest('hex').slice(0, 24)}`, version, ptyRoot, native: '' }
}

/**
 * `axondeck-term.exe`（native/axondeck-probe/src/bin/axondeck-term，Rust）：取代「把整支 Electron
 * 複製進 userData 當 Node 跑」（工作集 277MB → 個位數 MB）。找不到（沒跑 build:probe）才退回。
 * 在函式裡才 require：這支也會被複製進 Electron 版宿主的執行環境，那裡沒有 native-probe.js。
 */
function nativeHostExe() {
  if (process.env.AXONDECK_TERM_HOST === 'electron') return ''
  // axondeck-term 是 ConPTY 專用；Mac／Linux 用 Electron 的 Node 模式跑 host.js
  if (process.platform !== 'win32') return ''
  return require('../native-probe').resolveProbeExe({ name: 'axondeck-term.exe' })
}

/**
 * AppImage 的執行檔在一個掛載點裡，App 一關就卸載，宿主會跟著死：把 Electron 本體也複製出來。
 * deb／rpm 與開發版的執行檔一直都在，直接用。
 */
function copiesElectron(execPath) {
  const mount = process.platform === 'linux' && process.env.APPIMAGE ? process.env.APPDIR : ''
  return Boolean(mount) && execPath.startsWith(mount + path.sep)
}

/** 原生檔案不能鎖住安裝目錄；執行環境按內容分版，運行中的版本永不覆寫。 */
function stageRuntime(root, execPath = process.execPath) {
  // macOS／POSIX：OS 不鎖定執行中的 Mach-O／ELF 檔案，且複製 .app 內的 Mach-O 執行檔到外部會破壞
  // Apple Silicon 程式碼簽章（AMFI SIGKILL）。直接用原本的 Electron 二進位檔（ELECTRON_RUN_AS_NODE=1）
  // 跑 staged JS 腳本與 unpacked node-pty 即可，省 250MB 複製也不破簽章。
  if (process.platform !== 'win32') {
    const { name, version, ptyRoot } = runtimeName(execPath)
    const copied = copiesElectron(execPath)
    const dir = path.join(root, name)
    const exe = copied ? path.join(dir, 'AxonDeckTerminalHost') : execPath
    if (!fs.existsSync(path.join(dir, 'ready')) || !fs.existsSync(exe)) {
      if (fs.existsSync(dir)) require('../safe-rm').removeTreeSync(dir)
      const staging = fs.mkdtempSync(path.join(root, 'runtime-building-'))
      try {
        fs.mkdirSync(path.join(staging, 'opencode'))
        fs.writeFileSync(path.join(staging, NAV_FILE), fs.readFileSync(path.join(__dirname, NAV_FILE)))
        fs.writeFileSync(path.join(staging, 'opencode/tui.json'), JSON.stringify({
          plugin: [require('node:url').pathToFileURL(path.join(dir, NAV_FILE)).href]
        }))
        fs.writeFileSync(path.join(staging, 'opencode/package.json'), JSON.stringify({
          name: 'axondeck-navigation', version: '0.0.0', type: 'module', exports: { './tui': `./${path.basename(NAV_FILE)}` }
        }))
        for (const file of HOST_FILES) fs.writeFileSync(path.join(staging, file), fs.readFileSync(path.join(__dirname, file)))
        const modules = path.join(staging, 'node_modules/@lydell')
        fs.mkdirSync(modules, { recursive: true })
        fs.cpSync(ptyRoot, path.join(modules, 'node-pty'), { recursive: true })
        const platPkg = `@lydell/node-pty-${process.platform}-${process.arch}`
        try {
          const nativeRoot = unpacked(path.resolve(path.dirname(require.resolve(platPkg)), '..'))
          fs.cpSync(nativeRoot, path.join(modules, path.basename(platPkg)), { recursive: true })
        } catch { /* fallback: prebuilt inside node-pty */ }
        if (copied) {
          fs.copyFileSync(execPath, path.join(staging, 'AxonDeckTerminalHost'))
          for (const file of [...RUNTIME_FILES, 'libffmpeg.so']) {
            fs.copyFileSync(path.join(path.dirname(execPath), file), path.join(staging, file))
          }
        }
        fs.writeFileSync(path.join(staging, 'ready'), version)
        fs.renameSync(staging, dir)
      } catch (error) {
        require('../safe-rm').removeTreeSync(staging)
        throw error
      }
    }
    if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync.native(dir) !== dir) throw hostError('HOST_PATH')
    // 複製出來的那份一版 200 多 MB：沒人在跑的舊版要收（跑著的執行檔寫不開，會跳過）
    if (copied) pruneRuntimes(root, name)
    return { exe, entry: path.join(dir, 'host.js'), dir, native: false }
  }
  const { name, version, ptyRoot, native } = runtimeName(execPath)
  const dir = path.join(root, name)
  if (!fs.existsSync(path.join(dir, 'ready'))) {
    // 正式資料夾都是從暫存整包改名過來、一出生就有 ready；沒有 ready 的是被清到一半的殘骸
    // （例：別版 App 收舊 runtime 時檔案刪了、資料夾刪不掉）。不先拿掉，下面的 rename 會撞到它
    // 而永遠失敗，終端機就再也開不起來。
    if (fs.existsSync(dir)) require('../safe-rm').removeTreeSync(dir)
    const staging = fs.mkdtempSync(path.join(root, 'runtime-building-'))
    try {
      fs.mkdirSync(path.join(staging, 'opencode'))
      fs.writeFileSync(path.join(staging, NAV_FILE), fs.readFileSync(path.join(__dirname, NAV_FILE)))
      fs.writeFileSync(path.join(staging, 'opencode/tui.json'), JSON.stringify({
        plugin: [require('node:url').pathToFileURL(path.join(dir, NAV_FILE)).href]
      }))
      // OpenCode 2 的本機外掛是資料夾，入口寫在 package.json 的 `./tui`
      fs.writeFileSync(path.join(staging, 'opencode/package.json'), JSON.stringify({
        name: 'axondeck-navigation', version: '0.0.0', type: 'module', exports: { './tui': `./${path.basename(NAV_FILE)}` }
      }))
      if (native) {
        // 同樣複製一份出來跑：安裝目錄的 exe 不能被常駐程序鎖住（更新要覆寫它）
        fs.copyFileSync(native, path.join(staging, process.platform === 'win32' ? 'AxonDeckTerminalHost.exe' : 'AxonDeckTerminalHost'))
        fs.writeFileSync(path.join(staging, 'ready'), version)
        fs.renameSync(staging, dir)
        return finishRuntime(root, dir, true)
      }
      fs.copyFileSync(execPath, path.join(staging, process.platform === 'win32' ? 'AxonDeckTerminalHost.exe' : 'AxonDeckTerminalHost'))
      for (const file of RUNTIME_FILES) fs.copyFileSync(path.join(path.dirname(execPath), file), path.join(staging, file))
      // 這幾支在 app.asar 裡：copyFileSync 會先解壓成 %TEMP%\<uuid>.tmp.js 當中繼，程序被強制結束就留在那裡；
      // readFileSync 直接讀 archive，不經暫存檔
      for (const file of HOST_FILES) fs.writeFileSync(path.join(staging, file), fs.readFileSync(path.join(__dirname, file)))
      const modules = path.join(staging, 'node_modules/@lydell')
      fs.mkdirSync(modules, { recursive: true })
      fs.cpSync(ptyRoot, path.join(modules, 'node-pty'), { recursive: true })
      const nativePkg = process.platform === 'win32'
        ? '@lydell/node-pty-win32-x64'
        : process.platform === 'darwin'
          ? (process.arch === 'arm64' ? '@lydell/node-pty-darwin-arm64' : '@lydell/node-pty-darwin-x64')
          : '@lydell/node-pty-linux-x64'
      const nativeRoot = unpacked(path.resolve(path.dirname(require.resolve(nativePkg)), '..'))
      fs.cpSync(nativeRoot, path.join(modules, path.basename(nativePkg)), { recursive: true })
      fs.writeFileSync(path.join(staging, 'ready'), version)
      fs.renameSync(staging, dir)
    } catch (error) {
      // 半套的執行環境跑不起來又佔 248MB，建到一半就整個收掉。
      // 在函式裡才 require：這支也會被複製進宿主的執行環境，那裡沒有 safe-rm.js（只有主程序會走到這裡）
      require('../safe-rm').removeTreeSync(staging)
      throw error
    }
  }
  return finishRuntime(root, dir, Boolean(native))
}

function finishRuntime(root, dir, native) {
  if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync.native(dir) !== dir) throw hostError('HOST_PATH')
  pruneRuntimes(root, path.basename(dir))
  const hostBin = process.platform === 'win32' ? 'AxonDeckTerminalHost.exe' : 'AxonDeckTerminalHost'
  return { exe: path.join(dir, hostBin), entry: native ? '' : path.join(dir, 'host.js'), dir, native }
}

/** 每次改版就多一份 248MB；執行中的宿主鎖著自己的 exe，開得起來才代表沒人在用。 */
function pruneRuntimes(root, keep) {
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith('runtime-') || name === keep) continue
    const dir = path.join(root, name)
    if (!fs.existsSync(path.join(dir, 'ready'))) {
      // runtime-building-* 可能是別人正在建立的，不能動；其他沒有 ready 的是收到一半的殘骸
      if (!name.startsWith('runtime-building-')) {
        try { require('../safe-rm').removeTreeSync(dir) } catch { /* 被鎖住，下一次再收 */ }
      }
      continue
    }
    try {
      const exe = ['AxonDeckTerminalHost.exe', 'AxonDeckTerminalHost', LEGACY_HOST_EXE].map(file => path.join(dir, file)).find(file => fs.existsSync(file))
      if (!exe) continue
      fs.closeSync(fs.openSync(exe, 'r+'))
      require('../safe-rm').removeTreeSync(dir)
    } catch { /* 還有宿主跑在這一份，或檔案被鎖住 */ }
  }
}

module.exports = { PROTOCOL, connection, runtimeName, stageRuntime, hostError }
