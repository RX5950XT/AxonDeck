'use strict'

const fs = require('fs/promises')
const path = require('path')
const { searchHistory } = require('./history')
const { DAILY, MAIN_TITLE } = require('./library')
const { createMemory } = require('./memory')
const { readPage } = require('./transcript')

/**
 * 主對話 ↔ 頻道的雙向感知橋接（星狀拓撲）：
 * - 每個對話（主對話與各頻道）有獨立的工作紀錄檔 `<sessionDir>/memory.md`
 * - 主對話可列出全部頻道、讀取任意頻道內容、並直接送訊息到頻道
 * - 頻道可讀取主對話，但不可跨讀其他頻道
 */

const MAX_DIR_ENTRIES = 40
const RECENT_TURNS = 6
const TURN_TEXT_LIMIT = 600
const PREVIEW_LIMIT = 180

const cleanName = (raw) => String(raw || '').replace(/^#\s*/, '').trim().toLowerCase()

function clip(text, limit = TURN_TEXT_LIMIT) {
  const s = String(text || '').trim()
  return s.length <= limit ? s : `${s.slice(0, limit)}…（略 ${s.length - limit} 字）`
}

async function listDirPreview(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    const sorted = entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    const shown = sorted.slice(0, MAX_DIR_ENTRIES).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    const more = sorted.length > MAX_DIR_ENTRIES ? `（其餘 ${sorted.length - MAX_DIR_ENTRIES} 項省略）` : ''
    return shown.length ? `${shown.join('、')}${more}` : '（資料夾是空的）'
  } catch {
    return '（尚未建立或無法讀取）'
  }
}

function summarizeItems(items) {
  const turns = []
  let current = null
  for (const item of items) {
    if (item.type === 'user') {
      if (current) turns.push(current)
      current = { ask: [item.from ? `[來自${item.from}]` : '', item.text].filter(Boolean).join(' '), reply: '' }
    } else if (item.type === 'text' && current) {
      current.reply += `${item.text}\n`
    } else if (item.type === 'tool' && item.files?.length && current) {
      current.reply += `（交付檔案：${item.files.map((f) => path.basename(f.path || f)).join('、')}）\n`
    }
  }
  if (current) turns.push(current)
  return turns.slice(-RECENT_TURNS)
}

