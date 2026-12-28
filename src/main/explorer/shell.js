'use strict'

/**
 * 檔案總管的殼層 sidecar 門面。Windows＝COM sidecar；Linux＝xdg-open／gio 最小選單。
 *
 * 右鍵選單裡的 7-Zip／WinRAR／「傳送到」／「內容」，以及 Google Drive 綠勾，
 * 都要真的去問殼層。這裡把 `shell-host.js` 的行協定收成幾個函式，並把 BGRA
 * 圖示轉成 PNG data URL（renderer 直接當 img.src）。
 *
 * sidecar 沒建置時全部回空——檔案總管其餘功能不受影響。
 */

const os = require('os')
const path = require('path')
const host = require('./shell-host')
const platform = require('../platform')
const { execFile } = require('../proc-broker')

function electronApis() {
  try {
    return require('electron')
  } catch {
    return null
  }
}

const paths = require('./paths')

/** @type {null | { ok: boolean, send: Function, stop: Function, alive: Function }} */
let session = null
/** @type {Promise<object|null> | null} */
let starting = null
let missing = false

/**
 * @returns {Promise<object|null>}
 */
async function ensure() {
  // Linux／非 Windows：沒有 COM 殼層 sidecar，全部回空（右鍵／縮圖降級，不 crash）
  if (!platform.isWindows) {
    missing = true
    return null
  }
  if (missing) return null
  if (session && typeof session.alive === 'function' && session.alive()) return session
  if (starting) return starting
  starting = host.startShell().then((started) => {
    starting = null
    if (!started || !started.ok) {
      missing = started && started.error === 'SHELL_EXE_MISSING'
      session = null
      return null
    }
    session = started
    return session
  }).catch((error) => {
    console.error('[explorer] 殼層 sidecar 啟動失敗:', error?.message || error)
    starting = null
    session = null
    return null
  })
  return starting
}

function shutdown() {
  if (!platform.isWindows) {
    try { require('./shell-linux').shutdown() } catch {}
    return
  }
  starting = null
  if (!session) return
  try {
    session.stop()
  } catch (error) {
    console.error('[explorer] 收掉殼層 sidecar 失敗:', error?.message || error)
  }
  session = null
}

/**
 * @param {{ w?: number, h?: number, bgra?: string }} icon
 * @returns {string}
 */
function toPng(icon) {
  if (!icon || !icon.bgra || !icon.w || !icon.h) return ''
  const width = icon.w | 0
  const height = icon.h | 0
  if (width < 1 || height < 1 || width > 512 || height > 512) return ''
  let buffer
  try {
    buffer = Buffer.from(icon.bgra, 'base64')
  } catch {
    return ''
  }
  if (buffer.length !== width * height * 4) return ''
  try {
    const image = (electronApis()?.nativeImage)?.createFromBitmap(buffer, { width, height })
    if (!image || image.isEmpty()) return ''
    return image.toDataURL()
  } catch {
    return ''
  }
}

function mapNode(node) {
  if (!node || typeof node !== 'object') return null
  if (node.sep) return { sep: true }
  const out = {
    cmd: Number(node.cmd) || 0,
    label: typeof node.label === 'string' ? node.label : '',
    verb: typeof node.verb === 'string' ? node.verb : '',
    disabled: Boolean(node.disabled),
    checked: Boolean(node.checked)
  }
  const icon = toPng(node.icon)
  if (icon) out.icon = icon
  if (Array.isArray(node.children)) {
    out.children = node.children.map(mapNode).filter(Boolean)
  }
  return out
}

function hwndOf() {
  const BrowserWindow = electronApis()?.BrowserWindow
  if (!BrowserWindow) return '0'
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
  if (!win || win.isDestroyed()) return '0'
  try {
    const buf = win.getNativeWindowHandle()
    if (!buf || !buf.length) return '0'
    if (os.arch() === 'ia32' || buf.length < 8) return String(buf.readUInt32LE(0))
    return buf.readBigUInt64LE(0).toString()
  } catch {
    return '0'
  }
}

function absPath(target) {
  return paths.resolveExisting(target)
}

/**
 * @param {{ paths?: unknown, dir?: unknown, extended?: unknown }} spec
 * @returns {Promise<{ token: number, items: object[] }>}
 */
