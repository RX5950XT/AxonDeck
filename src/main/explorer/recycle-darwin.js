'use strict'

/**
 * macOS 垃圾桶（`~/.Trash`）實作。
 *
 * - 丟垃圾桶優先走 Electron `shell.trashItem(full)`（符合 Finder 行為與外接磁碟 `.Trashes`），
 *   並把原始路徑記進 `~/.Trash/.axondeck-trash-meta.json`，讓 App 內「還原」可精準放回原處。
 * - 列出／還原／永久刪除／清空都嚴格限制在 `~/.Trash` 內（防路徑穿越）。
 */

const fs = require('../raw-fs')
const fsp = require('../raw-fs').promises
const os = require('node:os')
const path = require('node:path')
const paths = require('./paths')
const { deleteError } = require('../delete-reason')

const META_FILE = '.axondeck-trash-meta.json'
const SKIP_NAMES = new Set(['.DS_Store', META_FILE, '.localized'])
const KEY_PREFIX = 'darwin-trash|'

function trashDir(homeDir = os.homedir()) {
  return path.join(homeDir || '/tmp', '.Trash')
}

function metaPath(dir = trashDir()) {
  return path.join(dir, META_FILE)
}

async function readMeta(dir = trashDir()) {
  try {
    const raw = await fsp.readFile(metaPath(dir), 'utf8')
    const parsed = JSON.parse(raw)
    const rows = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    // 鍵是檔名：一般物件記不住叫 `__proto__` 的檔案
    return Object.assign(Object.create(null), rows)
  } catch {
    return Object.create(null)
  }
}

