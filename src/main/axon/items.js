'use strict'

/**
 * 把 Pi 的訊息換成畫面用的一條一條項目。即時（host）與讀舊紀錄（service）共用，
 * 同一則訊息兩邊算出來的 `key` 一樣，重疊時直接蓋過去，不會出現兩次。
 */

/** 工具結果送到畫面上的字數上限；完整內容在紀錄檔裡 */
const OUTPUT_CHARS = 6000
const QUOTES_OPEN = '<引用追問>'
const QUOTES_CLOSE = '</引用追問>'
const FILES_OPEN = '<附加檔案>'
const FILES_CLOSE = '</附加檔案>'
/** 使用者貼的圖叫什麼名字：模型要在上面標位置、拿去改時用 */
const IMAGES_RE = /\n*<附加圖片>[^<]*<\/附加圖片>\s*$/
const FROM_RE = /\n*<來源>([^<]*)<\/來源>\s*$/
const TIME_RE = /\n*<現在時間>[^<]*<\/現在時間>\s*$/
/** 排程自動送出的：使用者不一定在電腦前 */
const SCHEDULE_RE = /\n*<排程>([^<]*)<\/排程>\s*$/
/** 語音前端轉交的補充脈絡（讓背景助手知道正在通話與語音剛看的螢幕，畫面上隱藏） */
const VOICE_CTX_RE = /\n*<語音交辦>([^<]*)<\/語音交辦>\s*$/
/** 使用者是拿手機講的（哪一支），畫面上隱藏 */
const PHONE_RE = /\n*<手機>[^<]*<\/手機>\s*$/

/** 使用者打的字後面接上引用追問、附加檔案的路徑、來源、哪個排程與現在時間，模型才知道；畫面上再拆回來 */
function packUserText({ text, quotes = [], files = [], images = [], from, schedule, voiceContext, phone, now }) {
  const quoteBlock = quotes.length
    ? `\n\n${QUOTES_OPEN}\n${quotes.map((quote, index) => `【引用 ${index + 1}】\n${quote}`).join('\n\n')}\n${QUOTES_CLOSE}`
    : ''
  const list = files.length ? `\n\n${FILES_OPEN}\n${files.join('\n')}\n${FILES_CLOSE}` : ''
  const names = images.length ? `\n\n<附加圖片>${images.join('、')}</附加圖片>` : ''
  const source = from ? `\n\n<來源>${from}</來源>` : ''
  const auto = schedule ? `\n\n<排程>${schedule}</排程>` : ''
  const voice = voiceContext ? `\n\n<語音交辦>${voiceContext}</語音交辦>` : ''
  const device = phone ? `\n\n<手機>${phone.replace(/[<>]/g, '')}</手機>` : ''
  return `${text}${quoteBlock}${list}${names}${source}${auto}${voice}${device}\n\n<現在時間>${now}</現在時間>`
}

function stripBlock(source, open, close) {
  const marker = `\n\n${open}\n`
  const start = source.lastIndexOf(marker)
  if (start < 0 || !source.endsWith(close)) return { text: source, body: '' }
  return {
    text: source.slice(0, start),
    body: source.slice(start + marker.length, -close.length).replace(/\n$/, '')
  }
}

