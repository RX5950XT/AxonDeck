'use strict'

/**
 * 資源回收筒（Main Process）。
 *
 * Windows：Electron `shell.trashItem`／`$Recycle.Bin` 的 `$I`／`$R`。
 * macOS：`recycle-darwin.js`（`~/.Trash`）；Linux：`recycle-linux.js`（XDG Trash／gio trash）。
 * 不把使用者家目錄或磁碟根目錄送進回收筒（呼叫端先 `assertMutable`）。
 */

const crypto = require('crypto')
const fs = require('../raw-fs')
const fsp = require('../raw-fs').promises
const path = require('path')
const { execFile } = require('../proc-broker')
const paths = require('./paths')
const drives = require('./drives')
const { deleteError, whoIsUsing } = require('../delete-reason')
const platform = require('../platform')
const { powershellExe, psQuote } = require('../powershell')

/** @type {string} */
let cachedSid = ''

const RECYCLE_CWD = 'recyclebin'
const KEY_RE = /^([^|\u0000]+)\|(\$I[^\\/:*?"<>|\u0000]+)$/i
const MAX_LIST = 2000
const FILETIME_EPOCH_MS = 11644473600000

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
function isRecyclePath(raw) {
  return String(raw || '').replace(/[\\/]+$/, '').toLowerCase() === RECYCLE_CWD
}

/**
 * @param {bigint} filetime
 * @returns {number}
 */
function filetimeToMs(filetime) {
  try {
    const ms = Number(filetime / 10000n) - FILETIME_EPOCH_MS
    return Number.isFinite(ms) && ms > 0 ? ms : 0
  } catch {
    return 0
  }
}

/**
 * Windows Vista+ `$I` 中繼資料。
 * @param {Buffer} buf
 * @returns {{ originalPath: string, size: number, deletedAt: number } | null}
 */
function parseIFile(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 28) return null
  const version = Number(buf.readBigUInt64LE(0))
  const size = Number(buf.readBigUInt64LE(8))
  const deletedAt = filetimeToMs(buf.readBigUInt64LE(16))
  let original = ''
  if (version === 1) {
    original = buf.slice(24, Math.min(buf.length, 24 + 520)).toString('utf16le')
  } else {
    const chars = buf.readUInt32LE(24)
    const bytes = Math.min(Math.max(chars, 0) * 2, buf.length - 28)
    original = buf.slice(28, 28 + bytes).toString('utf16le')
  }
  original = original.replace(/\u0000.*$/s, '').replace(/\//g, '\\').trim()
  if (!paths.DRIVE_ABS.test(original)) return null
  if (original.indexOf(':', 2) !== -1) return null
  try {
    // $I 永遠是 Windows 路徑語意（即使在 Linux 開發機解析也一樣）
    original = require('path').win32.resolve(original)
  } catch {
    return null
  }
  if (!paths.DRIVE_ABS.test(original)) return null
  return { originalPath: original, size: Number.isFinite(size) ? size : 0, deletedAt }
}

/**
 * 非同步＋逾時：網路磁碟睡著時 readdir 會把整個 App 卡住。
 * @param {string} dir
 * @returns {Promise<import('fs').Dirent[] | null>}
 */
async function readdirQuick(dir) {
  let timer
  return Promise.race([
    fsp.readdir(dir, { withFileTypes: true }).catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1500) })
  ]).finally(() => clearTimeout(timer))
}

/**
 * 被搬到別處的「下載」「文件」等資料夾（例如網路磁碟），Windows 把回收筒放在那個資料夾裡。
 * @returns {Promise<string[]>}
 */
