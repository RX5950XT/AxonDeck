/**
 * AxonDeck - 雲端聊天（Main Process）
 *
 * OpenAI 相容 `/chat/completions` + `stream: true`。
 * 訊息歷史與 model 的所有權都在 main：renderer 只送
 * `{ reqId, conversationId, text, images?, regenerate? }`，
 * 其餘一律從 store / chat-store 讀 → renderer（或 XSS）無法指定任意 model、
 * 也無法繞過上下文上限塞任意 history。
 */

const chatStore = require('./chat-store')
const chatImages = require('./chat-images')
const chatParams = require('./chat-params')
const chatTitle = require('./chat-title')
const imageGen = require('./chat-imagegen')

const DEFAULT_CHAT_API_URL = 'https://openrouter.ai/api/v1'
const DEFAULT_CHAT_MODEL = 'google/gemini-3-flash-preview'

/** 單則輸入上限（回覆另計，見 chat-store.MAX_CONTENT） */
const MAX_INPUT_CHARS = 32000
/** 生圖模型要送的 modalities（OpenAI 相容端點共用的欄位） */
const IMAGE_MODALITIES = Object.freeze(['image', 'text'])
/** 送出上下文總量上限，超過從最舊丟起 */
const MAX_CONTEXT_CHARS = 24000
/** 首個 token 逾時：連上了但模型一直不吐字 */
const FIRST_TOKEN_TIMEOUT_MS = 60000
/** 閒置逾時：串流中斷但連線沒關 */
const IDLE_TIMEOUT_MS = 120000
/** 單行尚未切完的 SSE buffer 上限，防止失控上游把 main 撐爆 */
const MAX_SSE_BUFFER = 512 * 1024
/**
 * 生圖時的 SSE buffer 上限：一張 1024px PNG 的 base64 是好幾 MB，
 * 而且整張圖就塞在**同一行** `data:` 裡——沿用 512KB 會在收到第一張圖時
 * 直接把串流砍掉，症狀是「文字有、圖沒有」。
 */
const MAX_SSE_BUFFER_IMAGE = 24 * 1024 * 1024
/** 只把最近幾則訊息的圖片送進 API：長對話每次重傳全部圖片會爆 token 與頻寬 */
const IMAGE_CONTEXT_MESSAGES = 6

/** 系統提示 preset 上限 */
const MAX_PROVIDERS = 30
const MAX_PROVIDER_NAME = 40
const MAX_PROVIDER_URL = 500
const MAX_PROVIDER_MODELS = 120
const MAX_PROMPTS = 20
const MAX_PROMPT_NAME = 40
const MAX_PROMPT_CONTENT = 4000

/** @type {import('electron-store') | null} */
let store = null

/**
 * 進行中的請求：一個對話同時只有一條，不同對話可以同時跑（不設總數上限）。
 * @typedef {{ reqId: string, conversationId: string, controller: AbortController, reason: string }} Inflight
 * @type {Map<string, Inflight>} conversationId → 請求
 */
const inflight = new Map()

/**
 * @param {import('electron-store')} value
 */
function setStore(value) {
  store = value
}

/**
 * 「本機模型」那一組供應商的固定 id。
 *
 * 前綴用 `__` 是刻意的：`sanitizeProviders` 的 id 只收 `[A-Za-z0-9_-]`，所以它長得像
 * 一個合法 id，但**永遠不會被寫進 `chatProviders`**（下面 `allProviders` 只在讀取時併進來，
 * `store:set` 的存檔路徑仍然只走 `sanitizeProviders`）。
 * 寫進去的話，使用者一刪 router 就會留下一筆指向死掉埠號的設定。
 */
const LOCAL_PROVIDER_ID = '__local'

/**
 * 本機 router 的供應商樣貌。由 main 在 router 跑著時提供，`null` = 沒在跑。
 * @type {() => { baseUrl: string, apiKey: string, models: string[] } | null}
 */
let localSource = () => null

/**
 * 送出前確保那一顆本機模型真的載入了。
 * @type {(modelId: string) => Promise<boolean>}
 */
let ensureLocalModel = async () => false

/**
 * @param {() => { baseUrl: string, apiKey: string, models: string[] } | null} source
 * @param {(modelId: string) => Promise<boolean>} [ensure]
 */
function setLocalSource(source, ensure) {
  localSource = typeof source === 'function' ? source : () => null
  if (typeof ensure === 'function') ensureLocalModel = ensure
}