async function menu(spec) {
  if (Array.isArray(spec?.paths) && spec.paths.length > paths.MAX_SELECTION) return { token: 0, items: [] }
  if (process.platform === 'darwin') return require('./shell-darwin').menu(spec)
  if (!platform.isWindows) return require('./shell-linux').menu(spec)
  const s = await ensure()
  if (!s) return { token: 0, items: [] }
  try {
    const input = spec && typeof spec === 'object' ? spec : {}
    const list = []
    for (const item of Array.isArray(input.paths) ? input.paths : []) {
      try {
        list.push(absPath(item))
      } catch {
        // 檔案可能剛被刪掉，略過這一筆
      }
    }
    let dir = ''
    if (!list.length && input.dir) {
      try {
        dir = absPath(input.dir)
      } catch {
        return { token: 0, items: [] }
      }
    }
    // sidecar 用第一筆的資料夾解析所有子項目：跨資料夾多選（搜尋結果）時，別的檔名會被套到
    // 第一個資料夾裡同名的檔案上。只送跟第一筆同資料夾的
    const parentKey = (p) => path.dirname(p).toLowerCase()
    const sameDir = list.filter((p) => parentKey(p) === parentKey(list[0]))
    const result = await s.send({
      op: 'menu',
      paths: sameDir,
      dir,
      extended: input.extended === true
    })
    if (!result.ok || !result.data) return { token: 0, items: [] }
    const token = Number(result.data.token) || 0
    const items = Array.isArray(result.data.items) ? result.data.items.map(mapNode).filter(Boolean) : []
    return { token, items }
  } catch {
    return { token: 0, items: [] }
  }
}

/**
 * @param {unknown} token
 * @param {unknown} cmd
 * @param {unknown} dir
 */
async function invoke(token, cmd, dir) {
  if (process.platform === 'darwin') {
    const done = await require('./shell-darwin').invoke(token, cmd)
    return done?.error ? { error: done.error } : { invoked: done }
  }
  if (!platform.isWindows) return require('./shell-linux').invoke(token, cmd)
  const s = await ensure()
  const id = Number(token)
  const command = Number(cmd)
  if (!s || !Number.isInteger(id) || id < 1 || !Number.isInteger(command) || command < 0) {
    return { invoked: false }
  }
  const folder = typeof dir === 'string' && dir ? absPath(dir) : ''
  const result = await s.send({ op: 'invoke', token: id, cmd: command, hwnd: hwndOf(), dir: folder })
  return { invoked: Boolean(result.ok && result.data && result.data.invoked) }
}

/**
 * @param {unknown} token
 */
async function release(token) {
  if (process.platform === 'darwin') {
    require('./shell-darwin').release(token)
    return { released: true }
  }
  if (!platform.isWindows) return require('./shell-linux').release(token)
  const s = await ensure()
  const id = Number(token)
  if (!s || !Number.isInteger(id) || id < 1) return { released: true }
  await s.send({ op: 'release', token: id })
  return { released: true }
}

/**
 * Windows 屬性系統（檔案總管「內容 › 詳細資料」那一頁）的指定屬性，值已照系統格式排好。
 * sidecar 沒建置或問不到回空陣列：詳細資訊只是少那幾段。
 * @param {string} full
 * @param {string[]} names 標準名稱（`System.Photo.CameraModel`…）
 * @param {number} timeoutMs
 * @returns {Promise<{ name: string, value: string }[]>}
 */
async function propsOf(full, names, timeoutMs) {
  const s = await ensure()
  if (!s || !full) return []
  try {
    const result = await s.send({ op: 'props', path: full, names }, timeoutMs)
    return result.ok && result.data && Array.isArray(result.data.props) ? result.data.props : []
  } catch (error) {
    console.error('[explorer] 讀不到檔案屬性:', error?.message || error)
    return []
  }
}

/**
 * 這個路徑在檔案總管裡實際長的樣子（含 Google Drive 綠勾）。問不到回空字串。
 * @param {string} full
 * @returns {Promise<string>}
 */
async function iconOf(full) {
  const s = await ensure()
  if (!s || !full) return ''
  try {
    const result = await s.send({ op: 'icon', path: full })
    if (!result.ok || !result.data) return ''
    return toPng(result.data.icon)
  } catch {
    return ''
  }
}

