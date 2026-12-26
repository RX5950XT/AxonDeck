'use strict'

const crypto = require('crypto')
const fs = require('fs/promises')
const path = require('path')
const { TURN_ENTRY, itemsOf, mergeItem, turnItem, digestItem } = require('./items')

/** 從檔尾一次往前讀這麼多；主對話與頻道是不換的長對話，且換資料夾時可能有多份 .jsonl，這裡跨檔無縫分頁讀完 */
const CHUNK = 1024 * 1024
const PAGE_ITEMS = 60

/** 列出該對話全部 .jsonl 檔與各自在虛擬連續位元組軸上的區間 [offset, end) */
async function listFiles(dir) {
  const names = (await fs.readdir(dir).catch(() => [])).filter((name) => name.endsWith('.jsonl')).sort()
  const files = []
  let offset = 0
  for (const name of names) {
    const file = path.join(dir, name)
    const size = await fs.stat(file).then((s) => s.size).catch(() => 0)
    if (!size) continue
    files.push({ file, offset, size, end: offset + size })
    offset += size
  }
  return { files, total: offset }
}

function toItems(lines) {
  const map = new Map()
  for (const line of lines) {
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (entry.type === 'message') itemsOf(entry.message).forEach((item) => mergeItem(map, item))
    if (entry.type === 'custom' && entry.customType === TURN_ENTRY) mergeItem(map, turnItem(entry.data))
    if (entry.type === 'compaction') mergeItem(map, digestItem(entry))
  }
  // 名字在更前面那一頁的工具結果，單獨看沒有意義
  return [...map.values()].filter((item) => item.type !== 'tool' || item.name)
    .map((item) => (item.state === 'running' ? { ...item, state: 'stopped' } : item))
}

/** 切出 buffer 裡的每一行與其相對於 buffer 起點的偏移；start > 0 時丟掉最前面可能被截斷的半行 */
function splitLines(buffer, start) {
  const lines = []
  let at = start === 0 ? 0 : buffer.indexOf(10) + 1
  if (start !== 0 && at === 0) return null
  while (at < buffer.length) {
    const next = buffer.indexOf(10, at)
    const stop = next < 0 ? buffer.length : next
    lines.push({ at, text: buffer.toString('utf8', at, stop) })
    at = stop + 1
  }
  return lines
}

/**
 * 在單一檔案中，從 localEnd 往前找至少 `need` 個項目（切在使用者說話的地方）。
 * 找滿就回 `{ items, before: file.offset + cutOffset, done: true }`；
 * 讀完整份檔仍不足 `need` 就回 `{ items, before: file.offset, done: false }` 讓呼叫端接著往前一份檔補。
 */
async function readFromFile(entry, localEnd, need) {
  const handle = await fs.open(entry.file, 'r')
  try {
    let start = Math.min(entry.size, localEnd)
    let buffer = Buffer.alloc(0)
    for (;;) {
      const from = Math.max(0, start - CHUNK)
      const piece = Buffer.alloc(start - from)
      await handle.read(piece, 0, piece.length, from)
      buffer = Buffer.concat([piece, buffer])
      start = from
      const lines = splitLines(buffer, start)
      if (lines) {
        const turns = lines.filter((line) => /^\{"type":"message".{0,200}?"message":\{"role":"user"/.test(line.text))
        for (const turn of turns.reverse()) {
          const items = toItems(lines.filter((line) => line.at >= turn.at).map((line) => line.text))
          if (items.length >= need) {
            return { items, before: entry.offset + start + turn.at, done: true }
          }
        }
      }
      if (start === 0) {
        const allLines = lines ? lines.map((l) => l.text) : buffer.toString('utf8').split('\n')
        return { items: toItems(allLines), before: entry.offset, done: false }
      }
    }
  } finally {
    await handle.close()
  }
}

/**
 * 讀最後一頁，或 `before`（跨檔虛擬位元組位置）之前的一頁。切在使用者說話的地方，一問一答不會被拆開。
 * @param {string} dir @param {number} [before]
 * @returns {Promise<{ items: object[], before: number }>} before＝還有更早的就給位置，沒有就 0
 */
async function readPage(dir, before = 0) {
  const { files, total } = await listFiles(dir)
  if (!files.length) return { items: [], before: 0 }
  let cursor = before > 0 ? Math.min(before, total) : total
  if (cursor <= 0) return { items: [], before: 0 }

  let collected = []
  let nextBefore = 0
  while (cursor > 0 && collected.length < PAGE_ITEMS) {
    const entry = files.findLast((f) => f.offset < cursor)
    if (!entry) break
    const need = PAGE_ITEMS - collected.length
    const part = await readFromFile(entry, cursor - entry.offset, need)
    const seen = new Set(collected.map((item) => item.key))
    collected = [...part.items.filter((item) => !seen.has(item.key)), ...collected]
    nextBefore = part.before
    if (part.done || part.before <= 0) break
    cursor = part.before
  }
  return { items: collected, before: nextBefore }
}

/**
 * 代理程序還沒開時，把語音逐字稿直接照 Pi v3 格式寫進最新 .jsonl，維持 parentId 鏈完整。
 * 下次 Pi 啟動 `SessionManager.continueRecent` 會直接讀到這些對話內容。
 */
async function appendMessage(dir, cwd, { role, text, timestamp, modelId }) {
  const clean = String(text || '').trim()
  if (!clean) return
  await fs.mkdir(dir, { recursive: true })
  const ts = Number(timestamp) || Date.now()
  const iso = new Date(ts).toISOString()
  const names = (await fs.readdir(dir).catch(() => [])).filter((name) => name.endsWith('.jsonl')).sort()
  let file = names.length ? path.join(dir, names.at(-1)) : ''
  let parentId = null

  if (file) {
    const tail = await fs.readFile(file, 'utf8').catch(() => '')
    const lines = tail.split('\n').filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i])
        if (parsed?.id && parsed.type !== 'session') { parentId = parsed.id; break }
      } catch { /* 略過損壞行 */ }
    }
  } else {
    const sid = crypto.randomUUID()
    const stamp = iso.replace(/[:.]/g, '-')
    file = path.join(dir, `${stamp}_${sid}.jsonl`)
    const header = { type: 'session', version: 3, id: sid, timestamp: iso, cwd: String(cwd || '') }
    await fs.writeFile(file, `${JSON.stringify(header)}\n`, 'utf8')
  }

  const message = role === 'user'
    ? { role: 'user', content: [{ type: 'text', text: clean }], timestamp: ts }
    : {
        role: 'assistant',
        content: [{ type: 'text', text: clean }],
        api: 'openai-completions',
        provider: 'axon-voice',
        model: String(modelId || 'realtime'),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: ts
      }
  const entry = { type: 'message', id: crypto.randomBytes(4).toString('hex'), parentId, timestamp: iso, message }
  await fs.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
}

module.exports = { readPage, appendMessage }
