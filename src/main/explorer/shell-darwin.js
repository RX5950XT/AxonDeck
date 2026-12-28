'use strict'

/**
 * macOS 檔案頁殼層擴充實作：
 * - 右鍵選單：在 Finder 中顯示、快速查看 (Quick Look)、取得資訊、在終端機開啟、壓縮為 ZIP、複製路徑
 * - 真實檔案縮圖：透過 macOS Quick Look (`qlmanage -t`) 產生 PNG 縮圖（支援 PDF/HEIC/Keynote/Pages/圖影）
 */

const fs = require('node:fs')
const fsp = fs.promises
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFile, spawn } = require('node:child_process')
const { clipboard } = require('electron')
const paths = require('./paths')

let nextToken = 1
/** @type {Map<number, { paths: string[], dir: string }>} */
const menus = new Map()

const CMD_REVEAL = 1
const CMD_QUICKLOOK = 2
const CMD_GETINFO = 3
const CMD_OPEN_TERMINAL = 4
const CMD_COMPRESS_ZIP = 5
const CMD_COPY_PATH = 6
const ZIP_TIMEOUT_MS = 30 * 60_000

function runFile(exe, args, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    // 從 Finder 開的 App 沒有語系，中文檔名進壓縮檔會變亂碼
    const env = { ...process.env, LC_ALL: 'en_US.UTF-8', COPYFILE_DISABLE: '1' }
    execFile(exe, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, env },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout || ''))))
  })
}

/**
 * 產生 macOS 原生右鍵選單項目。
 * @param {{ paths?: unknown, dir?: unknown }} spec
 */
async function menu(spec) {
  const input = spec && typeof spec === 'object' ? spec : {}
  const list = []
  for (const item of Array.isArray(input.paths) ? input.paths : []) {
    try { list.push(paths.resolveExisting(item)) } catch { /* 略過 */ }
  }
  let dir = ''
  if (!list.length && input.dir) {
    try { dir = paths.resolveExisting(input.dir) } catch { return { token: 0, items: [] } }
  }
  if (!list.length && !dir) return { token: 0, items: [] }

  const token = nextToken++
  if (menus.size > 16) menus.delete(menus.keys().next().value)
  menus.set(token, { paths: list, dir })

  const items = list.length
    ? [
      { cmd: CMD_REVEAL, label: '在 Finder 中顯示', verb: 'reveal', disabled: false, checked: false },
      { cmd: CMD_QUICKLOOK, label: '快速查看 (Quick Look)', verb: 'quicklook', disabled: false, checked: false },
      { cmd: CMD_GETINFO, label: '取得資訊', verb: 'properties', disabled: false, checked: false },
      { sep: true },
      { cmd: CMD_COMPRESS_ZIP, label: '壓縮為 ZIP', verb: 'compress', disabled: false, checked: false },
      { cmd: CMD_OPEN_TERMINAL, label: '在「終端機」開啟', verb: 'terminal', disabled: false, checked: false },
      { sep: true },
      { cmd: CMD_COPY_PATH, label: '拷貝路徑', verb: 'copy-path', disabled: false, checked: false }
    ]
    : [
      { cmd: CMD_REVEAL, label: '在 Finder 中開啟', verb: 'reveal', disabled: false, checked: false },
      { cmd: CMD_OPEN_TERMINAL, label: '在此開啟「終端機」', verb: 'terminal', disabled: false, checked: false },
      { cmd: CMD_GETINFO, label: '取得資訊', verb: 'properties', disabled: false, checked: false }
    ]
  return { token, items }
}

/**
 * 選取的全部壓成一個 ZIP，回報做不到的原因（空字串＝成功）。
 * 單一項目用 ditto（保留 Mac 的附加資訊），多個用 bsdtar 才收得進同一包。
 * @param {string[]} list
 * @returns {Promise<string>}
 */