async function redirectedFolders() {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'
  const stdout = await new Promise((resolve) => {
    execFile(exe, ['query', key], { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      (error, out) => resolve(error ? '' : String(out || '')))
  })
  const profile = String(process.env.USERPROFILE || '').toLowerCase()
  const out = new Set()
  for (const line of stdout.split(/\r?\n/)) {
    const m = /\s+REG_(?:EXPAND_)?SZ\s+(.+)$/.exec(line)
    if (!m) continue
    const dir = m[1].trim().replace(/%([^%]+)%/g, (all, name) => process.env[name] || all)
    if (!paths.DRIVE_ABS.test(dir) && !paths.isUnc(dir)) continue
    // 還在使用者資料夾底下的沒被搬走，回收筒就是磁碟那一個
    if (profile && dir.toLowerCase().startsWith(profile)) continue
    out.add(dir.replace(/[\\/]+$/, ''))
  }
  return [...out]
}

/**
 * 所有回收筒資料夾：磁碟的 `$Recycle.Bin\<SID>`、沒分 SID 的 `$Recycle.Bin` 本身（例如 Google Drive），
 * 以及被搬走的使用者資料夾裡的 `$RECYCLE.BIN`。`sid` 為空表示不分使用者。
 * @returns {Promise<Array<{ sid: string, dir: string }>>}
 */
async function binFolders() {
  const bins = (await drives.listDrives()).map((disk) => `${disk.letter}:\\$Recycle.Bin`)
  for (const dir of await redirectedFolders()) bins.push(path.join(dir, '$RECYCLE.BIN'))
  const out = []
  for (const bin of bins) {
    const names = await readdirQuick(bin)
    if (!names) continue
    if (names.some((entry) => /^\$I/i.test(entry.name))) out.push({ sid: '', dir: bin })
    for (const entry of names) {
      if (!entry.isDirectory()) continue
      if (!/^S-[0-9\-]+$/i.test(entry.name)) continue
      out.push({ sid: entry.name, dir: path.join(bin, entry.name) })
    }
  }
  return out
}

/**
 * key 是「回收筒資料夾|$I 檔名」；資料夾必須是現在真的找得到的回收筒，不能讓前端指到別處。
 * @param {unknown} recycleKey
 * @returns {Promise<{ iName: string, dir: string, iPath: string, rPath: string }>}
 */
async function parseKey(recycleKey) {
  const m = KEY_RE.exec(String(recycleKey || ''))
  if (!m) throw paths.fail('BAD_PATH', '路徑不合法')
  const iName = m[2]
  const folder = (await binFolders()).find((f) => f.dir.toLowerCase() === m[1].toLowerCase())
  if (!folder) throw paths.fail('NOT_FOUND', '找不到這個檔案')
  return {
    iName,
    dir: folder.dir,
    iPath: path.join(folder.dir, iName),
    rPath: path.join(folder.dir, '$R' + iName.slice(2))
  }
}

/**
 * @param {string} iPath
 * @param {string} rPath
 * @returns {Promise<{ originalPath: string, size: number, deletedAt: number, dir: boolean, mtimeMs: number } | null>}
 */
async function readItem(iPath, rPath) {
  let buf
  try {
    buf = await fsp.readFile(iPath)
  } catch {
    return null
  }
  const meta = parseIFile(buf)
  if (!meta) return null
  let dir = false
  let size = meta.size
  let mtimeMs = meta.deletedAt
  try {
    const st = await fsp.lstat(rPath)
    dir = st.isDirectory()
    if (!dir) size = Number(st.size) || size
    mtimeMs = Number(st.mtimeMs) || mtimeMs
  } catch {
    return null
  }
  return { ...meta, dir, size, mtimeMs }
}

/**
 * @returns {Promise<{ path: string, entries: object[], truncated: boolean }>}
 */
async function list() {
  if (process.platform === 'darwin') {
    const raw = await require('./recycle-darwin').list()
    const entries = raw.slice(0, 2000).map((item) => ({
      name: item.name,
      path: item.originalPath,
      originalPath: item.originalPath,
      recycleKey: item.key,
      dir: item.dir,
      size: item.size,
      mtimeMs: item.mtimeMs,
      deletedAt: item.deletedAt,
      ext: item.dir ? '' : path.extname(item.name).slice(1).toLowerCase()
    }))
    return { path: RECYCLE_CWD, entries, truncated: raw.length > 2000 }
  }
  const entries = []
  for (const folder of await binFolders()) {
    let names
    try {
      names = await fsp.readdir(folder.dir)
    } catch {
      continue
    }
    const infos = names.filter((name) => /^\$I/i.test(name))
    const metas = []
    for (let i = 0; i < infos.length; i += 64) {
      metas.push(...await Promise.all(infos.slice(i, i + 64).map((name) => (
        readItem(path.join(folder.dir, name), path.join(folder.dir, '$R' + name.slice(2)))
      ))))
    }
    for (const [i, name] of infos.entries()) {
      const meta = metas[i]
      if (!meta) continue
      const display = path.basename(meta.originalPath)
      entries.push({
        name: display,
        path: meta.originalPath,
        originalPath: meta.originalPath,
        recycleKey: `${folder.dir}|${name}`,
        dir: meta.dir,
        size: meta.size,
        mtimeMs: meta.mtimeMs,
        deletedAt: meta.deletedAt,
        ext: meta.dir ? '' : path.extname(display).slice(1).toLowerCase()
      })
    }
  }
  // 先排再截：讀滿就停的話，後面磁碟剛刪的檔案會整個看不到
  entries.sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0))
  return { path: RECYCLE_CWD, entries: entries.slice(0, MAX_LIST), truncated: entries.length > MAX_LIST }
}