async function writeMeta(meta, dir = trashDir()) {
  try {
    await fsp.mkdir(dir, { recursive: true })
    const tmp = `${metaPath(dir)}.${process.pid}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(meta), 'utf8')
    await fsp.rename(tmp, metaPath(dir))
  } catch { /* 中繼資料寫入失敗不擋主流程 */ }
}

/** 沒開「完整磁碟取用權限」時 macOS 不讓任何程式讀 ~/.Trash：要講清楚，不能當成空的 */
async function readTrash(dir, options) {
  try {
    return await fsp.readdir(dir, options)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      throw paths.fail('NO_PERMISSION', '看不到垃圾桶：請到「系統設定 › 隱私權與安全性 › 完整磁碟取用權限」打開 AxonDeck，再重開 App')
    }
    return []
  }
}

function keyOf(name) {
  return `${KEY_PREFIX}${name}`
}

function parseKey(recycleKey, dir = trashDir()) {
  const raw = String(recycleKey || '')
  if (!raw.startsWith(KEY_PREFIX)) throw paths.fail('BAD_PATH', '路徑不合法')
  const name = raw.slice(KEY_PREFIX.length)
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0') || SKIP_NAMES.has(name)) {
    throw paths.fail('BAD_PATH', '路徑不合法')
  }
  const full = path.resolve(dir, name)
  const root = path.resolve(dir)
  if (!full.startsWith(root + path.sep)) throw paths.fail('BAD_PATH', '路徑不合法')
  return { name, full, dir: root }
}

/**
 * 列出 macOS 垃圾桶項目。
 * @param {string} [dir]
 */
async function list(dir = trashDir()) {
  const entries = await readTrash(dir, { withFileTypes: true })
  const meta = await readMeta(dir)
  const out = []
  for (const ent of entries) {
    if (SKIP_NAMES.has(ent.name)) continue
    const full = path.join(dir, ent.name)
    let st
    try {
      st = await fsp.lstat(full)
    } catch {
      continue
    }
    const rec = meta[ent.name]
    const fallbackOrig = path.join(os.homedir() || '/', 'Desktop', ent.name)
    const originalPath = typeof rec?.originalPath === 'string' && rec.originalPath.startsWith('/')
      ? rec.originalPath
      : fallbackOrig
    out.push({
      key: keyOf(ent.name),
      name: ent.name,
      path: full,
      originalPath,
      originalDir: path.dirname(originalPath),
      size: st.isDirectory() ? 0 : st.size,
      dir: st.isDirectory(),
      deletedAt: Number.isFinite(rec?.deletedAt) ? rec.deletedAt : Math.round(st.ctimeMs || st.mtimeMs || 0),
      mtimeMs: Math.round(st.mtimeMs || 0)
    })
  }
  out.sort((a, b) => b.deletedAt - a.deletedAt)
  return out
}

/**
 * 移至 macOS 垃圾桶並記錄原路徑。
 * @param {string} full
 * @param {string} [dir]
 */
async function trash(full, dir = trashDir()) {
  try {
    fs.lstatSync(full)
  } catch {
    throw paths.fail('NOT_FOUND', '找不到這個檔案')
  }
  const base = path.basename(full)
  const before = new Set(await fsp.readdir(dir).catch(() => []))
  let trashed = false
  if (process.versions.electron) {
    try {
      const { shell } = require('electron')
      if (shell && typeof shell.trashItem === 'function') {
        await shell.trashItem(full)
        trashed = true
      }
    } catch { /* 退回手動搬進 ~/.Trash */ }
  }
  let storedName = base
  if (!trashed) {
    await fsp.mkdir(dir, { recursive: true })
    const ext = path.extname(base)
    const stem = ext ? base.slice(0, -ext.length) : base
    let dest = path.join(dir, storedName)
    let n = 2
    while (fs.existsSync(dest) && n <= 9999) {
      storedName = `${stem} (${n})${ext}`
      dest = path.join(dir, storedName)
      n += 1
    }
    try {
      await fsp.rename(full, dest)
    } catch (error) {
      // 系統丟不進去、又跟 ~/.Trash 不同磁碟：網路磁碟這類沒有垃圾桶的位置，交給畫面問要不要永久刪除
      if (error?.code === 'EXDEV') throw paths.fail('NO_RECYCLE', '這個位置沒有垃圾桶，只能永久刪除')
      throw await deleteError(full, error)
    }
  } else {
    // Electron trashItem 可能因撞名而加上時間戳後綴；比對前後差異找回實際檔名
    const after = await fsp.readdir(dir).catch(() => [])
    const added = after.find((name) => !before.has(name) && !SKIP_NAMES.has(name))
    if (added) storedName = added
  }
  const meta = await readMeta(dir)
  meta[storedName] = { originalPath: full, deletedAt: Date.now() }
  await writeMeta(meta, dir)
}

/**
 * 從垃圾桶還原項目。
 * @param {unknown} recycleKey
 * @param {string} [dir]
 */
async function restore(recycleKey, dir = trashDir()) {
  const loc = parseKey(recycleKey, dir)
  if (!fs.existsSync(loc.full)) throw paths.fail('NOT_FOUND', '找不到這個檔案')
  const meta = await readMeta(dir)
  const rec = meta[loc.name]
  const fallbackOrig = path.join(os.homedir() || '/', 'Desktop', loc.name)
  const destAbs = paths.resolveAbs(typeof rec?.originalPath === 'string' && rec.originalPath.startsWith('/') ? rec.originalPath : fallbackOrig)
  paths.assertCreatable(destAbs)
  const parent = path.dirname(destAbs)
  if (!fs.existsSync(parent)) {
    try { await fsp.mkdir(parent, { recursive: true }) } catch { throw paths.fail('RESTORE_FAILED', '還原失敗') }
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
  try {
    await paths.moveTree(loc.full, dest)
  } catch {
    throw paths.fail('RESTORE_FAILED', '還原失敗')
  }
  delete meta[loc.name]
  await writeMeta(meta, dir)
  return { path: dest }
}

/**
 * 永久刪除單一垃圾桶項目。
 * @param {unknown} recycleKey
 * @param {string} [dir]
 */
async function purge(recycleKey, dir = trashDir()) {
  const loc = parseKey(recycleKey, dir)
  try {
    await paths.removeLinkOrTree(loc.full)
  } catch (error) {
    if (!error || error.code !== 'NOT_FOUND') throw await deleteError(loc.full, error)
  }
  const meta = await readMeta(dir)
  if (Object.hasOwn(meta, loc.name)) {
    delete meta[loc.name]
    await writeMeta(meta, dir)
  }
  return { path: loc.full, permanent: true }
}

/**
 * 清空垃圾桶。
 * @param {string} [dir]
 */
async function empty(dir = trashDir()) {
  const names = await readTrash(dir)
  let count = 0
  for (const name of names) {
    if (SKIP_NAMES.has(name)) continue
    try {
      await paths.removeLinkOrTree(path.join(dir, name))
      count += 1
    } catch { /* 略過刪不掉的單筆 */ }
  }
  await writeMeta({}, dir)
  return { count }
}

module.exports = {
  trashDir,
  keyOf,
  parseKey,
  list,
  trash,
  restore,
  purge,
  empty
}