function parseQuotes(body) {
  if (!body) return []
  return body
    .split(/(?:^|\n\n)【引用 \d+】\n/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function unpackUserText(raw) {
  const untimed = String(raw || '').replace(TIME_RE, '').replace(PHONE_RE, '')
  const timed = untimed.replace(VOICE_CTX_RE, '')
  const schedule = timed.match(SCHEDULE_RE)?.[1] || ''
  const withoutSchedule = timed.replace(SCHEDULE_RE, '')
  const from = withoutSchedule.match(FROM_RE)?.[1] || ''
  const stripped = withoutSchedule.replace(FROM_RE, '').replace(IMAGES_RE, '')
  const afterFiles = stripBlock(stripped, FILES_OPEN, FILES_CLOSE)
  const files = afterFiles.body ? afterFiles.body.split('\n').filter(Boolean) : []
  const afterQuotes = stripBlock(afterFiles.text, QUOTES_OPEN, QUOTES_CLOSE)
  const quotes = parseQuotes(afterQuotes.body)
  // 語音端替使用者傳的話：他講的原話另外有一則，畫面上這則畫小一點
  return { text: afterQuotes.text, quotes, from, schedule, files, ...(timed !== untimed ? { relayed: true } : {}) }
}

/** 上游的錯誤原文可能帶金鑰或內部網址，只留看得懂的原因 */
function friendlyError(raw) {
  const text = String(raw || '')
  const status = Number((text.match(/\b([45]\d\d)\b/) || [])[1])
  if (status === 401 || status === 403) return '金鑰不能用，請到設定檢查 API Key。'
  if (status === 402 || /insufficient (?:credit|balance|quota)/i.test(text)) return '帳號餘額不夠了，儲值後再試。'
  if (status === 429 || /rate.?limit/i.test(text)) return '模型現在太多人用，等一下再試。'
  if (status === 404 || /no endpoints/i.test(text)) return '這顆模型現在沒有可用的主機，換一顆或等一下再試。'
  if (/context|too long|maximum.*tokens/i.test(text)) return '內容太長，模型裝不下。'
  if (/fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|socket|timed? ?out/i.test(text)) return '連不上模型，請檢查網路。'
  return status ? `模型回應失敗（${status}）。` : '模型回應失敗，再試一次。'
}

const parts = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [])
const joinText = (content) => parts(content).filter((part) => part.type === 'text').map((part) => part.text).join('\n')
const imagesOf = (content) => parts(content).filter((part) => part.type === 'image').map((part) => `data:${part.mimeType};base64,${part.data}`)

function clip(text) {
  return text.length <= OUTPUT_CHARS ? text : `${text.slice(0, OUTPUT_CHARS)}\n…（後面還有 ${text.length - OUTPUT_CHARS} 字）`
}

function assistantItems(message) {
  const items = []
  message.content.forEach((part, index) => {
    const key = `a${message.timestamp}-${index}`
    if (part.type === 'text' && part.text.trim()) items.push({ key, type: 'text', at: message.timestamp, text: part.text })
    if (part.type === 'thinking' && part.thinking?.trim()) items.push({ key, type: 'think', text: part.thinking })
    if (part.type === 'toolCall') items.push({ key: `t${part.id}`, type: 'tool', name: part.name, input: part.arguments || {}, state: 'running' })
  })
  if (message.stopReason === 'error') items.push({ key: `e${message.timestamp}`, type: 'error', text: friendlyError(message.errorMessage) })
  return items
}

/** @param {any} message Pi 的 AgentMessage @returns {Array<{ key: string, type: string }>} */
function itemsOf(message) {
  if (message.role === 'user') {
    return [{ key: `u${message.timestamp}`, type: 'user', at: message.timestamp, ...unpackUserText(joinText(message.content)), images: imagesOf(message.content) }]
  }
  if (message.role === 'assistant') return assistantItems(message)
  if (message.role === 'toolResult') return [resultItem(message.toolCallId, message, message.isError)]
  return []
}

/** @param {{ content?: any, details?: any }} result */
function resultItem(id, result, isError) {
  const { links, files } = result.details || {}
  return {
    key: `t${id}`, type: 'tool', state: isError ? 'error' : 'ok', output: clip(joinText(result.content)), images: imagesOf(result.content),
    ...(Array.isArray(links) ? { links } : {}), ...(Array.isArray(files) ? { files } : {})
  }
}

/** 一輪做完的小字：花了多久、多少錢 */
const TURN_ENTRY = 'axon-turn'
const turnItem = ({ at, ms, cost }) => ({ key: `s${at}`, type: 'turn', ms, cost })

/** 前面的對話換成重點了；點開看得到寫了什麼 */
const digestItem = ({ id, summary }) => ({ key: `c${id}`, type: 'digest', text: summary })

/** 依 key 合併：後來的欄位蓋過前面的（工具先有名字，做完才有結果） */
function mergeItem(map, item) {
  map.set(item.key, { ...map.get(item.key), ...item })
}

module.exports = { TURN_ENTRY, packUserText, unpackUserText, itemsOf, resultItem, turnItem, digestItem, mergeItem, friendlyError }