async function compressZip(list) {
  const names = list.map((item) => path.basename(item))
  if (new Set(names).size !== names.length) return '選取的項目有同名的，請分開壓縮'
  const parent = path.dirname(list[0])
  const base = list.length === 1 ? names[0] : '封存'
  let outZip = path.join(parent, `${base}.zip`)
  for (let n = 2; fs.existsSync(outZip) && n <= 999; n += 1) outZip = path.join(parent, `${base} (${n}).zip`)
  try {
    if (list.length === 1) await runFile('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', list[0], outZip], ZIP_TIMEOUT_MS)
    else await runFile('/usr/bin/bsdtar', zipArgs(list, outZip), ZIP_TIMEOUT_MS)
    return ''
  } catch {
    await fsp.unlink(outZip).catch(() => {}) // 壓到一半的檔打不開，不留
    return '壓縮失敗，請確認磁碟空間與這個資料夾的寫入權限'
  }
}

/** 名稱前加 `./`：開頭是 `-` 或 `@` 的檔名才不會被當成參數 @param {string[]} list @param {string} outZip */
function zipArgs(list, outZip) {
  const from = (item, i) => (i && path.dirname(list[i - 1]) === path.dirname(item) ? [] : ['-C', path.dirname(item)])
  return ['--format', 'zip', '-cf', outZip, ...list.flatMap((item, i) => [...from(item, i), `./${path.basename(item)}`])]
}

/**
 * 執行 macOS 右鍵選單動作。
 * @param {number} token
 * @param {number} cmd
 */
async function invoke(token, cmd) {
  const entry = menus.get(Number(token))
  menus.delete(Number(token))
  if (!entry) return false
  const target = entry.paths[0] || entry.dir
  if (!target) return false
  try {
    if (cmd === CMD_REVEAL) {
      if (entry.paths.length) await runFile('/usr/bin/open', ['-R', target])
      else await runFile('/usr/bin/open', [target])
      return true
    }
    if (cmd === CMD_QUICKLOOK) {
      const child = spawn('/usr/bin/qlmanage', ['-p', ...entry.paths.slice(0, 8)], { detached: true, stdio: 'ignore' })
      child.on('error', (error) => console.error('[explorer] 快速查看開不起來:', error?.code || error))
      child.unref()
      return true
    }
    if (cmd === CMD_GETINFO) {
      const escaped = target.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const script = `tell application "Finder"
        activate
        open information window of (POSIX file "${escaped}" as alias)
      end tell`
      await runFile('/usr/bin/osascript', ['-e', script])
      return true
    }
    if (cmd === CMD_OPEN_TERMINAL) {
      let folder = target
      try {
        if (!fs.statSync(folder).isDirectory()) folder = path.dirname(folder)
      } catch { folder = path.dirname(folder) }
      await runFile('/usr/bin/open', ['-a', 'Terminal', folder])
      return true
    }
    if (cmd === CMD_COMPRESS_ZIP) {
      const error = await compressZip(entry.paths.length ? entry.paths : [target])
      return error ? { error } : true
    }
    if (cmd === CMD_COPY_PATH) {
      clipboard.writeText(entry.paths.join('\n') || entry.dir)
      return true
    }
  } catch {
    return false
  }
  return false
}

function release(token) {
  menus.delete(Number(token))
  return true
}

/**
 * 用 macOS Quick Look (`qlmanage -t`) 產生真實檔案縮圖（PNG data URL）。
 * @param {string} filePath
 * @param {number} [size]
 * @returns {Promise<string>}
 */
async function thumbnail(filePath, size = 128) {
  const full = paths.resolveExisting(filePath)
  const edge = Math.max(32, Math.min(512, Number(size) || 128))
  const tmpDir = path.join(os.tmpdir(), `axondeck-ql-${crypto.randomBytes(6).toString('hex')}`)
  await fsp.mkdir(tmpDir, { recursive: true })
  try {
    await runFile('/usr/bin/qlmanage', ['-t', '-s', String(edge), '-o', tmpDir, full], 6000)
    const files = await fsp.readdir(tmpDir).catch(() => [])
    const png = files.find((f) => f.toLowerCase().endsWith('.png'))
    if (!png) return ''
    const buf = await fsp.readFile(path.join(tmpDir, png))
    if (!buf.length) return ''
    return `data:image/png;base64,${buf.toString('base64')}`
  } catch {
    return ''
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

module.exports = {
  menu,
  invoke,
  release,
  thumbnail,
  zipArgs,
  CMD_REVEAL,
  CMD_QUICKLOOK,
  CMD_GETINFO,
  CMD_OPEN_TERMINAL,
  CMD_COMPRESS_ZIP,
  CMD_COPY_PATH
}
