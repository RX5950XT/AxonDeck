'use strict'

/**
 * Axon 自己加的工具（執行指令、改檔案是 Pi 原有的）。一個領域一個工具，用 `action` 選要做什麼；
 * 說明與參數越短，模型挑得越準。要碰畫面、設定的都轉給主程序做（`rpc`）。
 */

const { createAppTool } = require('./app-tool')
const { createComputerTool } = require('./computer-tool')
const { MAX_THINGS } = require('./locate')
const { createPhoneTool } = require('./phone-tool')
const { listItems, text, params, string } = require('./tool-kit')

const pick = (values, description = '') => ({ type: 'string', enum: values, ...(description ? { description } : {}) })

/* ── 上網 ── */

function createWebTool({ search }) {
  async function find(query, signal) {
    const rows = await search.search(query, signal)
    if (!rows.length) throw new Error('現在搜不到：每一家搜尋服務都沒有回應。請照實告訴使用者，不要憑記憶回答。')
    const body = rows.map((row, i) => `[${i + 1}] ${row.title}${row.date ? `（${row.date}）` : ''}\n${row.url}\n${row.text}`).join('\n\n')
    return text(body, { links: rows.map(({ title, url }) => ({ title, url })) })
  }
  async function open(url, signal) {
    if (!/^https?:\/\//i.test(url)) throw new Error('網址要用 http 或 https 開頭')
    const page = await search.fetchPage(url, signal)
    if (!page) throw new Error('讀不到這一頁：可能要登入，或那個網站不給讀。')
    return text(page, { links: [{ title: url, url }] })
  }
  return {
    name: 'web',
    label: '上網查',
    description: '上網查資料，兩種用法擇一：給 query 搜尋（回標題、網址、日期、摘要，一次查一件事，查不到換關鍵字或換英文）；給 url 讀那一頁的文字（要登入的讀不到）。',
    parameters: params({ query: string('要查什麼，用搜尋引擎的寫法'), url: string('要讀的網頁，完整網址') }, []),
    async execute(_id, { query = '', url = '' }, signal) {
      if (!query && !url) throw new Error('要給 query 或 url')
      return url ? open(url, signal) : find(query, signal)
    }
  }
}

/* ── 使用者的螢幕 ── */

function createScreenTool({ rpc, saveShot, readShot, locate }) {
  async function look(window, signal) {
    const shot = await rpc('look', { window }, signal)
    const name = await saveShot(Buffer.from(shot.full || shot.data, 'base64'), shot.items.map(({ box }) => ({ box })), shot.rect || null)
    return { content: [{ type: 'text', text: `${shot.text}圖名 ${name}。${listItems(shot.items)}` }, { type: 'image', data: shot.data, mimeType: 'image/jpeg' }], details: {} }
  }
  async function mark({ image, marks = [], seconds = 8 }, signal) {
    const { about } = await readShot(image).catch(() => { throw new Error(`找不到截圖 ${image}`) })
    if (!about?.rect) throw new Error(`${image} 對不到螢幕上的位置（不是截圖，或只拍了單一視窗），請改用 look 看整塊螢幕（window 留空）再框。`)
    const items = Array.isArray(about.items) ? about.items : []
    const resolved = marks
      .map((m) => ({ box: items[Number(m.id) - 1]?.box, label: String(m.text || '').trim() }))
      .filter((m) => Array.isArray(m.box) && m.box.length === 4)
    if (!resolved.length) throw new Error('指定的編號超出截圖位置清單範圍，請確認編號後再試。')
    const sec = Math.max(3, Math.min(20, Number(seconds) || 8))
    await rpc('highlightScreen', { rect: about.rect, marks: resolved, seconds: sec }, signal)
    return text(`已在使用者的螢幕上亮出 ${resolved.length} 個發光框（${sec} 秒後消失，不擋滑鼠）。截圖拍不到它，不用再截圖確認，直接簡短告訴使用者框好了。`)
  }
  return {
    name: 'screen',
    label: '看螢幕',
    description: `看使用者的螢幕，或指東西給他看。action：
- look 看一眼，回一張圖與按得到的東西（有編號）。訊息裡已經附了畫面就不用再看
- find 在圖上找東西的位置，回新圖名與編號。清單裡沒有、或圖是使用者貼的才用
- mark 在他的實體螢幕上畫發光框（給圖名與編號），他說「框出來」「指給我看」就用`,
    parameters: params({
      action: pick(['look', 'find', 'mark']),
      window: string('look：留空是他正在看的那塊；「螢幕2」「左邊螢幕」是別塊；填視窗標題的一部分只看那個視窗'),
      image: string('find、mark：圖名，例如 p4.jpg'),
      things: { type: 'array', items: { type: 'string' }, maxItems: MAX_THINGS, description: 'find：每個東西長什麼樣、在圖的哪裡，寫到只看圖就找得到' },
      marks: {
        type: 'array', maxItems: 6, description: 'mark：要框的編號與框旁邊的短標籤',
        items: { type: 'object', properties: { id: { type: 'integer', minimum: 1 }, text: string('') }, required: ['id'], additionalProperties: false }
      },
      seconds: { type: 'integer', minimum: 3, maximum: 20, description: 'mark 停留幾秒，預設 8' }
    }, ['action']),
    async execute(_id, args, signal) {
      if (args.action === 'look') return look(args.window || '', signal)
      if (!args.image) throw new Error('要給 image（圖名）')
      return args.action === 'find' ? locate(args, signal) : mark(args, signal)
    }
  }
}

/* ── 記得的事 ── */

function createMemoryTool({ rpc, searchHistory }) {
  async function search(query) {
    const rows = await searchHistory(query)
    if (!rows.length) return text('以前的對話裡沒找到。換個說法再找一次，或直接問使用者。')
    return text(rows.map(({ at, ask, reply }) => `【${new Date(at).toLocaleString('zh-TW', { hour12: false })}】\n使用者：${ask}\n你：${reply || '（沒有回覆）'}`).join('\n\n'))
  }
  return {
    name: 'memory',
    label: '記憶',
    description: `你記得的事。action：add 加一句；replace 把含有 old 的那句換成 text；forget 刪掉含有 text 的那句；search 用關鍵字找這段對話以前的原文（包括你現在看不到的）。
where：user＝關於使用者，所有對話都看得到（習慣、喜好、固定的人事物）；here＝只屬於這段對話的工作紀錄（進度、結論、檔案位置）。`,
    parameters: params({
      action: pick(['add', 'replace', 'forget', 'search']),
      where: pick(['user', 'here'], 'search 不用給，其他一定要給'),
      text: string('一句話，不可以是密碼或金鑰；search 就填關鍵字，用空格分開'),
      old: string('replace：原本那句裡的一段字')
    }, ['action', 'text']),
    async execute(_id, { action, where, text: line, old = '' }) {
      if (action === 'search') return search(line)
      if (!where) throw new Error('where 要給：user 是關於使用者的，here 是這段對話的工作紀錄')
      return text(await rpc(where === 'user' ? 'remember' : 'channelNote', { action, text: line, old }))
    }
  }
}

/* ── 其他對話、排程、問使用者 ── */

const CHANNEL_RPC = { list: 'listChannels', read: 'readChannel', send: 'sendToChannel' }

function createChannelsTool({ rpc, only }) {
  return {
    name: 'channels',
    label: '其他頻道',
    description: `主對話與各頻道互通。action：list 看全部的狀態、資料夾與工作紀錄；read 讀一個的狀態、檔案與近期對話（給 query 就搜尋它的紀錄）${only === 'read' ? '' : '；send 把訊息或任務送過去，對方馬上接手，忙的話會排隊'}。`,
    parameters: params({
      action: pick(only === 'read' ? ['list', 'read'] : ['list', 'read', 'send']),
      channel: string('read、send：「主對話」或頻道名稱、id'),
      query: string('read 選填：關鍵字'),
      ...(only === 'read' ? {} : { message: string('send：完整的訊息、背景與任務') })
    }, ['action']),
    async execute(_id, { action, channel = '', query = '', message = '' }) {
      if (action !== 'list' && !channel) throw new Error('要給 channel')
      if (action === 'send' && !message) throw new Error('要給 message')
      return text(await rpc(CHANNEL_RPC[action], { channel, query, message }))
    }
  }
}

const createScheduleTool = ({ rpc }) => ({
  name: 'schedule',
  label: '排程',
  description: `到時間自動提醒使用者，或自動做一件事。使用者說「幾點提醒我」「每天早上幫我…」「每週一…」就用它排，排好才說排好了；他沒要求就不要自己加。
action=add 新增；list 看全部與上次結果；change 改（給 id 和要改的欄位）；pause 暫停、resume 繼續、run 現在就跑一次、cancel 取消（都給 id）。
kind=remind 跳通知提醒，不花錢；kind=task 到時候由你自己做，做完通知使用者，每次都要花錢。
「如果…才…」「降到…告訴我」「有新的就…」一定填 condition：系統時間到先在背景安靜查，成立才提醒或動手，沒成立不會吵使用者，也會記得上次看到什麼來比。查一次花一點錢，間隔照事情多快會變來挑，用 between 避開他睡覺的時間。`,
  parameters: params({
    action: pick(['add', 'list', 'change', 'pause', 'resume', 'run', 'cancel']),
    id: string('add、list 以外都要：排程的編號'),
    kind: pick(['remind', 'task']),
    text: string('remind：要提醒的那句話。task：到時候要做的事，寫完整，當時使用者可能不在。條件不要寫在這裡'),
    condition: string('選填，成立才做的條件，寫到別人一看就能查：哪個地點、哪個網址、哪個檔案、幾度幾元。例：「臺北市今天白天降雨機率超過 50%」'),
    after_met: pick(['day', 'every', 'stop'], '條件成立以後：day 那天不再查（預設）；every 每次成立都做，適合「有新的就告訴我」；stop 做完這次就結束，適合「降到 3000 就告訴我」'),
    at: string('第一次的時間，YYYY-MM-DD HH:mm，這台電腦的時間'),
    in_minutes: { type: 'number', description: '「幾分鐘／幾小時後」用這個，不要自己算 at' },
    repeat: pick(['once', 'minutes', 'daily', 'weekly', 'monthly', 'yearly'], '不給就是只有一次'),
    every: { type: 'integer', minimum: 1, description: '每幾天（分鐘、週、月、年）一次，不給就是 1' },
    days: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'weekly、minutes 用：星期幾，1 到 7，7 是星期日' },
    times: { type: 'array', items: { type: 'string' }, description: 'daily、weekly 一天要好幾次才給：["08:00","18:00"]' },
    between: string('minutes 才要：只在這段時間跑，例 08:00-22:00'),
    until: string('做到哪一天為止，YYYY-MM-DD；不給就一直做')
  }, ['action']),
  execute: async (_id, args) => text(await rpc('schedule', args))
})

