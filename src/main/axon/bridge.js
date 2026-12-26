'use strict'

const fs = require('fs/promises')
const path = require('path')
const { searchHistory } = require('./history')
const { DAILY, MAIN_TITLE } = require('./library')
const { createMemory } = require('./memory')
const { readPage } = require('./transcript')

/**
 * 主對話與所有頻道的全面雙向感知與協作橋接：
 * - 每個對話（主對話與各頻道）有獨立的工作紀錄檔 `<sessionDir>/memory.md` 與實體資料夾
 * - 主對話與所有頻道皆可互相感知名稱、分類、實際路徑、即時狀態、工作紀錄、對話內容與資料夾檔案
 * - 主對話與各頻道皆可透過 send_to_channel 互相發送訊息／派送任務，並以 hop 上限防止無窮轉發迴圈
 */

const MAX_DIR_ENTRIES = 40
const RECENT_TURNS = 6
const TURN_TEXT_LIMIT = 600
const PREVIEW_LIMIT = 180
const MAX_HOPS = 2

const cleanName = (raw) => String(raw || '').replace(/^#\s*/, '').trim().toLowerCase()
const IS_MAIN_QUERY = (raw) => {
  const s = cleanName(raw)
  return s === DAILY || s === 'main' || s === cleanName(MAIN_TITLE)
}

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

function resolveTarget(channels, mainDir, query) {
  const raw = String(query || '').trim()
  if (!raw) return { error: '請提供目標名稱或 id（可填「主對話」或頻道名稱）。' }
  if (IS_MAIN_QUERY(raw)) return { target: { id: DAILY, name: MAIN_TITLE, dir: mainDir, isMain: true } }
  const byId = channels.find((row) => row.id === raw)
  if (byId) return { target: { ...byId, isMain: false } }
  const needle = cleanName(raw)
  const exact = channels.filter((row) => cleanName(row.name) === needle)
  if (exact.length === 1) return { target: { ...exact[0], isMain: false } }
  if (exact.length > 1) return { error: `有多個叫「${raw}」的頻道，請改用 id：${exact.map((r) => `${r.name} (${r.id})`).join('、')}` }
  const partial = channels.filter((row) => cleanName(row.name).includes(needle))
  if (partial.length === 1) return { target: { ...partial[0], isMain: false } }
  if (partial.length > 1) return { error: `找到多個相近頻道，請寫完整一點：${partial.map((r) => `# ${r.name}`).join('、')}` }
  const existing = [MAIN_TITLE, ...channels.map((r) => `# ${r.name}`)].join('、')
  return { error: `找不到「${raw}」。現有對話與頻道：${existing}` }
}

/**
 * @param {{
 *   library: any,
 *   mainDir: string,
 *   live: Map<string, Map<string, any>>,
 *   asks: Map<string, any>,
 *   dispatchToChannel: (targetId: string, message: string, meta: { from: string, hop: number }) => Promise<{ queued: boolean }>
 * }} deps
 */
function createBridge({ library, mainDir, live, asks, dispatchToChannel }) {
  /** @type {Map<string, ReturnType<typeof createMemory>>} */
  const notes = new Map()
  /** 追蹤每個對話目前這輪是不是來自跨頻道轉交的深度，防止互相無窮轉發 */
  const hops = new Map()

  function noteOf(id) {
    let mem = notes.get(id)
    if (!mem) {
      mem = createMemory(path.join(library.sessionDir(id), 'memory.md'))
      notes.set(id, mem)
    }
    return mem
  }

  const dropNote = (id) => { notes.delete(id); hops.delete(id) }
  const resetHop = (id) => { hops.delete(id) }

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

  async function labelOf(id) {
    if (id === DAILY) return MAIN_TITLE
    const { channels } = await library.read()
    const hit = channels.find((row) => row.id === id)
    return hit ? `# ${hit.name}` : '其他頻道'
  }

  async function listChannels(callerId) {
    const { categories, channels } = await library.read()
    const catMap = new Map(categories.map((cat) => [cat.id, cat.name]))
    const mainNote = (await noteOf(DAILY).read().catch(() => '')).replace(/\s+/g, ' ').trim()
    const mainMark = callerId === DAILY ? '｜目前位置' : ''
    const mainPreview = mainNote ? `\n  工作紀錄：${clip(mainNote, PREVIEW_LIMIT)}` : ''
    const rows = [
      `- ${MAIN_TITLE}（狀態：${statusOf(DAILY)}｜id: ${DAILY}${mainMark}）\n  實際路徑：${mainDir}${mainPreview}`
    ]
    const chRows = await Promise.all(channels.map(async (ch) => {
      const note = (await noteOf(ch.id).read().catch(() => '')).replace(/\s+/g, ' ').trim()
      const cat = catMap.get(ch.categoryId) || '未分類'
      const here = ch.id === callerId ? '｜目前位置' : ''
      const preview = note ? `\n  工作紀錄：${clip(note, PREVIEW_LIMIT)}` : ''
      return `- # ${ch.name}（分類：${cat}｜狀態：${statusOf(ch.id)}｜id: ${ch.id}${here}）\n  實際路徑：${ch.dir}${preview}`
    }))
    return [...rows, ...chRows].join('\n')
  }

  async function readChannel(callerId, { channel, query = '' } = {}) {
    const { channels } = await library.read()
    const found = resolveTarget(channels, mainDir, channel)
    if (found.error) return found.error
    if (found.target.id === callerId) return '這就是你目前所在的對話，直接檢視目前上下文或用 search_history 即可。'
    return inspect(found.target.id, query)
  }

  async function readMain(callerId, { query = '' } = {}) {
    return readChannel(callerId, { channel: DAILY, query })
  }

  async function sendToChannel(callerId, { channel, message } = {}) {
    const cleanMsg = String(message || '').trim()
    if (!cleanMsg) return '訊息內容不能是空的。'
    const { channels } = await library.read()
    const found = resolveTarget(channels, mainDir, channel)
    if (found.error) return found.error
    if (found.target.id === callerId) return '不能把訊息發給自己目前所在的這個對話。'
    const nextHop = (hops.get(callerId) || 0) + 1
    if (nextHop > MAX_HOPS) {
      return `已達連續跨頻道轉交次數上限（最多 ${MAX_HOPS} 層），為避免無窮互傳已擋下。請先在目前對話整理結果回報使用者。`
    }
    const from = await labelOf(callerId)
    hops.set(found.target.id, nextHop)
    const { queued } = await dispatchToChannel(found.target.id, cleanMsg, { from, hop: nextHop })
    const targetName = found.target.isMain ? MAIN_TITLE : `# ${found.target.name}`
    return `已把訊息送進「${targetName}」（實際路徑：${found.target.dir}；${queued ? '對方正在忙，已排入插話佇列' : '已開始處理'}）。稍後可用 read_channel 查看它的進度或結果。`
  }

  async function applyNote(callerId, args) {
    const mem = noteOf(callerId)
    const reply = await mem.apply(args)
    const text = await mem.read()
    return `${reply}\n目前本對話工作紀錄：\n${text || '（空的）'}`
  }

  return { noteOf, dropNote, resetHop, statusOf, listChannels, readChannel, readMain, sendToChannel, applyNote }
}

module.exports = { createBridge }