/** 同一顆本機模型同時被好幾個對話要求載入時，只載一次 @type {Map<string, Promise<boolean>>} */
const localLoads = new Map()

/**
 * @param {string} modelId
 * @returns {Promise<boolean>}
 */
function ensureLocalOnce(modelId) {
  let pending = localLoads.get(modelId)
  if (!pending) {
    pending = Promise.resolve(ensureLocalModel(modelId)).finally(() => localLoads.delete(modelId))
    localLoads.set(modelId, pending)
  }
  return pending
}

/**
 * router 在跑就多一筆「本機模型」供應商。
 *
 * llama-server 本身就是 OpenAI 相容端點，所以整條聊天管線（SSE、圖片、重新生成、
 * 上下文裁切、逾時）**一行都不用改**——本機模型就是「另一個供應商」。
 * @returns {Provider | null}
 */
function localProvider() {
  const source = localSource()
  if (!source?.baseUrl || !source.models?.length) return null
  return {
    id: LOCAL_PROVIDER_ID,
    name: '本機模型',
    apiUrl: `${source.baseUrl.replace(/\/+$/, '')}/v1`,
    apiKey: source.apiKey || '',
    models: sanitizeModels(source.models),
    imageModels: []
  }
}

/**
 * **讀取／驗證用**的完整供應商清單＝store 裡的 ＋ 本機那一筆。
 *
 * 存檔路徑（`store:set` 的 sanitize）**不可以**用這一支：synthetic 那筆會被寫進
 * `config.json`，下次開 App 埠號早就變了。
 * @returns {Provider[]}
 */
function allProviders() {
  const list = sanitizeProviders(store?.get('chatProviders', []))
  const local = localProvider()
  return local ? list.concat(local) : list
}

/** 翻譯與文字整理只列出文字模型，生圖留在聊天頁。 */
function textProviders(list = allProviders()) {
  return list.map((p) => ({ ...p, models: p.models.filter((id) => !p.imageModels?.includes(id)) }))
    .filter((p) => p.models.length)
}

/**
 * 取目前選中的供應商。`chatProviderId` 失效時退回第一筆，一筆都沒有就是 null。
 * @returns {Provider | null}
 */
function readProvider() {
  return pickProvider(store?.get('chatProviderId', ''))
}

/**
 * @param {unknown} wantedId
 * @returns {Provider | null}
 */
function pickProvider(wantedId) {
  const providers = allProviders()
  if (!providers.length) return null
  const wanted = String(wantedId || '').trim()
  return providers.find((p) => p.id === wanted) || providers[0]
}

/**
 * 雲端翻譯的端點設定。與聊天共用同一份供應商清單——兩邊都是 OpenAI 相容的
 * `/chat/completions`，沒有理由讓使用者把同一組網址與金鑰填兩次。
 * 用哪一顆模型在「翻譯與 TTS」頁上方選（`translateModelId`）。
 * @returns {{ apiUrl: string, apiKey: string, modelId: string, providerName: string }}
 */
function readTranslateConfig() {
  const list = textProviders()
  const provider = list.find((p) => p.id === store?.get('translateProviderId', '')) || list[0]
  const wanted = String(store?.get('translateModelId', '') || '').trim()
  return {
    apiUrl: provider?.apiUrl || '',
    apiKey: provider?.apiKey || '',
    modelId: provider?.models.includes(wanted) ? wanted : (provider?.models[0] || ''),
    providerName: provider?.name || ''
  }
}

/**
 * 從設定 store 取聊天設定（store:set 已校驗過，這裡是縱深防禦）。
 *
 * model 一定要對「目前這個供應商」的清單驗證，不能只看在不在任何清單裡——
 * 否則切換供應商後會拿 A 的模型名打 B 的端點。
 * @returns {{ apiUrl: string, apiKey: string, providerId: string, providerName: string,
 *            modelId: string, image: boolean, systemPrompt: string, thinking: string, imageOptions: object }}
 */