/** 圖示本身與同步標記分開，比對 logo 時不受綠勾／雲朵影響。 */
async function iconInfoOf(full) {
  const s = await ensure()
  if (!s || !full) return { url: '', baseUrl: '' }
  try {
    const result = await s.send({ op: 'icon', path: full, details: true })
    if (!result.ok || !result.data) return { url: '', baseUrl: '' }
    const url = toPng(result.data.icon)
    return { url, baseUrl: toPng(result.data.base) || url, overlay: toPng(result.data.overlay) }
  } catch {
    return { url: '', baseUrl: '' }
  }
}

/** Windows 的通用空白文件圖；用來判斷是否需要依類型畫預設圖。 */
async function genericIconOf() {
  const s = await ensure()
  if (!s) return ''
  const result = await s.send({ op: 'genericIcon' })
  return result.ok && result.data ? toPng(result.data.icon) : ''
}

/**
 * 這個路徑的縮圖（照片／影片／PDF 預覽）。問不到回空 url，呼叫端再退回類型圖示。
 * pending ＝殼層還在現生，這張只是暫時的。
 * @param {string} full
 * @param {unknown} [size]
 * @param {boolean} [folderPreview] 空資料夾外框與最多兩個內容名稱，避免殼層的合成圖混入 App logo
 * @returns {Promise<{ url: string, pending?: boolean, overlay?: string }>}
 */
async function thumbOf(full, size, folderPreview = false) {
  if (process.platform === 'darwin') {
    if (!full || folderPreview) return { url: '' }
    const url = await require('./shell-darwin').thumbnail(full, size)
    return { url }
  }
  const s = await ensure()
  if (!s || !full) return { url: '' }
  const px = Number(size)
  const edge = Number.isInteger(px) && px >= 16 ? Math.min(px, 512) : 96
  try {
    const result = await s.send({ op: 'thumb', path: full, size: edge, ...(folderPreview ? { folderPreview: true } : {}) })
    // 逾時不等於沒有縮圖（NAS 上的影片常要好幾秒）：標 pending 讓 renderer 晚點再問，不要把類型圖示當成最終結果快取起來
    // sidecar 剛掛掉（SHELL_GONE）下一次 ensure() 會重開，也算暫時的：不然類型圖示會被快取成最終結果
    if (result.error === 'SHELL_TIMEOUT' || result.error === 'SHELL_GONE') return { url: '', pending: true }
    if (!result.ok || !result.data) return { url: '' }
    const url = toPng(result.data.thumb)
    if (!url) return { url: '' }
    // 同步標記（Google Drive 綠勾／雲朵）：縮圖本身不帶，另外疊
    const overlay = toPng(result.data.overlay)
    if (result.data.previewError) console.error('[explorer] 讀不到資料夾預覽內容:', result.data.previewError)
    const entries = (Array.isArray(result.data.entries) ? result.data.entries : [])
      .filter(item => typeof item?.name === 'string' && item.name && !/[\\/]/.test(item.name) && !['.', '..'].includes(item.name))
      .slice(0, 2).map(item => ({ name: item.name, dir: item.dir === true }))
    return {
      url,
      ...(folderPreview ? { entries } : {}),
      ...(result.data.thumb && result.data.thumb.pending === true ? { pending: true } : {}),
      ...(overlay ? { overlay } : {})
    }
  } catch {
    return { url: '' }
  }
}

/**
 * 同步標記（Google Drive 綠勾／雲朵）：自家快取的縮圖不經過殼層，標記另外問。沒有回空字串。
 * @param {string} full
 * @param {number} size
 * @returns {Promise<string>}
 */
async function badgeOf(full, size) {
  const s = await ensure()
  if (!s || !full) return ''
  const result = await s.send({ op: 'badge', path: full, size })
  return result.ok && result.data ? toPng(result.data.overlay) : ''
}

/**
 * 這個副檔名雙擊會怎樣：有預設程式／只有候選／沒人接手。sidecar 不在或問不到回 null（呼叫端照舊交給 Windows）。
 * @param {string} ext 含點（`.foo`），沒有副檔名給空字串
 * @returns {Promise<'default'|'choices'|'none'|null>}
 */
