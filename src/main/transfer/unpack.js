'use strict'

/** 匯入的前半（在 worker 裡跑）：解密、解壓到暫存區、把路徑換成這台的。真正換上去是下次啟動時的 apply.js。 */

const path = require('path')
const { pipeline } = require('stream')
const fs = require('../raw-fs')
const fsp = fs.promises
const { ITEMS, accepts, cleanPath, pick } = require('./catalog')
const { HEAD_BYTES, createReader, damaged } = require('./container')
const { createMapper, remapFile, renameClaudeProjects, wanted } = require('./remap')
const { fail } = require('../user-error')

const MAX_JSON = 256 * 1024 * 1024
/** 解開後至少還要留這麼多空間 */
const SPARE_BYTES = 512 * 1024 * 1024

/** 從一段一段的資料裡讀固定長度 */
function byteReader(stream) {
  const source = stream[Symbol.asyncIterator]()
  let held = []
  let size = 0
  async function read(want) {
    while (size < want) {
      const { value, done } = await source.next()
      if (done) throw damaged()
      held.push(value)
      size += value.length
    }
    const all = held.length === 1 ? held[0] : Buffer.concat(held)
    held = all.length > want ? [all.subarray(want)] : []
    size -= want
    return all.subarray(0, want)
  }
  /** 正常的檔案到這裡剛好讀完；沒讀到最後一塊的話，解密那層會在這裡丟錯 */
  const finish = async () => { if (size || !(await source.next()).done) throw damaged() }
  return { read, finish }
}

async function open(file, password) {
  const handle = await fsp.open(file, 'r')
  const head = Buffer.alloc(HEAD_BYTES)
  const { bytesRead } = await handle.read(head, 0, HEAD_BYTES, 0).finally(() => handle.close())
  const steps = await createReader(password, head.subarray(0, bytesRead))
  const source = fs.createReadStream(file, { start: HEAD_BYTES, highWaterMark: 1024 * 1024 })
  // 錯誤會從最後一段讀出來時丟，這裡不用再處理一次
  const stream = /** @type {import('stream').Duplex} */ (pipeline([source, ...steps], () => {}))
  return { stream, source, ...byteReader(stream) }
}

const sizeOf = async (input, max) => {
  const size = (await input.read(4)).readUInt32BE(0)
  if (size > max) throw damaged()
  return size
}

async function headOf(input) {
  const raw = await input.read(await sizeOf(input, 4 * 1024 * 1024))
  try { return JSON.parse(raw.toString('utf8')) } catch { throw damaged() }
}

async function* bodyOf(input) {
  for (;;) {
    const size = await sizeOf(input, 16 * 1024 * 1024)
    if (!size) return
    yield await input.read(size)
  }
}

async function whole(input) {
  const parts = []
  let size = 0
  for await (const data of bodyOf(input)) {
    size += data.length
    if (size > MAX_JSON) throw damaged()
    parts.push(data)
  }
  return Buffer.concat(parts)
}

async function manifestOf(input) {
  const head = await headOf(input)
  if (head.type !== 'manifest' || !Array.isArray(head.items)) throw damaged()
  await whole(input)
  return head
}

/** 只讀最前面的說明：從哪台來、裡面有什麼 */
async function inspect({ file, password }) {
  const input = await open(file, password)
  try {
    const { createdAt, version, platform, host, items } = await manifestOf(input)
    const known = new Map(ITEMS.map((item) => [item.id, item]))
    return {
      createdAt, version, platform, host,
      items: items.filter((row) => known.has(row.id)).map((row) => {
        const item = known.get(row.id)
        return { id: item.id, title: item.title, note: item.note || '', always: Boolean(item.always), files: Number(row.files) || 0, bytes: Number(row.bytes) || 0 }
      })
    }
  } finally { input.stream.destroy(); input.source.destroy() }
}

async function writeFile(target, input, mtime, onBytes) {
  await fsp.mkdir(path.dirname(target), { recursive: true })
  const out = await fsp.open(target, 'w', 0o600)
  try {
    for await (const data of bodyOf(input)) { await out.writeFile(data); onBytes(data.length) }
    // 對話清單是照檔案時間排的
    if (Number.isFinite(mtime) && mtime > 0) await out.utimes(new Date(), new Date(mtime))
  } finally { await out.close() }
}

async function drain(input) { for await (const _data of bodyOf(input)) { /* 沒勾的不寫，但要讀過去 */ } }

const LATE_OF = { relay: 'settings', cookies: 'web', claude: 'cli', antigravity: 'cli' }
const lateFor = (raw, chosen) => Object.fromEntries(Object.entries(JSON.parse(raw.toString('utf8'))).filter(([key]) => chosen.has(LATE_OF[key])))

/** Mac 的 Claude Code 登入在鑰匙圈、沒有檔案；別的系統讀的是檔案，補一份給它 */
async function claudeFile(stage, creds) {
  const file = path.join(stage, 'home', '.claude', '.credentials.json')
  if (!creds || fs.existsSync(file)) return
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, JSON.stringify(creds), { mode: 0o600 })
}

async function checkSpace(stage, bytes) {
  const { bavail, bsize } = await fsp.statfs(stage)
  if (bavail * bsize < bytes + SPARE_BYTES) throw fail('NO_SPACE', '這台電腦的空間不夠，少勾幾項或清出空間再試')
}

/**
 * @param {{ file: string, password: string, ids: string[], stage: string, roots: { home: string, userData: string, documents: string } }} job
 * @param {(state: { done: number, total: number }) => void} report
 */
async function unpack({ file, password, ids, stage, roots }, report) {
  const input = await open(file, password)
  try {
    const about = await manifestOf(input)
    const chosen = new Set(pick(ids).map((item) => item.id))
    const total = about.items.filter((row) => chosen.has(row.id)).reduce((sum, row) => sum + (Number(row.bytes) || 0), 0)
    await fsp.mkdir(stage, { recursive: true, mode: 0o700 })
    await checkSpace(stage, total)
    const links = []
    const remaps = []
    let late = {}
    let done = 0
    let files = 0
    const onBytes = (bytes) => { done += bytes; report({ done: Math.min(done, total), total }) }
    for (;;) {
      const head = await headOf(input)
      if (head.type === 'end') { await drain(input); break }
      if (head.type === 'late') { late = lateFor(await whole(input), chosen); continue }
      if (!chosen.has(head.item) || !accepts(head.item, head.root, head.path)) { await drain(input); continue }
      if (head.type === 'link') {
        await drain(input)
        if (roots[head.to?.root] && cleanPath(head.to.path)) links.push({ root: head.root, path: head.path, to: head.to })
        continue
      }
      await writeFile(path.join(stage, head.root, head.path), input, head.mtime, onBytes)
      if (wanted(head.root, head.path)) remaps.push(head)
      files += 1
    }
    await input.finish()
    await claudeFile(stage, late.claude)
    const map = createMapper(about.roots || {}, roots)
    for (const row of remaps) await remapFile(path.join(stage, row.root, row.path), row.path, row.root, map)
    if (about.roots?.home) await renameClaudeProjects(stage, about.roots, roots)
    // 最後才寫：有這個檔才代表整份都解完、驗過了
    await fsp.writeFile(path.join(stage, 'ready.json'), JSON.stringify({ from: about.host, createdAt: about.createdAt, files, links, late }), { mode: 0o600 })
    return { files }
  } finally { input.stream.destroy(); input.source.destroy() }
}

module.exports = { inspect, unpack }
