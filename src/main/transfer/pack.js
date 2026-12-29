'use strict'

/** 匯出（在 worker 裡跑）：盤點大小、逐檔讀出來送進加密壓縮檔。格式見 container.js。 */

const path = require('path')
const { pipeline } = require('stream/promises')
const { Readable } = require('stream')
const fs = require('../raw-fs')
const fsp = fs.promises
const { ITEMS, cleanPath, covers, pick } = require('./catalog')
const { createWriter } = require('./container')

const READ = { highWaterMark: 1024 * 1024 }
/** 別的程式正在用的鎖、暫存，搬過去沒有用。資料庫的 -wal 由 `snapshot` 併進去 */
const JUNK = /(?:-wal|-shm|-journal|\.tmp|\.crdownload)$|^(?:LOCK|lockfile|\.DS_Store|Thumbs\.db)$/
const SQLITE = /\.(?:db|sqlite|sqlite3)$/

const statOf = (file) => fsp.stat(file).catch(() => null)
const posix = (file) => file.split(path.sep).join('/')

/** 連結指到哪個根目錄底下的哪裡；指到外面的不搬 */
function linkTarget(roots, target) {
  for (const root of ['userData', 'documents', 'home']) {
    const rel = path.relative(roots[root], target)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return { root, path: posix(rel) }
  }
  return null
}

/** 一個來源底下所有要搬的東西 @returns {AsyncGenerator<{ root: string, path: string, file: string, size: number, mtime: number, link?: any }>} */
async function* walk(roots, source, rel = source.path) {
  const file = path.join(roots[source.root], rel)
  const info = await fsp.lstat(file).catch(() => null)
  if (!info || !covers(source, rel) || !cleanPath(rel)) return
  if (info.isSymbolicLink() && rel !== source.path) {
    const real = await statOf(file)
    if (real?.isFile()) yield { root: source.root, path: rel, file, size: real.size, mtime: real.mtimeMs }
    else if (real) {
      const link = linkTarget(roots, path.resolve(path.dirname(file), await fsp.readlink(file)))
      if (link) yield { root: source.root, path: rel, file, size: 0, mtime: 0, link }
    }
    return
  }
  const real = info.isSymbolicLink() ? await statOf(file) : info
  if (real?.isFile()) {
    const name = path.basename(rel)
    if (!JUNK.test(name) && !(name.endsWith('.lock') && !real.size)) yield { root: source.root, path: rel, file, size: real.size, mtime: real.mtimeMs }
  } else if (real?.isDirectory()) {
    const names = await fsp.readdir(file).catch(() => [])
    for (const name of names) yield* walk(roots, source, `${rel}/${name}`)
  }
}

async function* itemFiles(roots, item) {
  for (const source of item.sources) yield* walk(roots, source)
}

async function measure(roots, item) {
  let files = 0
  let bytes = 0
  for await (const row of itemFiles(roots, item)) {
    files += 1
    bytes += row.size
    if (SQLITE.test(row.path)) bytes += (await statOf(`${row.file}-wal`))?.size || 0
  }
  return { id: item.id, title: item.title, note: item.note || '', always: Boolean(item.always), files, bytes }
}

/** 各項有多少東西 */
const scan = ({ roots }) => Promise.all(ITEMS.map((item) => measure(roots, item)))

/** 還在寫的 SQLite 要先併成完整的一份，直接抄會少掉最近的資料 */
async function snapshot(file, tmpDir, index) {
  if (!(await statOf(`${file}-wal`))?.size) return ''
  const { DatabaseSync, backup } = require('node:sqlite')
  const copy = path.join(tmpDir, `${index}.db`)
  const db = new DatabaseSync(file, { readOnly: true })
  try { await backup(db, copy, { rate: 5000 }) } finally { db.close() }
  return copy
}

const sized = (data) => { const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return size }
function* headOf(entry) {
  const json = Buffer.from(JSON.stringify(entry))
  yield sized(json)
  yield json
}
const END = Buffer.alloc(4)

async function* bodyOf(file, onBytes) {
  for await (const data of fs.createReadStream(file, READ)) {
    yield sized(data)
    yield data
    onBytes(data.length)
  }
}

/** 打不開的檔案跳過並記下來，不要為了一個檔讓整份匯出失敗；讀到一半才壞的就真的要停 */
async function readable(file) {
  try { await (await fsp.open(file, 'r')).close(); return true } catch { return false }
}

async function* contents({ roots, ids, late, about, tmpDir }, report) {
  const items = pick(ids)
  const sizes = await Promise.all(items.map((item) => measure(roots, item)))
  const total = sizes.reduce((sum, row) => sum + row.bytes, 0)
  yield* headOf({ type: 'manifest', ...about, items: sizes })
  yield END
  yield* headOf({ type: 'late' })
  const lateData = Buffer.from(JSON.stringify(late))
  yield sized(lateData)
  yield lateData
  yield END
  let done = 0
  let files = 0
  const skipped = []
  const onBytes = (bytes) => { done += bytes; report({ done, total }) }
  for (const item of items) {
    for await (const row of itemFiles(roots, item)) {
      if (row.link) {
        yield* headOf({ type: 'link', item: item.id, root: row.root, path: row.path, to: row.link })
        yield END
        continue
      }
      const copy = SQLITE.test(row.path) ? await snapshot(row.file, tmpDir, files).catch(() => '') : ''
      if (!copy && !await readable(row.file)) { skipped.push(row.path); continue }
      yield* headOf({ type: 'file', item: item.id, root: row.root, path: row.path, mtime: row.mtime })
      yield* bodyOf(copy || row.file, onBytes)
      yield END
      files += 1
      if (copy) await fsp.unlink(copy).catch(() => {})
    }
  }
  yield* headOf({ type: 'end', files })
  yield END
  report({ done: total, total, files, skipped })
}

/** 先寫 `.part`，全部成功才改成正式檔名。`tmpDir` 由 service.js 建立與清掉（中途取消時這裡來不及收） */
async function pack(job, onProgress) {
  const { head, streams } = await createWriter(job.password)
  const part = `${job.file}.part`
  let last = {}
  const report = (state) => { last = { ...last, ...state }; onProgress(last) }
  try {
    const out = fs.createWriteStream(part, { mode: 0o600 })
    out.write(head)
    await pipeline(Readable.from(contents(job, report), { objectMode: false }), ...streams, out)
    await fsp.rename(part, job.file)
    return { file: job.file, bytes: (await fsp.stat(job.file)).size, files: last.files, skipped: last.skipped }
  } catch (error) {
    await fsp.unlink(part).catch(() => {})
    throw error
  }
}

module.exports = { pack, scan }