const createAskTool = ({ rpc }) => ({
  name: 'ask_user',
  label: '問你',
  description: '非不得已才問使用者，大部分情況請自己挑最合理的做法直接完成。只有在缺少關鍵資訊無法繼續，或方向選錯很難反悔時才呼叫；格式、長短、細節、次要選擇不要問。給 2 到 4 個選項，建議的放第一個。使用者也可以自己打字回答。',
  executionMode: 'sequential',
  parameters: params({ question: string('一句話問完'), options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4 } }),
  async execute(_id, { question, options }, signal) {
    const answer = await rpc('ask', { kind: 'question', title: question, options }, signal)
    return text(answer ? `使用者回答：${answer}` : '使用者沒有回答。')
  }
})

/** @typedef {{ cwd: string, search: any, searchHistory: (query: string) => Promise<any[]>, rpc: (method: string, args: object, signal?: AbortSignal) => Promise<any>,
 *   saveShot: (bytes: Buffer, items: Array<{ box: number[] }>, rect?: any) => Promise<string>, readShot: (image: string) => Promise<{ about: any }>,
 *   locate: (args: any, signal?: AbortSignal) => Promise<any> }} Deps */

/** Computer Use 的一張畫面：存進圖庫（編號才點得到），文字裡的「%圖名%」換成真的圖名 */
const createShowShot = ({ saveShot }) => async (words, { jpegBase64, items = [], rect }) => {
  if (!jpegBase64) return text(words.replace('%圖名%', '沒有圖'))
  const name = await saveShot(Buffer.from(jpegBase64, 'base64'), items.map(({ box }) => ({ box })), rect || null)
  return { content: [{ type: 'text', text: words.replace('%圖名%', name) }, { type: 'image', data: jpegBase64, mimeType: 'image/jpeg' }], details: {} }
}

/** @param {Deps} deps */
function createTools(deps) {
  const showShot = createShowShot(deps)
  return [
    createWebTool(deps), createScreenTool(deps), createComputerTool({ ...deps, showShot }), createPhoneTool({ ...deps, showShot }),
    createAppTool(deps), createMemoryTool(deps), createChannelsTool(deps), createScheduleTool(deps), createAskTool(deps)
  ]
}

/** 子代理拿得到的：查資料、看其他對話、背景瀏覽器。動使用者螢幕與設定的只有主代理能用 @param {Deps} deps */
const createHelperTools = (deps) => [
  createWebTool(deps), createChannelsTool({ ...deps, only: 'read' }), createComputerTool({ ...deps, showShot: createShowShot(deps), only: 'web' })
]

module.exports = { createTools, createHelperTools }