async function userSid() {
  if (cachedSid) return cachedSid
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe')
  const stdout = await new Promise((resolve) => {
    execFile(exe, ['/user'], { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      (error, out) => resolve(error ? '' : String(out || '')))
  })
  const match = stdout.match(/S-1-5-[0-9\-]+/)
  cachedSid = match ? match[0] : ''
  return cachedSid
}

/**
 * @param {string} originalPath
 * @param {number} size
 * @param {number} deletedAtMs
 * @returns {Buffer}
 */
function encodeIFile(originalPath, size, deletedAtMs) {
  const name = String(originalPath) + '\u0000'
  const nameBuf = Buffer.from(name, 'utf16le')
  const buf = Buffer.alloc(28 + nameBuf.length)
  buf.writeBigUInt64LE(2n, 0)
  buf.writeBigUInt64LE(BigInt(Math.max(0, Number(size) || 0)), 8)
  const filetime = BigInt(Math.max(0, Number(deletedAtMs) || Date.now()) + FILETIME_EPOCH_MS) * 10000n
  buf.writeBigUInt64LE(filetime, 16)
  buf.writeUInt32LE(name.length, 24)
  nameBuf.copy(buf, 28)
  return buf
}

/**
 * @param {string} full
 * @returns {string}
 */
function newIName(full) {
  const hex = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6)
  const ext = path.extname(full)
  return '$I' + hex + (ext && ext.length <= 8 ? ext : '')
}

/**
 * 把檔案搬進目前使用者在該磁碟的 `$Recycle.Bin`（寫 `$I` 中繼資料）。
 * @param {string} full
 */
async function trashNative(full) {
  const st = fs.lstatSync(full)
  const drive = full[0].toUpperCase()
  const sid = await userSid()
  if (!sid) throw new Error('no sid')
  const dir = `${drive}:\\$Recycle.Bin\\${sid}`
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  let iName = newIName(full)
  let iPath = path.join(dir, iName)
  for (let i = 0; i < 16 && fs.existsSync(iPath); i += 1) {
    iName = newIName(full)
    iPath = path.join(dir, iName)
  }
  const rPath = path.join(dir, '$R' + iName.slice(2))
  const buf = encodeIFile(full, st.isDirectory() ? 0 : Number(st.size) || 0, Date.now())
  await fsp.writeFile(iPath, buf)
  try {
    await fsp.rename(full, rPath)
  } catch (error) {
    try { await fsp.rm(iPath, { force: true }) } catch { /* 清掉半套中繼資料 */ }
    throw error
  }
}