function resolveChannel(channels, query) {
  const raw = String(query || '').trim()
  if (!raw) return { error: '請提供頻道名稱或 id。' }
  const byId = channels.find((row) => row.id === raw)
  if (byId) return { channel: byId }
  const needle = cleanName(raw)
  const exact = channels.filter((row) => cleanName(row.name) === needle)
  if (exact.length === 1) return { channel: exact[0] }
  if (exact.length > 1) return { error: `有多個叫「${raw}」的頻道，請改用 id：${exact.map((r) => `${r.name} (${r.id})`).join('、')}` }
  const partial = channels.filter((row) => cleanName(row.name).includes(needle))
  if (partial.length === 1) return { channel: partial[0] }
  if (partial.length > 1) return { error: `找到多個相近頻道，請寫完整一點：${partial.map((r) => `# ${r.name}`).join('、')}` }
  return { error: `找不到頻道「${raw}」。現有頻道：${channels.map((r) => `# ${r.name}`).join('、') || '（無）'}` }
}

/**
 * @param {{
 *   library: any,
 *   live: Map<string, Map<string, any>>,
 *   asks: Map<string, any>,
 *   dispatchToChannel: (channelId: string, message: string) => Promise<{ queued: boolean }>
 * }} deps
 */
function createBridge({ library, live, asks, dispatchToChannel }) {
  /** @type {Map<string, ReturnType<typeof createMemory>>} */
  const notes = new Map()

  function noteOf(id) {
    let mem = notes.get(id)
    if (!mem) {
      mem = createMemory(path.join(library.sessionDir(id), 'memory.md'))
      notes.set(id, mem)
    }
    return mem
  }

  const dropNote = (id) => { notes.delete(id) }

  function statusOf(id) {
    if ([...asks.values()].some((ask) => ask.threadId === id)) return '等你回答'
    if (live.has(id)) return '做事中'
    return '閒置'
  }

  async function inspect(targetId, query = '') {
    const info = await library.find(targetId)
    const dir = library.sessionDir(targetId)
    const [noteText, filesText] = await Promise.all([
      noteOf(targetId).forPrompt(),
      listDirPreview(info.cwd)
    ])
    const lines = [
      `對象：${targetId === DAILY ? MAIN_TITLE : `# ${info.name}`}（id: ${targetId}）`,
      `目前狀態：${statusOf(targetId)}`,
      `工作資料夾：${info.cwd}`,
      `資料夾內容：${filesText}`,
      '',
      '【工作紀錄／記憶】',
      noteText || '（還沒有紀錄）',
      ''
    ]
    const trimmedQuery = String(query || '').trim()
    if (trimmedQuery) {
      const hits = await searchHistory(dir, trimmedQuery).catch(() => [])
      lines.push(`【歷史搜尋：${trimmedQuery}】`)
      if (!hits.length) lines.push('（找不到相符紀錄）')
      else {
        for (const hit of hits) {
          lines.push(`- ${new Date(hit.at).toLocaleString('zh-TW', { hour12: false })}｜問：${clip(hit.ask, 220)}｜答：${clip(hit.reply || '（尚無回覆）', 450)}`)
        }
      }
    } else {
      const page = await readPage(dir).catch(() => ({ items: [] }))
      const merged = new Map(page.items.map((item) => [item.key, item]))
      for (const item of live.get(targetId)?.values() || []) merged.set(item.key, { ...merged.get(item.key), ...item })
      const turns = summarizeItems([...merged.values()])
      lines.push('【近期對話】')
      if (!turns.length) lines.push('（目前沒有對話紀錄）')
      else {
        turns.forEach((turn, index) => {
          lines.push(`[${index + 1}] 問：${clip(turn.ask, 260)}`)
          lines.push(`    答：${clip(turn.reply || '（處理中或無文字回覆）', TURN_TEXT_LIMIT)}`)
        })
      }
    }
    return lines.join('\n')
  }

  async function listChannels(callerId) {
    if (callerId !== DAILY) return '只有主對話可以查看所有頻道清單。'
    const { categories, channels } = await library.read()
    if (!channels.length) return '目前還沒有建立任何頻道。'
    const catMap = new Map(categories.map((cat) => [cat.id, cat.name]))
    const rows = await Promise.all(channels.map(async (ch) => {
      const note = (await noteOf(ch.id).read().catch(() => '')).replace(/\s+/g, ' ').trim()
      const cat = catMap.get(ch.categoryId) || '未分類'
      const preview = note ? `\n  工作紀錄：${clip(note, PREVIEW_LIMIT)}` : ''
      return `- # ${ch.name}（分類：${cat}｜狀態：${statusOf(ch.id)}｜id: ${ch.id}）\n  資料夾：${ch.dir}${preview}`
    }))
    return rows.join('\n')
  }

  async function readChannel(callerId, { channel, query = '' } = {}) {
    if (callerId !== DAILY) return '頻道之間彼此隔離，不能讀取其他頻道；若要看主對話請用 read_main。'
    const { channels } = await library.read()
    const found = resolveChannel(channels, channel)
    if (found.error) return found.error
    return inspect(found.channel.id, query)
  }

  async function readMain(callerId, { query = '' } = {}) {
    if (callerId === DAILY) return '你目前就在主對話裡。'
    return inspect(DAILY, query)
  }

  async function sendToChannel(callerId, { channel, message } = {}) {
    if (callerId !== DAILY) return '只有主對話可以直接往頻道送訊息。'
    const cleanMsg = String(message || '').trim()
    if (!cleanMsg) return '訊息內容不能是空的。'
    const { channels } = await library.read()
    const found = resolveChannel(channels, channel)
    if (found.error) return found.error
    const { queued } = await dispatchToChannel(found.channel.id, cleanMsg)
    return `已把訊息送進頻道「# ${found.channel.name}」（${queued ? '對方正在忙，已排入插話佇列' : '已開始處理'}）。稍後可用 read_channel 查看它的進度或結果。`
  }

  async function applyNote(callerId, args) {
    const mem = noteOf(callerId)
    const reply = await mem.apply(args)
    const text = await mem.read()
    return `${reply}\n目前本對話工作紀錄：\n${text || '（空的）'}`
  }

  return { noteOf, dropNote, statusOf, listChannels, readChannel, readMain, sendToChannel, applyNote }
}

module.exports = { createBridge }