function readConfig() {
  const provider = readProvider()
  const wantedModel = String(store?.get('chatModelId', '') || '').trim()
  // **刻意收斂成空字串而不是退回第一顆**：`chat.send` 的守衛靠 `!cfg.modelId` 拒絕請求。
  // 退回第一顆的話，「拿清單外的模型名打過來」（renderer 端被 XSS 之後的行為）
  // 會變成真的打出去一個請求，而且打的是我們選的第一顆——allowlist 的意義就沒了。
  // 「選過的模型被刪掉要退回第一顆」由 main 的 `reconcileProviderSelection`（寫回 store）負責。
  const modelId = provider?.models.includes(wantedModel) ? wantedModel : ''
  return {
    apiUrl: provider?.apiUrl || '',
    apiKey: provider?.apiKey || '',
    providerId: provider?.id || '',
    providerName: provider?.name || '',
    modelId,
    image: !!modelId && !!provider?.imageModels.includes(modelId),
    systemPrompt: readSystemPrompt(),
    thinking: chatParams.sanitizeThinking(store?.get('chatThinking', 'default')),
    imageOptions: chatParams.sanitizeImageOptions(store?.get('chatImageOptions', {}))
  }
}

/**
 * 供應商清單正規化。形狀沿用 sanitizePrompts：id 走字元 allowlist、去重、限量。
 *
 * apiUrl 不合法時**保留這筆但清空 url**，不整筆丟掉：
 * 這個函式同時跑在 store:set 的存檔路徑上，直接丟掉等於使用者打錯一個字
 * 就把整組供應商（含 API Key 與整份模型清單）刪了。留著空 url，
 * readConfig 會判定成未設定並回可讀的錯誤，資料還在。
 * `imageModels` 是 `models` 的子集：哪幾顆是生圖模型。不另開一份清單／一個欄位，
 * 因為它們走的是同一個端點、同一組金鑰，差別只在請求要不要帶 `modalities`。
 * @typedef {{ id: string, name: string, apiUrl: string, apiKey: string,
 *             models: string[], imageModels: string[] }} Provider
 * @param {unknown} raw
 * @returns {Provider[]}
 */
function sanitizeProviders(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(item.id) ? item.id : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const rawUrl = typeof item.apiUrl === 'string' ? item.apiUrl.trim().slice(0, MAX_PROVIDER_URL) : ''
    const name = typeof item.name === 'string'
      ? item.name.trim().replace(/\s+/g, ' ').slice(0, MAX_PROVIDER_NAME)
      : ''
    const models = sanitizeModels(item.models).slice(0, MAX_PROVIDER_MODELS)
    out.push({
      id,
      name: name || '未命名供應商',
      apiUrl: /^https?:\/\//i.test(rawUrl) ? rawUrl : '',
      apiKey: typeof item.apiKey === 'string' ? item.apiKey.trim() : '',
      models,
      // 標記只在清單內有意義：模型被刪掉後留著標記，之後同名新增會莫名其妙變生圖
      imageModels: sanitizeModels(item.imageModels).filter((m) => models.includes(m))
    })
    if (out.length >= MAX_PROVIDERS) break
  }
  // 「本機模型」是 main 在 router 跑著時才合成的那一筆，**只在讀取時併進來**：
  // 這個函式同時跑在 store:set 的存檔路徑上，讓它通過等於把一個指向死埠號的
  // 供應商寫進 config.json（下次開 App 那個埠早就不是 router 的了）
  return out.filter((p) => p.id !== LOCAL_PROVIDER_ID)
}

/**
 * 舊版的單組設定 → 一筆名為「預設」的供應商。
 * 呼叫端負責在寫入成功後才刪舊 key。
 * @param {unknown} apiUrl
 * @param {unknown} apiKey
 * @param {unknown} models
 * @returns {{ id: string, name: string, apiUrl: string, apiKey: string, models: string[] } | null}
 */
function providerFromLegacy(apiUrl, apiKey, models) {
  const url = typeof apiUrl === 'string' ? apiUrl.trim() : ''
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  const list = sanitizeModels(models)
  if (!url && !key && !list.length) return null
  const [provider] = sanitizeProviders([{
    id: 'p_legacy',
    name: '預設',
    apiUrl: /^https?:\/\//i.test(url) ? url : DEFAULT_CHAT_API_URL,
    apiKey: key,
    models: list.length ? list : [DEFAULT_CHAT_MODEL]
  }])
  return provider || null
}

/**
 * 系統提示改為多組 preset 擇一：`chatPromptId` 為空或找不到 → 不帶 system。
 * @returns {string}
 */
function readSystemPrompt() {
  const prompts = sanitizePrompts(store?.get('chatPrompts', []))
  const id = String(store?.get('chatPromptId', '') || '')
  return prompts.find((p) => p.id === id)?.content || ''
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
function sanitizeModels(raw) {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((m) => typeof m === 'string').map((m) => m.trim()).filter(Boolean))]
}