/**
 * @param {string} full
 * @param {boolean} isDir
 * @returns {Promise<boolean>} 有沒有丟成
 */
async function trashViaPS(full, isDir) {
  const method = isDir ? 'DeleteDirectory' : 'DeleteFile'
  const script = 'Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::'
    + method + '(' + psQuote(full) + ',' + "'OnlyErrorDialogs'" + ',' + "'SendToRecycleBin'" + ')'
  // 非同步：大資料夾丟回收筒要好幾秒，同步等的話整個 App 會卡住
  return new Promise((resolve) => {
    execFile(powershellExe(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
    ], { windowsHide: true, timeout: 30_000, encoding: 'utf8' }, (error) => resolve(!error))
  })
}

/** 網路位置沒有回收筒：FileIO 的「丟回收筒」在那裡會直接永久刪除，不可以拿來當退路 */
async function isRemote(full) {
  const letter = full[0].toUpperCase()
  return (await drives.driveInfo()).some((disk) => disk.letter === letter && Number(disk.type) === 4)
}

const noRecycle = () => paths.fail('NO_RECYCLE', '這個位置沒有資源回收筒，只能永久刪除')

/**
 * @param {string} full 已 resolve 的絕對路徑
 */
async function trash(full) {
  if (process.platform === 'darwin') return require('./recycle-darwin').trash(full)
  let isDir = false
  try {
    isDir = fs.lstatSync(full).isDirectory()
  } catch {
    throw paths.fail('NOT_FOUND', '找不到這個檔案')
  }
  if (process.versions.electron) {
    try {
      const { shell } = require('electron')
      if (shell && typeof shell.trashItem === 'function') {
        await shell.trashItem(full)
        return
      }
    } catch {
      // 退回自己搬進 $Recycle.Bin
    }
  }
  if (full.startsWith('\\\\')) throw await whoIsUsing(full) || noRecycle()
  let nativeError = null
  try {
    await trashNative(full)
    return
  } catch (error) {
    nativeError = error
    // 有程式抓著就直接講是誰：FileIO 一樣丟不掉，還會跳系統視窗等半分鐘
    const inUse = await whoIsUsing(full)
    if (inUse) throw inUse
    // 跨磁碟 rename 失敗時改走 FileIO
  }
  if (await isRemote(full)) throw noRecycle()
  if (!await trashViaPS(full, isDir)) throw await deleteError(full, nativeError)
}

/**
 * @param {{ dir: string, iPath: string, rPath: string }} loc
 */
function assertInsideBin(loc) {
  const prefix = (loc.dir + '\\').toLowerCase()
  const i = path.resolve(loc.iPath).toLowerCase()
  const r = path.resolve(loc.rPath).toLowerCase()
  if (!i.startsWith(prefix) || !r.startsWith(prefix)) {
    throw paths.fail('BAD_PATH', '路徑不合法')
  }
}

