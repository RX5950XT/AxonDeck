'use strict'

const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { itemsOf } = require('./items')

/** 在這段對話的完整紀錄裡找以前說過的話。重點整理後模型看不到原文，靠這個找回來。 */

const MOST = 6
const ASK_CHARS = 300
const REPLY_CHARS = 900
/** 查的字要對到這麼多才算 */
const ENOUGH = 0.4

/** 英數一個詞算一個，中文兩個字一組（不用斷詞） */
function termsOf(query) {
  const text = String(query || '').toLowerCase()
  const words = text.match(/[a-z0-9][a-z0-9_.-]*/g) || []
  const pairs = (text.match(/[\u3400-\u9fff\u3040-\u30ff]+/g) || [])
    .flatMap((run) => (run.length < 2 ? [run] : Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2))))
  return [...new Set([...words, ...pairs])]
}

/** 從第一個對到的字附近截一段 */
function around(text, terms, limit) {
  if (text.length <= limit) return text
  const lower = text.toLowerCase()
  const hits = terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0)
  const start = Math.max(0, Math.min(hits.length ? Math.min(...hits) - 80 : 0, text.length - limit))
  return `${start ? '…' : ''}${text.slice(start, start + limit)}${start + limit < text.length ? '…' : ''}`
}

/** 一次讀一行，把「使用者說一句、Axon 做完」收成一組 */
async function* turnsOf(file) {
  let turn = null
  for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    // 工具結果可能帶很大的圖，不用解開
    if (!line.startsWith('{"type":"message"') || /"role":"toolResult"/.test(line.slice(0, 300))) continue
    let message
    try { ({ message } = JSON.parse(line)) } catch { continue }
    for (const item of itemsOf(message)) {
      if (item.type === 'user') {
        if (turn) yield turn
        turn = { at: item.at, ask: [item.text, ...item.files].join('\n'), reply: '' }
      }
      if (turn && item.type === 'text') turn.reply += `${item.text}\n`
      if (turn && item.type === 'tool' && item.input.path) turn.reply += `（${item.name === 'read' ? '看' : '寫'}檔案 ${item.input.path}）\n`
    }
  }
  if (turn) yield turn
}

/**
 * @param {string} dir 那段對話的紀錄資料夾 @param {string} query
 * @returns {Promise<Array<{ at: number, ask: string, reply: string }>>} 最像的在前，一樣像就新的在前
 */
async function searchHistory(dir, query) {
  const terms = termsOf(query)
  if (!terms.length) return []
  let best = []
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.jsonl'))) {
    for await (const turn of turnsOf(path.join(dir, name))) {
      const text = `${turn.ask}\n${turn.reply}`.toLowerCase()
      const score = terms.filter((term) => text.includes(term)).length / terms.length
      if (score < ENOUGH) continue
      best = [...best, { ...turn, score }].sort((a, b) => b.score - a.score || b.at - a.at).slice(0, MOST)
    }
  }
  return best.map(({ at, ask, reply }) => ({ at, ask: around(ask, terms, ASK_CHARS), reply: around(reply.trim(), terms, REPLY_CHARS) }))
}

module.exports = { searchHistory }