/** 副檔名（含點或否）對到 /etc/mime.types 的 MIME；問不到回空字串。 */
let mimeMap
function mimeOfExt(ext) {
  const name = String(ext || '').replace(/^\./, '').toLowerCase()
  if (!name) return ''
  if (!mimeMap) {
    mimeMap = new Map()
    try {
      const fs = require('fs')
      for (const line of fs.readFileSync('/etc/mime.types', 'utf8').split(/\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const parts = trimmed.split(/\s+/)
        const mime = parts[0]
        for (const item of parts.slice(1)) mimeMap.set(item.toLowerCase(), mime)
      }
    } catch { /* 沒有 mime.types 就只靠下面幾個常見對照 */ }
    for (const [item, mime] of Object.entries({
      txt: 'text/plain', md: 'text/markdown', html: 'text/html', htm: 'text/html',
      css: 'text/css', js: 'text/javascript', json: 'application/json', xml: 'application/xml',
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip'
    })) if (!mimeMap.has(item)) mimeMap.set(item, mime)
  }
  return mimeMap.get(name) || ''
}

function xdgMimeDefault(mime) {
  if (!mime) return Promise.resolve('')
  return new Promise((resolve) => {
    execFile('xdg-mime', ['query', 'default', mime], { timeout: 3000 }, (error, stdout) => {
      resolve(error ? '' : String(stdout || '').trim())
    })
  })
}

async function associationOf(ext) {
  if (!ext) return 'none'
  if (platform.isLinux) {
    const mime = mimeOfExt(ext)
    if (!mime) return 'none'
    const def = await xdgMimeDefault(mime)
    return def ? 'default' : 'none'
  }
  const s = await ensure()
  if (!s) return null
  const result = await s.send({ op: 'assoc', ext })
  const state = result.ok ? result.data?.state : ''
  return state === 'default' || state === 'choices' || state === 'none' ? state : null
}

/**
 * 這個資料夾這一層每個名字的 hidden／system 旗標。問不到回 null。
 * @param {unknown} dirPath
 * @returns {Promise<Map<string, { hidden: boolean, system: boolean }>|null>}
 */
async function attrsOf(dirPath) {
  const s = await ensure()
  if (!s || !dirPath) return null
  try {
    const full = absPath(dirPath)
    const result = await s.send({ op: 'attrs', dir: full })
    if (!result.ok || !result.data || !Array.isArray(result.data.items)) return null
    const map = new Map()
    for (const item of result.data.items) {
      if (!item || typeof item.name !== 'string' || !item.name) continue
      map.set(item.name, { hidden: item.hidden === true, system: item.system === true })
    }
    return map
  } catch {
    return null
  }
}

async function extractIconOf(file, index = 0) {
  if (typeof file !== 'string' || !/^[a-z]:\\.+\.(?:exe|dll|ico)$/i.test(file) || !Number.isInteger(index)) return ''
  const s = await ensure()
  if (!s) return ''
  const result = await s.send({ op: 'extractIcon', path: file, index })
  return result.ok && result.data ? toPng(result.data.icon) : ''
}

/**
 * 用常駐 Rust 殼層 sidecar 一趟列目錄（免每次 spawn axondeck-probe）。舊版 .NET sidecar 不支援時回 null。
 * @param {string} dirPath
 * @returns {Promise<Array<{ name: string, dir: boolean, link: boolean, size: number, mtimeMs: number, hidden: boolean }> | null>}
 */
async function listDir(dirPath) {
  if (!platform.isWindows || !dirPath) return null
  const s = await ensure()
  if (!s) return null
  try {
    const result = await s.send({ op: 'listDir', dir: dirPath }, 12000)
    if (!result.ok || !Array.isArray(result.data?.entries)) return null
    return result.data.entries.filter((row) => row && typeof row.name === 'string' && row.name)
  } catch {
    return null
  }
}

module.exports = {
  extractIconOf,
  ensure,
  shutdown,
  menu,
  invoke,
  release,
  iconOf,
  iconInfoOf,
  genericIconOf,
  thumbOf,
  badgeOf,
  associationOf,
  mimeOfExt,
  attrsOf,
  listDir,
  propsOf,
  hwndOf
}