async function restore(recycleKey) {
  if (process.platform === 'darwin') return require('./recycle-darwin').restore(recycleKey)
  const loc = await parseKey(recycleKey)
  assertInsideBin(loc)
  const meta = await readItem(loc.iPath, loc.rPath)
  if (!meta) throw paths.fail('NOT_FOUND', '找不到這個檔案')
  const destAbs = paths.resolveAbs(meta.originalPath)
  const parent = path.dirname(destAbs)
  // 還原是把東西放回它原本待的地方，不是往新地方丟，所以只看目的地自己合不合法，不看父資料夾。
  // 看父資料夾的話，從磁碟根目錄（D:\）刪掉的東西一律還原不了——parent 就是 D:\，被當成鎖住的位置。
  paths.assertCreatable(destAbs)
  // 原本的資料夾可能已經被刪掉，補回來。已經在的不能補——對磁碟根目錄 mkdir 會吐 EPERM。
  if (!fs.existsSync(parent)) {
    try {
      await fsp.mkdir(parent, { recursive: true })
    } catch {
      throw paths.fail('RESTORE_FAILED', '還原失敗')
    }
  }
  let dest = destAbs
  if (fs.existsSync(dest)) {
    const base = path.basename(dest)
    const ext = path.extname(base)
    const stem = ext ? base.slice(0, -ext.length) : base
    let n = 2
    while (fs.existsSync(dest) && n <= 9999) {
      dest = path.join(parent, `${stem} (${n})${ext}`)
      n += 1
    }
    if (fs.existsSync(dest)) throw paths.fail('EXISTS', '那裡已經有同名的東西了')
  }
  paths.resolveAbs(dest)
  try {
    await fsp.rename(loc.rPath, dest)
  } catch {
    throw paths.fail('RESTORE_FAILED', '還原失敗')
  }
  // 檔案已經回去了；$I 被鎖住刪不掉不算還原失敗
  await fsp.rm(loc.iPath, { force: true }).catch((error) => console.error('[explorer] 刪除回收筒中繼檔失敗:', error?.code || error))
  return { path: dest }
}

/**
 * @param {unknown} recycleKey
 */
async function purge(recycleKey) {
  if (process.platform === 'darwin') return require('./recycle-darwin').purge(recycleKey)
  const loc = await parseKey(recycleKey)
  try {
    return await purgeAt(loc)
  } catch (error) {
    throw error?.userMessage ? error : await deleteError(loc.rPath, error, '這個項目')
  }
}

/**
 * @param {{ dir: string, iPath: string, rPath: string }} loc
 */
async function purgeAt(loc) {
  assertInsideBin(loc)
  try {
    await paths.removeLinkOrTree(loc.rPath)
  } catch (error) {
    if (!error || error.code !== 'NOT_FOUND') throw error
  }
  try {
    await fsp.rm(loc.iPath, { force: true })
  } catch {
    // 內容已經清掉，只剩回收筒自己的紀錄檔被鎖住
    throw paths.fail('DELETE_FAILED', '內容已刪除，但回收筒的紀錄被占用清不掉，重新整理後再試')
  }
  return { path: loc.rPath, permanent: true }
}

async function empty() {
  if (process.platform === 'darwin') return require('./recycle-darwin').empty()
  let count = 0
  const sid = await userSid()
  for (const folder of await binFolders()) {
    if (sid && folder.sid && folder.sid.toLowerCase() !== sid.toLowerCase()) continue
    let names
    try {
      names = await fsp.readdir(folder.dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.startsWith('$I') && !name.startsWith('$i')) continue
      try {
        // 直接用這輪找到的資料夾，不要每筆都重新掃一次所有回收筒
        await purgeAt({
          dir: folder.dir,
          iPath: path.join(folder.dir, name),
          rPath: path.join(folder.dir, '$R' + name.slice(2))
        })
        count += 1
      } catch {
        // 單筆清不掉就略過，繼續清其餘
      }
    }
  }
  return { count }
}

const linux = require('./recycle-linux')

// macOS 的分流在上面各函式裡（recycle-darwin.js），只有 Linux 整組換掉
module.exports = platform.isLinux
  ? {
    RECYCLE_CWD: linux.RECYCLE_CWD,
    isRecyclePath: linux.isRecyclePath,
    parseIFile,
    encodeIFile,
    parseKey,
    list: linux.list,
    trash: linux.trash,
    restore: linux.restore,
    purge: linux.purge,
    empty: linux.empty,
    parseTrashInfo: linux.parseTrashInfo
  }
  : {
    RECYCLE_CWD,
    isRecyclePath,
    parseIFile,
    encodeIFile,
    parseKey,
    list,
    trash,
    restore,
    purge,
    empty
  }