/**
 * 系統提示清單正規化：id 走 allowlist 字元、內容非空、限量
 * @param {unknown} raw
 * @returns {Array<{ id: string, name: string, content: string }>}
 */
function sanitizePrompts(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(item.id) ? item.id : ''
    const content =
      typeof item.content === 'string' ? item.content.trim().slice(0, MAX_PROMPT_CONTENT) : ''
    if (!id || !content || seen.has(id)) continue
    seen.add(id)
    const name =
      typeof item.name === 'string'
        ? item.name.trim().replace(/\s+/g, ' ').slice(0, MAX_PROMPT_NAME)
        : ''
    out.push({ id, name: name || '未命名提示', content })
    if (out.length >= MAX_PROMPTS) break
  }
  return out
}

/**
 * 組送出的 messages：system（若有）＋ 裁切後的歷史。
 * 從最舊丟起；最後一則（使用者剛送出的）永遠保留，即使自己就超標。
 * @param {Array<{role: string, content: string, imageUrls?: string[]}>} history
 * @param {string} systemPrompt
 * @param {number} [maxCount] 最多帶幾則（對話參數的「上下文則數」）
 */
function buildMessages(history, systemPrompt, maxCount = Infinity) {
  const kept = []
  let total = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]
    const size = msg.content.length
    if (kept.length && (total + size > MAX_CONTEXT_CHARS || kept.length >= maxCount)) break
    kept.unshift(msg)
    total += size
  }
  const messages = kept.map(toApiMessage)
  if (systemPrompt) messages.unshift({ role: 'system', content: systemPrompt })
  return messages
}

/**
 * 有圖片時走 OpenAI 多模態陣列格式，否則維持純字串（相容不支援陣列的端點）
 * @param {{role: string, content: string, imageUrls?: string[]}} m
 */
function toApiMessage(m) {
  if (!m.imageUrls?.length) return { role: m.role, content: m.content }
  const parts = m.imageUrls.map((url) => ({ type: 'image_url', image_url: { url } }))
  if (m.content) parts.unshift({ type: 'text', text: m.content })
  return { role: m.role, content: parts }
}

/**
 * 把最近幾則訊息的圖片檔名換成 data URL（更舊的不重傳）
 *
 * 只送 user 的圖：生圖模型的回覆自己也帶圖，把它塞回 assistant 訊息的
 * content 陣列裡，嚴格一點的端點會直接 400（assistant 只收字串）。
 * 要拿生成的圖再編輯，重新附一次即可。
 * @param {Array<{role: string, content: string, images?: string[]}>} history
 */
async function withImageUrls(history) {
  const from = Math.max(0, history.length - IMAGE_CONTEXT_MESSAGES)
  const out = []
  for (let i = 0; i < history.length; i++) {
    const msg = history[i]
    if (i < from || msg.role !== 'user' || !msg.images?.length) {
      out.push(msg)
      continue
    }
    const imageUrls = []
    for (const name of msg.images) {
      const url = await chatImages.toDataUrl(name)
      if (url) imageUrls.push(url)
    }
    out.push(imageUrls.length ? { ...msg, imageUrls } : msg)
  }
  return out
}

/**
 * 讀 SSE 串流，逐塊回呼
 * @param {Response} res
 * @param {(piece: string, kind: 'content'|'reasoning'|'image'|'usage'|'cut') => void} onDelta `cut`＝回覆沒講完就到長度上限
 * @param {() => void} onActivity 收到任何位元組時重置閒置計時
 * @param {number} [maxBuffer]
 * @returns {Promise<string>} 完整內容（不含思考過程）
 */
async function readSseStream(res, onDelta, onActivity, maxBuffer = MAX_SSE_BUFFER) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (!done) onActivity()
    buffer += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true })
    if (buffer.length > maxBuffer) {
      await reader.cancel().catch(() => {})
      // 不能當成功回覆：使用者會以為這就是完整內容（已收到的部分由 handleStreamError 存下）
      throw Object.assign(new Error('SSE line too long'), { code: 'SSE_TOO_LONG' })
    }
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (payload === '[DONE]') return content
      const delta = extractDelta(payload)
      if (delta.failed) {
        await reader.cancel().catch(() => {})
        throw Object.assign(new Error('upstream error event'), { code: 'UPSTREAM_ERROR', status: delta.status })
      }
      if (delta.cut) onDelta('', 'cut')
      if (delta.tokens) onDelta(String(delta.tokens), 'usage')
      for (const url of delta.images) onDelta(url, 'image')
      if (delta.reasoning) onDelta(delta.reasoning, 'reasoning')
      if (delta.content) {
        content += delta.content
        onDelta(delta.content, 'content')
        if (content.length >= chatStore.MAX_CONTENT) {
          await reader.cancel().catch(() => {})
          onDelta('', 'cut')
          return content.slice(0, chatStore.MAX_CONTENT)
        }
      }
    }
    if (done) break
  }
  return content
}

