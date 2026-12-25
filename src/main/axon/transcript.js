'use strict'

const fs = require('fs/promises')
const path = require('path')
const { TURN_ENTRY, itemsOf, mergeItem, turnItem, digestItem } = require('./items')

/** 從檔尾一次往前讀這麼多；「日常」是不換的長對話，整份讀會越來越慢 */
const CHUNK = 1024 * 1024
const PAGE_ITEMS = 60

/** 那段對話目前的紀錄檔（Pi 一段對話一個資料夾，最新的那份） */
async function currentFile(dir) {
  const names = (await fs.readdir(dir).catch(() => [])).filter((name) => name.endsWith('.jsonl')).sort()
  return names.length ? path.join(dir, names.at(-1)) : ''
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

/**
 * 讀最後一頁，或 `before`（檔案位置）之前的一頁。切在使用者說話的地方，一問一答不會被拆開。
 * @param {string} dir @param {number} [before]
 * @returns {Promise<{ items: object[], before: number }>} before＝還有更早的就給位置，沒有就 0
 */
async function readPage(dir, before = 0) {
  const file = await currentFile(dir)
  if (!file) return { items: [], before: 0 }
  const handle = await fs.open(file, 'r')
  try {
    const end = before || (await handle.stat()).size
    let start = end
    let buffer = Buffer.alloc(0)
    for (;;) {
      const from = Math.max(0, start - CHUNK)
      const piece = Buffer.alloc(start - from)
      await handle.read(piece, 0, piece.length, from)
      buffer = Buffer.concat([piece, buffer])
      start = from
      const page = cut(buffer, start)
      if (page || start === 0) return page || { items: toItems(buffer.toString('utf8').split('\n')), before: 0 }
    }
  } finally {
    await handle.close()
  }
}

/** 夠一頁就從最近的「使用者說話」切開；不夠回 null 讓外面再往前讀 */
function cut(buffer, start) {
  const lines = []
  let at = start === 0 ? 0 : buffer.indexOf(10) + 1
  if (start !== 0 && at === 0) return null
  while (at < buffer.length) {
    const next = buffer.indexOf(10, at)
    const stop = next < 0 ? buffer.length : next
    lines.push({ at, text: buffer.toString('utf8', at, stop) })
    at = stop + 1
  }
  const turns = lines.filter((line) => /^\{"type":"message".{0,200}?"message":\{"role":"user"/.test(line.text))
  for (const turn of turns.reverse()) {
    const items = toItems(lines.filter((line) => line.at >= turn.at).map((line) => line.text))
    if (items.length >= PAGE_ITEMS) return { items, before: start + turn.at }
  }
  return null
}

module.exports = { readPage }