/**
 * @param {string} payload
 * @returns {{ content: string, reasoning: string, images: string[], tokens: number, cut?: boolean, failed?: boolean, status?: number }}
 */
function extractDelta(payload) {
  try {
    const data = JSON.parse(payload)
    // 串流開始後才出的錯（額度用完、模型過載）只會包在事件裡；內文可能夾帶上游細節，只取狀態碼
    if (data?.error) {
      const status = Number(data.error.status ?? data.error.code)
      return { content: '', reasoning: '', images: [], tokens: 0, failed: true, status: status >= 400 && status < 600 ? status : 0 }
    }
    const choice = data?.choices?.[0]
    const delta = choice?.delta || choice?.message || {}
    // reasoning_content：DeepSeek／Qwen；reasoning：OpenRouter。物件形式一律忽略
    const raw = delta.reasoning_content ?? delta.reasoning
    // 用量：OpenRouter／llama-server 會在最後一格主動附上。**不另外送 `stream_options`**
    // 去要（舊端點看到不認得的欄位會 400），有給就記、沒給就算了
    const tokens = data?.usage?.completion_tokens
    return {
      content: typeof delta.content === 'string' ? delta.content : '',
      reasoning: typeof raw === 'string' ? raw : '',
      images: extractImages(delta),
      tokens: Number.isInteger(tokens) && tokens > 0 ? tokens : 0,
      cut: choice?.finish_reason === 'length'
    }
  } catch {
    // 部分供應商會夾雜 keep-alive 註解或非 JSON 行，忽略即可
    return { content: '', reasoning: '', images: [], tokens: 0 }
  }
}

/**
 * 生圖模型的回傳：`delta.images = [{ image_url: { url: 'data:image/png;base64,…' } }]`。
 * 只收 data URI——讓 http URL 進來等於要 main 去下載上游指定的網址（AGY 同樣的理由）。
 * @param {{ images?: unknown }} delta
 * @returns {string[]}
 */
function extractImages(delta) {
  if (!Array.isArray(delta?.images)) return []
  const out = []
  for (const item of delta.images) {
    const url = typeof item === 'string' ? item : (item?.image_url?.url ?? item?.url)
    if (typeof url === 'string' && url.startsWith('data:image/')) out.push(url)
  }
  return out
}

/**
 * 送出前的純驗證（不碰任何狀態）
 * @param {any} req
 * @returns {{ error: string } | { reqId: string, conversationId: string, regenerate: boolean, text: string, rawImages: unknown[] }}
 */
function parseRequest(req) {
  const reqId = typeof req?.reqId === 'string' ? req.reqId : ''
  const conversationId = typeof req?.conversationId === 'string' ? req.conversationId : ''
  const regenerate = req?.regenerate === true
  const text = typeof req?.text === 'string' ? req.text.trim() : ''
  const rawImages = Array.isArray(req?.images) ? req.images : []
  if (!reqId) return { error: '缺少請求識別碼' }
  if (!conversationId) return { error: '找不到這個對話' }
  if (!regenerate && !text && !rawImages.length) return { error: '訊息不可為空' }
  if (text.length > MAX_INPUT_CHARS) return { error: `訊息過長（上限 ${MAX_INPUT_CHARS} 字）` }
  if (rawImages.length > chatImages.MAX_IMAGES_PER_MESSAGE) {
    return { error: `一次最多 ${chatImages.MAX_IMAGES_PER_MESSAGE} 張圖片` }
  }
  return { reqId, conversationId, regenerate, text, rawImages }
}

/**
 * 重新生成：先在記憶體裡拿掉結尾的助理訊息（**不落盤**，上游失敗時要能還原）。
 * 最後一則是「還沒有回覆的使用者訊息」（上次失敗、或剛編輯過）也可以直接重送。
 * @param {{ messages: Array<{ role: string }> }} existing
 * @returns {{ messages: Array<object>, dropped: boolean } | null}
 */
function withoutTrailingAssistant(existing) {
  const messages = existing.messages.slice()
  let dropped = false
  while (messages.length && messages[messages.length - 1].role === 'assistant') {
    messages.pop()
    dropped = true
  }
  return messages.length && messages[messages.length - 1].role === 'user' ? { messages, dropped } : null
}

/**
 * 送出一則訊息並串流回覆。使用者那則還沒存進對話就失敗時帶 `unsent`，畫面要把字和圖還給輸入框。
 * @param {any} req
 * @param {import('electron').WebContents} sender
 */
async function send(req, sender) {
  const track = { saved: false }
  const result = await streamReply(req, sender, track)
  return result.ok || track.saved || req?.regenerate === true ? result : { ...result, unsent: true }
}

/**
 * @param {{ reqId: string, conversationId: string, text?: string, images?: string[], regenerate?: boolean }} req
 * @param {import('electron').WebContents} sender
 * @param {{ saved: boolean }} track 使用者那則存進對話後設成 true
 * @returns {Promise<{ ok: boolean, content?: string, aborted?: boolean, error?: string, warning?: string }>}
 */
async function streamReply(req, sender, track) {
  const parsed = parseRequest(req)
  if ('error' in parsed) return { ok: false, error: parsed.error }
  const { reqId, conversationId, regenerate, text, rawImages } = parsed
  if (inflight.has(conversationId)) return { ok: false, error: '這個對話仍在回應中，請先停止' }

  // 佔位一定要跟守衛在同一個同步區塊裡。中間只要有一個 await（讀對話、存圖片、
  // 寫使用者訊息都是），同一個對話的第二個請求就會在指派前先通過守衛：兩條串流同時開，
  // 兩則使用者訊息連在一起寫進同一個對話，先開的那條被後者覆蓋掉——
  // 「停止」按鈕再也找不到它，逾時計時器也會去改到別人的 reason。
  /** @type {Inflight} */
  const entry = { reqId, conversationId, controller: new AbortController(), reason: '' }
  inflight.set(conversationId, entry)
  /** @type {{ clear: () => void, touch: () => void } | null} */
  let timers = null
  /** @type {{ id: string, messages: Array<object> } | null} */
  let conversation = null
  // 中斷／逾時時已收到的部分要存檔，所以累加器必須活在 try 之外
  const acc = { partial: '', reasoning: '', tokens: 0, model: '', startedAt: Date.now() }
  let cut = false
  /** 生圖模型吐回來的 data URL（尚未落檔） @type {string[]} */
  const generatedImages = []
  /** @type {string[]} */
  let heldImages = []
  let replaceTrailing = false
  try {
    const cfg = readConfig()
    if (!cfg.apiUrl) return { ok: false, error: '尚未設定聊天供應商，請到設定新增一組' }
    if (!cfg.apiKey) return { ok: false, error: `供應商「${cfg.providerName}」尚未填 API Key` }
    if (!cfg.modelId) return { ok: false, error: '目前的聊天模型不在模型清單內，請到設定重新選擇' }
    acc.model = cfg.modelId
    const local = cfg.providerId === LOCAL_PROVIDER_ID

    // 本機模型：沒載入就先載（「一鍵部署」＝直接開始聊）。
    // **這一步一定要在 inflight 佔位之後**：載一顆大模型要好幾十秒。
    if (local && !(await ensureLocalOnce(cfg.modelId))) {
      return { ok: false, error: '本機模型載入失敗，請到「Local SI」→ 執行環境查看' }
    }

    // 先確認對話存在再落圖片檔，否則失敗會留下沒人引用的圖
    const existing = await chatStore.get(conversationId)
    if (!existing) return { ok: false, error: '找不到這個對話' }

    if (regenerate) {
      const trimmed = withoutTrailingAssistant(existing)
      if (!trimmed) return { ok: false, error: '沒有可重新生成的訊息' }
      replaceTrailing = trimmed.dropped
      conversation = { ...existing, messages: trimmed.messages }
    } else {
      heldImages = await chatImages.saveMany(rawImages)
      chatImages.hold(heldImages)
      conversation = await chatStore.appendMessage(conversationId, 'user', text, { images: heldImages })
      if (!conversation) return { ok: false, error: '找不到這個對話' }
      track.saved = true
    }

    timers = createTimers(entry)
    const params = chatParams.sanitize(existing.params)
    // 生圖模型：這則沒附圖就把最近一張生成圖當參考圖帶上，才能「接著改」
    const refs = cfg.image ? imageGen.referenceNames(conversation.messages) : []
    const history = refs.length
      ? [...conversation.messages.slice(0, -1), { ...conversation.messages.at(-1), images: refs }]
      : conversation.messages
    const body = {
      ...chatParams.toRequestFields(params),
      model: cfg.modelId,
      stream: true,
      messages: buildMessages(await withImageUrls(history), cfg.systemPrompt, params.contextCount)
    }
    // 「自動」完全不帶欄位：舊端點看到不認得的參數會直接 400；生圖模型不帶思考
    if (cfg.image) Object.assign(body, { modalities: IMAGE_MODALITIES }, imageGen.chatFields(cfg.imageOptions, conversation.messages.at(-1)?.content || ''))
    else Object.assign(body, chatParams.thinkingFields(cfg.thinking, local))

    const res = await fetch(`${cfg.apiUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: entry.controller.signal
    })
    if (cfg.image && imageGen.shouldFallback(res.status)) {
      await res.body?.cancel().catch(() => {})
      timers.clear()
      timers = createTimers(entry, imageGen.IMAGES_TIMEOUT_MS)
      const out = await imageGen.generateForChat(cfg, conversation.messages.at(-1)?.content || '', refs, entry.controller.signal)
      if ('error' in out) return { ok: false, error: out.error }
      generatedImages.push(...out.images.slice(0, chatImages.MAX_IMAGES_PER_MESSAGE))
      acc.tokens = out.tokens
    } else if (!res.ok || !res.body) {
      if (res.body) await res.body.cancel().catch(() => {})
      console.error(`[chat] API error: HTTP ${res.status}`)
      return { ok: false, error: `API 錯誤（${res.status}）` }
    }
    const content = !res.ok ? '' : await readSseStream(
      res,
      (piece, kind) => {
        if (kind === 'usage') {
          acc.tokens = Number(piece)
          return
        }
        if (kind === 'cut') {
          cut = true
          return
        }
        if (kind === 'image') {
          // 圖不走 delta 事件（一張好幾 MB，逐塊丟給 renderer 沒有意義）：
          // 收齊後存檔，finishStream 會從 chats.json 重畫整串訊息。
          if (generatedImages.length < chatImages.MAX_IMAGES_PER_MESSAGE) generatedImages.push(piece)
          return
        }
        if (kind === 'reasoning') {
          if (acc.reasoning.length >= chatStore.MAX_CONTENT) return
          acc.reasoning += piece
        } else {
          if (acc.partial.length >= chatStore.MAX_CONTENT) return
          acc.partial += piece
        }
        emitDelta(sender, entry, piece, kind)
      },
      () => timers.touch(),
      cfg.image ? MAX_SSE_BUFFER_IMAGE : MAX_SSE_BUFFER
    )
    const savedImages = await chatImages.saveMany(generatedImages)
    if (generatedImages.length && !savedImages.length) return { ok: false, error: '生成的圖片格式或大小不支援，沒有存下來' }
    if (savedImages.length) {
      chatImages.hold(savedImages)
      heldImages = heldImages.concat(savedImages)
    }
    if (!content && !acc.reasoning && !savedImages.length) return { ok: false, error: '模型沒有回覆任何內容，請再試一次' }
    if (replaceTrailing) await chatStore.dropTrailingAssistant(conversation.id)
    await chatStore.appendMessage(conversation.id, 'assistant', content, {
      ...replyMeta(acc),
      images: savedImages
    })
    // 第一輪回覆後補一個 AI 標題；不 await，回覆早就可以先結束
    // `chatAutoTitle` 不在 allowlist、App 裡永遠是預設的開；只給 e2e 的假 store 關掉，免得背景請求打亂上游計數
    if (content && !cfg.image && store?.get('chatAutoTitle', true) !== false) {
      void chatTitle.maybeGenerate(conversation.id, cfg, (id, title) => emitTitle(sender, id, title))
    }
    return cut ? { ok: true, content, warning: '回覆到長度上限就停了，內容可能沒講完；可以請它「繼續」' } : { ok: true, content }
  } catch (e) {
    if ((acc.partial || acc.reasoning) && replaceTrailing && conversation?.id) {
      await chatStore.dropTrailingAssistant(conversation.id)
    }
    return await handleStreamError(e, entry, conversation?.id || '', acc)
  } finally {
    if (heldImages.length) chatImages.release(heldImages)
    timers?.clear()
    // 只收自己那一格：delete 別人的佔位會讓「同一個對話只能一條」的守衛失效
    if (inflight.get(conversationId) === entry) inflight.delete(conversationId)
  }
}

/**
 * @param {{ reasoning: string, tokens: number, model: string, startedAt: number }} acc
 */
function replyMeta(acc) {
  return { reasoning: acc.reasoning, model: acc.model, ms: Date.now() - acc.startedAt, tokens: acc.tokens }
}

/**
 * 首 token / 閒置雙逾時
 * @param {Inflight} entry
 * @param {number} [firstMs] 第一段等多久（生圖較長）
 */
function createTimers(entry, firstMs = FIRST_TOKEN_TIMEOUT_MS) {
  const expire = () => {
    entry.reason = 'timeout'
    entry.controller.abort()
  }
  let timer = setTimeout(expire, firstMs)
  return {
    touch() {
      clearTimeout(timer)
      timer = setTimeout(expire, IDLE_TIMEOUT_MS)
    },
    clear() {
      clearTimeout(timer)
    }
  }
}

/**
 * @param {import('electron').WebContents} sender
 * @param {Inflight} entry
 * @param {string} piece
 * @param {'content'|'reasoning'} [kind]
 */
function emitDelta(sender, entry, piece, kind) {
  if (!sender || sender.isDestroyed?.()) return
  sender.send('chat:delta', {
    reqId: entry.reqId,
    conversationId: entry.conversationId,
    text: piece,
    kind: kind === 'reasoning' ? 'reasoning' : 'content'
  })
}

/**
 * @param {import('electron').WebContents} sender
 * @param {string} conversationId
 * @param {string} title
 */
function emitTitle(sender, conversationId, title) {
  if (!sender || sender.isDestroyed?.()) return
  sender.send('chat:title', { conversationId, title })
}

/**
 * 中斷／逾時／網路錯誤；已收到的部分內容仍要存檔
 * @param {any} error
 * @param {Inflight} entry
 * @param {string} conversationId
 * @param {{ partial: string, reasoning: string, tokens: number, model: string, startedAt: number }} acc
 */
async function handleStreamError(error, entry, conversationId, acc) {
  if (acc.partial || acc.reasoning) {
    await chatStore.appendMessage(conversationId, 'assistant', acc.partial, replyMeta(acc))
  }
  if (error?.name === 'AbortError') {
    if (entry.reason === 'timeout') return { ok: false, error: '回應逾時', aborted: true }
    return { ok: true, content: acc.partial, aborted: true }
  }
  if (error?.code === 'UPSTREAM_ERROR') return { ok: false, error: `供應商中途回報錯誤${error.status ? `（${error.status}）` : ''}，回覆沒有完成` }
  if (error?.code === 'SSE_TOO_LONG') return { ok: false, error: '回應資料過大，內容已截斷' }
  console.error('[chat] stream request failed')
  return { ok: false, error: '連線失敗：請檢查 API 設定與網路狀態' }
}

/**
 * 中斷請求
 * @param {string} [reqId] 不給則中斷全部
 * @returns {boolean}
 */
function abort(reqId) {
  let hit = false
  for (const entry of inflight.values()) {
    if (reqId && entry.reqId !== reqId) continue
    entry.reason = 'user'
    entry.controller.abort()
    hit = true
  }
  return hit
}

/**
 * 中斷某個對話的請求（刪對話前用）
 * @param {string} conversationId
 * @returns {boolean}
 */
function abortConversation(conversationId) {
  const entry = inflight.get(conversationId)
  return entry ? abort(entry.reqId) : false
}

/**
 * @param {string} [conversationId] 不給＝有沒有任何請求進行中
 * @returns {boolean}
 */
function isBusy(conversationId) {
  return conversationId === undefined ? inflight.size > 0 : inflight.has(conversationId)
}

/** 正在回應的對話 id（側欄狀態用） @returns {string[]} */
function activeConversationIds() {
  return [...inflight.keys()]
}

module.exports = {
  setStore,
  setLocalSource,
  send,
  abort,
  abortConversation,
  isBusy,
  activeConversationIds,
  buildMessages,
  sanitizePrompts,
  sanitizeProviders,
  allProviders,
  textProviders,
  LOCAL_PROVIDER_ID,
  providerFromLegacy,
  readProvider,
  readConfig,
  readTranslateConfig,
  extractDelta,
  DEFAULT_CHAT_API_URL,
  DEFAULT_CHAT_MODEL,
  MAX_INPUT_CHARS,
  MAX_CONTEXT_CHARS,
  MAX_PROMPT_CONTENT,
  MAX_PROVIDERS,
  MAX_PROVIDER_MODELS
}
