'use strict'

/**
 * Axon 端到端語音引擎（薄轉接層）：
 * - 透過模型設定裡的「即時語音」模型連線（預設 OpenRouter Realtime，OpenAI Realtime WebSocket 協定）
 * - 雙向 24kHz PCM16 串流＋即時插話打斷（barge-in）＋AI／使用者逐字稿即時更新
 * - 不設靜音自動掛斷：只有使用者按下停止、語音明確要求結束（end_voice）或關閉視窗時才切斷
 * - 工具分工：短事直接答／查網路／看螢幕，長事用 ask_agent 交給主對話 Pi Agent，做完自動念出結果
 */

const crypto = require('crypto')
const { WebSocket } = require('undici')
const { realtimeUrlOf } = require('./config')
const { friendlyError } = require('./items')
const { HAS_HIDDEN_DESKTOP, HAS_MIROXEN, HAS_PDF_TRANSLATE, HIDDEN_DESKTOP } = require('./scope')
const { createWebSearch } = require('./web-search')

const TRANSCRIPT_FLUSH_MS = 45
const END_VOICE_DRAIN_MS = 2200
/** 前面的招呼與後面的語助詞不影響意思 */
const END_LEAD = '(?:好(?:了|的|啦|喔)?|嗯|啊|喔|ok|okay|那就?|行|[謝谢]{2}你?|感[謝谢]你?|[沒没]事了|axon)*'
const END_TAIL = '(?:了|吧|囉|啰|啦|喔|哦|[謝谢]{2}你?|掰掰|拜拜|再[見见]|bye)*'
const END_TALK = '(?:[語语]音|通[話话]|[對对][話话])'
const END_PHRASE_RE = new RegExp(`^${END_LEAD}(?:${[
  `你?(?:可以)?(?:先)?(?:退下|[關关]掉|[關关][閉闭]|[掛挂][斷断]|收[起][來来])${END_TALK}?`,
  `${END_TALK}(?:可以)?(?:[關关]掉|[關关][閉闭]|[結结]束|[掛挂][斷断])`, `(?:[結结]束|停止)${END_TALK}`,
  '先[這这][樣样]', '不用再?[聽听]了', '掰掰', '拜拜', '再[見见]', 'bye(?:bye)?', 'goodbye'
].join('|')})${END_TAIL}$`, 'i')

/**
 * 使用者是不是明確要掛斷語音（保險用：模型可能口頭說了再見卻漏叫 end_voice）。
 * 整句都是掛斷的意思才算：「關掉手勢」「先這樣寫就好」是在講別的事，交給模型判斷。
 */
function isExplicitEndUtterance(raw) {
  const said = String(raw || '').replace(/[\s，,。.！!、~～]+/g, '')
  return said.length <= 26 && END_PHRASE_RE.test(said)
}
const MAX_AUTO_RECONNECTS = 6
const RECONNECT_DELAYS_MS = [500, 1000, 1800, 2800, 4200, 6000]
const MAX_START_RETRIES = 2
const MAX_AUDIO_CHUNK_CHARS = 512 * 1024
const MAX_TOOL_OUTPUT = 6000
/** 靜音超過 25 秒送 1 幀 50ms 極小靜音心跳（每分鐘 ~3 tokens），防 OpenRouter idle_timeout 主動斷線 */
const KEEPALIVE_SILENCE_MS = 25_000
const KEEPALIVE_SILENCE_CHUNK = Buffer.alloc(2400).toString('base64')
/** 上游可自動重連恢復的瞬斷錯誤碼（不誤彈紅字、由緊接的 close 自動無縫接回） */
const RECOVERABLE_UPSTREAM_CODES = new Set(['provider_closed', 'idle_timeout', 'session_expired', 'server_error', 'internal_error'])
const IDLE_RESET_CODES = new Set(['idle_timeout', 'session_expired'])
const MAX_FREE_IDLE_RESETS = 2
const GATE_PRE_ROLL = 3 // 開口前保留 300ms（3 × 100ms），避免吃掉第一個字
const GATE_HANGOVER = 15 // 說完後多送 1.5 秒尾段靜音，讓模型自然判定說完（End-of-Turn）
const GATE_MIN_RMS = 0.011
const GATE_FLOOR_MIN = 0.003
const GATE_FLOOR_MAX = 0.03
const ROTATE_INPUT_TOKENS = 36000 // 單條連線輸入上下文達 36K 時，於靜音空檔無縫輪換避免二次膨脹
const ROTATE_MAX_MS = 10 * 60 * 1000
const ROTATE_MIN_TURNS = 4
const ROTATE_QUIET_MS = 2500
const ROTATE_RETRY_MS = 2000

/** 計算 base64 PCM16（little-endian）音訊區塊的正規化 RMS（0～1） */
function pcm16Rms(base64Pcm) {
  const buf = Buffer.from(base64Pcm, 'base64')
  const count = Math.floor(buf.length / 2)
  if (!count) return 0
  let sumSq = 0
  for (let i = 0; i < count; i += 1) {
    const s = buf.readInt16LE(i * 2) / 32768
    sumSq += s * s
  }
  return Math.sqrt(sumSq / count)
}

/**
 * 本機靜音過濾（Noise Gate）：
 * - 沒講話時不往雲端送空白音訊（大幅省下 1,500 audio tokens／分鐘的隱藏開銷）
 * - 偵測到開口立刻補送前 300ms 緩衝，說完多送 1.5 秒尾音讓 Gemini VAD 穩定觸發回覆
 */
function createSilenceGate() {
  let noiseFloor = 0.007
  let hangover = 0
  let speaking = false
  /** @type {string[]} */
  let preRoll = []
  return {
    reset() {
      noiseFloor = 0.007
      hangover = 0
      speaking = false
      preRoll = []
    },
    /** 本機此刻是否正偵測到使用者開口 */
    isSpeaking: () => speaking,
    /** @param {string} chunk @returns {string[]} 這次要送出的音訊區塊（空陣列＝靜音略過） */
    feed(chunk) {
      const rms = pcm16Rms(chunk)
      const threshold = Math.max(GATE_MIN_RMS, noiseFloor * 2.5)
      if (rms >= threshold) {
        const out = hangover === 0 && preRoll.length ? [...preRoll, chunk] : [chunk]
        preRoll = []
        hangover = GATE_HANGOVER
        speaking = true
        return out
      }
      speaking = false
      if (hangover > 0) {
        hangover -= 1
        return [chunk]
      }
      noiseFloor = Math.max(GATE_FLOOR_MIN, Math.min(GATE_FLOOR_MAX, noiseFloor * 0.96 + rms * 0.04))
      preRoll.push(chunk)
      if (preRoll.length > GATE_PRE_ROLL) preRoll.shift()
      return []
    }
  }
}

const VOICE_TOOLS = Object.freeze([
  {
    type: 'function',
    name: 'ask_agent',
    description: `把需要背景助手執行的事交給目前對話的 Agent（你負責聊天與看螢幕，它負責動手做）。它具備完整能力：在實體螢幕畫發光框標出目標（highlight_screen）、Computer Use 直接操控電腦與網頁（不用先叫 look_at_screen；背景多開瀏覽器 cua_browser、背景不搶滑鼠視窗操作與跨螢幕前景接管 cua_desktop）、開啟多個可互相溝通的子代理平行協作（spawn_subagent）、讀寫本機檔案與執行指令、讀 PDF／Office 文件、雲端生圖${HAS_MIROXEN ? '／本機 Miroxen 生圖生影片' : ''}與找圖、長期記憶與早年對話搜尋、定時提醒與排程、跨頻道讀取與發訊息、操控整個 AxonDeck（改設定／主題、開關與載卸 Local SI 模型${HAS_MIROXEN ? '、本機 Miroxen 生圖生影片' : ''}、錄音轉文字、TTS 朗讀、翻譯${HAS_PDF_TRANSLATE ? '／PDF 翻譯' : ''}、查電腦溫度與使用時長、查 AI 額度／花費、切 App 頁面）以及外部 MCP／Skills。呼叫後立刻口頭說已交辦，完成後系統會把結果回傳給你。`,
    parameters: {
      type: 'object',
      properties: { task: { type: 'string', description: '給背景助手的完整自足任務描述：寫清楚使用者要什麼、目標長相與所在螢幕／視窗、以及任何限制條件' } },
      required: ['task']
    }
  },
  {
    type: 'function',
    name: 'agent_status',
    description: '查詢背景助手現在是不是在忙、正在跑哪個工具、做到哪一步，或有沒有問題正在等使用者口頭回答。',
    parameters: {
      type: 'object',
      properties: { scope: { type: 'string', description: '選填，留空即可' } }
    }
  },
  {
    type: 'function',
    name: 'steer_agent',
    description: '背景助手正在做事時，把使用者的補充要求、修正方向或新條件即時插話送給它。',
    parameters: {
      type: 'object',
      properties: { instruction: { type: 'string', description: '要補充或調整的具體指示' } },
      required: ['instruction']
    }
  },
  {
    type: 'function',
    name: 'answer_agent',
    description: '當背景助手暫停並透過你向使用者發問或請求確認（例如選項選擇、危險動作確認）時，把使用者的口頭回答傳回給背景助手讓它繼續執行。一定要等使用者親口回答才呼叫。',
    parameters: {
      type: 'object',
      properties: { reply: { type: 'string', description: '使用者說的原話，一字不改；不要自己改寫成「同意」' } },
      required: ['reply']
    }
  },
  {
    type: 'function',
    name: 'stop_agent',
    description: '立刻停止目前正在背景執行的助手任務。',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', description: '選填：停止原因' } }
    }
  },
  {
    type: 'function',
    name: 'look_at_screen',
    description: '看使用者的畫面。留空＝優先看扭頭跟隨偵測到使用者正看著的螢幕（沒開跟隨時看滑鼠所在螢幕）；也可填「螢幕1」「螢幕2」「左邊螢幕」「右邊螢幕」「上方螢幕」「下方螢幕」「主螢幕」看整塊螢幕，或填視窗標題關鍵字看單一視窗。預設只看一眼（duration_seconds 留空或 0）；使用者明確說要看多久就填對應秒數（10～3600 秒）；使用者說「一直看／持續盯著／陪我看遊戲」但沒講結束時間就填 -1（系統會在完全無對話且畫面也沒變化達 5 分鐘時自動關閉）。已經在持續看時，使用者說換看另一塊螢幕，再次呼叫並指定新螢幕即可無縫切換。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '選填：留空或「螢幕1」「螢幕2」看整塊螢幕；或填視窗關鍵字看單一視窗' },
        duration_seconds: { type: 'integer', description: '選填：0 或留空＝只看一眼（若已在持續看則延續原模式切換螢幕）；10～3600＝明確指定看幾秒；-1＝一直看（直到叫停，或完全無對話且畫面靜止 5 分鐘自動停止）' }
      }
    }
  },
  {
    type: 'function',
    name: 'stop_watching_screen',
    description: '提早停止持續看畫面並關掉螢幕邊框。當剛剛看畫面的事告一段落、使用者轉聊別的話題，或說不用看了時呼叫，避免白白消耗畫面額度。',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', description: '停止原因' } }
    }
  },
  {
    type: 'function',
    name: 'web_search',
    description: '上網查詢即時新聞、天氣、價格、版本或你沒把握的事實。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: '搜尋關鍵字' } },
      required: ['query']
    }
  },
  {
    type: 'function',
    name: 'end_voice',
    description: '只有在使用者明確說要結束語音、退下、可以退下了、關掉、可以關掉了、掛斷、先這樣、不用聽了、掰掰、再見時才呼叫。注意：光用嘴巴說再見不會掛斷也不會關閉視窗，一定要呼叫 end_voice 才會真正結束並收起懸浮彈窗！平時使用者停頓思考不要呼叫。',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', description: '結束原因' } }
    }
  }
])

function buildInstructions({ threadLabel, isMain, globalMemory, threadMemory, channelsSummary, recentSummary, screensSummary }) {
  const where = isMain ? '「主對話」' : `頻道「# ${threadLabel || ''}」`
  const parts = [
    `你是 Axon 的即時語音前端（Live），正透過語音跟使用者在${where}對話，背後隨時有一位全能的背景助手（Agent）跟你協同運作。`,
    '說話原則：\n- 一律用繁體中文、臺灣用語、自然口語，講重點不要長篇大論，除非對方要求展開。\n- 不要唸出 Markdown 符號、程式碼、網址全文或工具名稱。\n- 使用者有時會停下來沉思，這很正常，不要自己主動掛斷；但只要對方明確說「結束語音、你可以退下了、可以關掉了、關掉、掛斷、先這樣、不用聽了、掰掰、再見」，就一定要立刻呼叫 end_voice 工具再簡短道別一句（不呼叫 end_voice 系統就不會掛斷也不會收起懸浮彈窗）。\n- 如果系統持續送入螢幕即時畫面（例如使用者正在玩遊戲或看文件），不要每一張圖都主動搶話；只有使用者問你或需要幫忙時，直接依據最新看到的畫面回答。',
    `Live × 背景助手協同規則（必守）：\n1. 你自己直接處理的事：\n   - 閒聊、解釋概念、快速問答。\n   - 查即時資訊（新聞、天氣、價格、版本）→ web_search。\n   - 看螢幕／換螢幕／持續看畫面 → look_at_screen（給「螢幕1」「螢幕2」或視窗名，不可憑記憶猜）。只問畫面有什麼填 0 或留空；指定秒數填 10～3600；說「一直看／陪玩遊戲」填 -1；話題結束呼叫 stop_watching_screen 關掉邊框。\n2. 必須立刻呼叫 ask_agent 交給背景助手的事（絕對不要自己拒絕說「做不到」或「背景助手沒這功能」）：\n   - 在螢幕上「框起來／標出來／指給使用者看」某個按鈕、圖示或區域（背景助手有 highlight_screen 可直接在實體螢幕畫發光框）→ 寫明目標外觀與在哪塊螢幕，馬上交辦。\n   - 接管操作電腦或網頁（Computer Use）：當使用者主動要求「幫我點／操作／填表／去背景逛網頁或開軟體跑任務／幫我玩遊戲」，或其他工具搞不定時，**直接呼叫 ask_agent 交給背景助手（不用先呼叫 look_at_screen 看畫面）**；背景助手會直接啟用 Computer Use（網頁走背景瀏覽器、系統桌面軟體走${HAS_HIDDEN_DESKTOP ? ` ${HIDDEN_DESKTOP}或` : ''}背景視窗直控，支援多開並行不搶滑鼠；遊戲或指定前景畫面才跨螢幕接管並亮起發光游標與頂部 HUD）。\n   - 檔案與電腦操作：讀寫檔案、跑指令、寫程式、讀 PDF／Word／Excel／簡報、生圖或找真實照片、做圖表或輸出成品檔。\n   - 記憶、歷史與排程：記住偏好（remember）、寫頻道筆記、翻找更早以前的對話原文、設定或取消定時提醒／排程任務。\n   - 跨頻道協作：查詢主對話與各頻道狀態、讀取別的頻道內容、往指定頻道或主對話傳訊息派活。\n   - 操控整個 AxonDeck 應用程式：讀改設定與主題、開關與載卸 Local SI 本機模型${HAS_MIROXEN ? '、用本機 Miroxen 生成圖片或影片（axondeck_imagegen）' : ''}、錄音轉文字、Edge／Breeze 朗讀或輸出音檔、翻譯${HAS_PDF_TRANSLATE ? '與 PDF 翻譯' : ''}、查 CPU／GPU 溫度與軟體使用時長、查各家 AI 額度與花費、切換 App 頁面或開內建瀏覽器／檔案頁。\n   - 使用者已安裝的 MCP 伺服器與 Skills。\n3. 協同配合節奏：\n   - 呼叫 ask_agent 時，task 要寫成完整指令（包含你剛剛在畫面上看到的關鍵線索與螢幕編號），不要只丟半句；呼叫完立刻簡短口頭回「好，我馬上幫你處理／框出來」。\n   - 使用者追問進度→呼叫 agent_status；中途改需求或加條件→呼叫 steer_agent；喊停→呼叫 stop_agent。\n   - 收到系統轉來背景助手的提問或確認時，立刻口頭轉問使用者，等使用者口頭回答後呼叫 answer_agent 回傳讓助手繼續。\n   - 收到背景助手完成回報時，用 1～3 句自然口語把結果念給使用者聽。`
  ]
  if (screensSummary) parts.push(`螢幕配置：${screensSummary}`)
  if (channelsSummary) parts.push(`主對話與現有頻道目錄（含名稱與實際路徑）：\n${channelsSummary}`)
  if (globalMemory) parts.push(`使用者長期記憶：\n${globalMemory}`)
  if (threadMemory) parts.push(`${where}的工作紀錄：\n${threadMemory}`)
  if (recentSummary) parts.push(`剛剛${where}的最後幾句（讓你接得上話題）：\n${recentSummary}`)
  return parts.join('\n\n')
}

function buildSessionPayload(instructions, { compat = false, voice = '', openRouter = true } = {}) {
  // OpenRouter 的 Gemini Live 原生內建 VAD，送 turn_detection 會觸發 Google 1007 關閉連線
  const inputAudio = { format: { type: 'audio/pcm', rate: 24000 } }
  if (!openRouter) inputAudio.turn_detection = { type: 'server_vad', create_response: true, interrupt_response: true }
  if (!compat) inputAudio.transcription = {}
  const outputAudio = { format: { type: 'audio/pcm', rate: 24000 } }
  if (!compat && voice) outputAudio.voice = voice
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      instructions,
      output_modalities: compat ? ['audio'] : ['audio', 'text'],
      audio: {
        input: inputAudio,
        output: outputAudio
      },
      tools: VOICE_TOOLS
    }
  }
}

/**
 * @param {{
 *   onVoice: (payload: any) => void,
 *   onItems: (items: any[]) => void,
 *   onRecord: (entry: { role: 'user' | 'assistant', text: string, timestamp: number, modelId: string }) => Promise<void>,
 *   getContext: () => Promise<{ globalMemory: string, mainMemory: string, recentSummary: string, searchKeys: any }>,
 *   askAgent: (task: string) => Promise<string>,
 *   agentStatus: () => string,
 *   steerAgent: (instruction: string) => Promise<string>,
 *   stopAgent: () => Promise<string>,
 *   lookAtScreen: (opts: { target: string, durationSeconds: number }) => Promise<{ text: string, data: string, watchingSeconds?: number }>,
 *   stopWatchingScreen?: () => string | Promise<string>
 * }} deps
 */
function createVoiceLive(deps) {
  /** @type {WebSocket | null} */
  let ws = null
  let status = 'idle' // idle | connecting | reconnecting | listening | speaking | working
  let activeModel = null
  let activeVoice = ''
  let instructions = ''
  let configured = false
  let sessionUpdateSent = false
  let retriedCompat = false
  let closingByUser = false
  let pendingCloseAfterReply = false
  let idleClosing = false
  let consecutiveIdleResets = 0
  let needsWatchResync = false
  let activeToolCalls = 0
  let reconnectAttempts = 0
  let reconnectTimer = null
  let drainTimer = null
  let cancelPendingOpen = null
  let agentDelegated = false
  /** 連線還沒接好時要說的話，接好再補送 @type {string[]} */
  let pendingNotes = []
  let aiTurn = null
  let userTurn = null
  let aiFlushTimer = null
  let userFlushTimer = null
  let searchKeys = {}
  let priorCostDollars = 0
  let connCostDollars = 0
  let connInputTokens = 0
  let connTurns = 0
  let connOpenedAt = 0
  let rotationCount = 0
  let rotating = false
  let rotationTimer = null
  let lastActivityAt = 0
  let lastWireSentAt = 0
  const now = deps.now || Date.now
  const rotCfg = {
    inputTokens: deps.rotationConfig?.inputTokens ?? ROTATE_INPUT_TOKENS,
    maxMs: deps.rotationConfig?.maxMs ?? ROTATE_MAX_MS,
    minTurns: deps.rotationConfig?.minTurns ?? ROTATE_MIN_TURNS,
    quietMs: deps.rotationConfig?.quietMs ?? ROTATE_QUIET_MS,
    retryMs: deps.rotationConfig?.retryMs ?? ROTATE_RETRY_MS
  }
  const webSearch = createWebSearch({ keys: () => searchKeys })
  const pendingCalls = new Map()
  const silenceGate = createSilenceGate()

  const totalCostDollars = () => Math.round((priorCostDollars + connCostDollars) * 1e6) / 1e6
  const markActivity = () => {
    lastActivityAt = now()
    deps.onActivity?.()
  }
  const emitCost = () => {
    deps.onVoice({
      type: 'cost',
      costDollars: totalCostDollars(),
      inputTokens: connInputTokens,
      rotations: rotationCount
    })
  }
  const shouldRotate = () => {
    if (!activeModel || rotating || pendingCloseAfterReply) return false
    if (connInputTokens >= rotCfg.inputTokens) return true
    return connOpenedAt > 0 && connTurns >= rotCfg.minTurns && (now() - connOpenedAt) >= rotCfg.maxMs
  }

  const emitStatus = (next, extra = {}) => {
    status = next
    deps.onVoice({ type: 'status', status, model: activeModel?.id || '', costDollars: totalCostDollars(), rotations: rotationCount, ...extra })
  }

  function sendJson(obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(obj))
      lastWireSentAt = now()
      return true
    } catch { return false }
  }

  function flushAi(final = false) {
    clearTimeout(aiFlushTimer)
    aiFlushTimer = null
    if (!aiTurn) return
    const text = aiTurn.text
    if (text.trim()) {
      deps.onItems([{ key: aiTurn.key, type: 'text', at: aiTurn.at, text }])
      deps.onVoice({ type: 'transcript', role: 'assistant', key: aiTurn.key, text, done: final })
    }
    if (final) {
      const done = aiTurn
      aiTurn = null
      if (done.text.trim()) {
        void deps.onRecord({ role: 'assistant', text: done.text.trim(), timestamp: done.at, modelId: activeModel?.id || '' })
          .catch((err) => console.warn('[axon-voice] record assistant:', err?.code || 'ERR'))
      }
    }
  }

  function flushUser(final = false) {
    clearTimeout(userFlushTimer)
    userFlushTimer = null
    if (!userTurn) return
    const text = userTurn.text
    if (text.trim()) {
      deps.onItems([{ key: userTurn.key, type: 'user', at: userTurn.at, text, quotes: [], from: '', files: [], images: [] }])
      deps.onVoice({ type: 'transcript', role: 'user', key: userTurn.key, text, done: final })
    }
    if (final) {
      const done = userTurn
      userTurn = null
      if (done.text.trim()) {
        void deps.onRecord({ role: 'user', text: done.text.trim(), timestamp: done.at, modelId: activeModel?.id || '' })
          .catch((err) => console.warn('[axon-voice] record user:', err?.code || 'ERR'))
      }
    }
  }

  function appendAiTranscript(delta, fullText = '') {
    if (!aiTurn) {
      const at = Date.now()
      aiTurn = { at, key: `a${at}-0`, text: '' }
    }
    if (fullText) aiTurn.text = fullText
    else if (delta) aiTurn.text += delta
    if (!aiFlushTimer) aiFlushTimer = setTimeout(() => flushAi(false), TRANSCRIPT_FLUSH_MS)
  }

  function appendUserTranscript(delta, fullText = '') {
    if (!userTurn) {
      const at = Date.now()
      userTurn = { at, key: `u${at}`, text: '' }
    }
    if (fullText) userTurn.text = fullText
    else if (delta) userTurn.text += delta
    if (!userFlushTimer) userFlushTimer = setTimeout(() => flushUser(false), TRANSCRIPT_FLUSH_MS)
  }

  async function runTool(callId, name, rawArgs) {
    let args = {}
    try { args = rawArgs ? JSON.parse(rawArgs) : {} } catch { args = {} }
    activeToolCalls += 1
    markActivity()
    emitStatus('working', { tool: name })
    let output = ''
    try {
      if (name === 'ask_agent') {
        agentDelegated = true
        output = await deps.askAgent(String(args.task || '').trim())
      } else if (name === 'agent_status') {
        output = deps.agentStatus()
      } else if (name === 'steer_agent') {
        agentDelegated = true
        output = await deps.steerAgent(String(args.instruction || '').trim())
      } else if (name === 'answer_agent') {
        agentDelegated = true
        output = deps.answerAgent ? await deps.answerAgent(String(args.reply || '').trim()) : '目前沒有等待回答的問題。'
      } else if (name === 'stop_agent') {
        output = await deps.stopAgent()
      } else if (name === 'web_search') {
        const rows = await webSearch.search(String(args.query || '').trim())
        output = rows.length
          ? rows.slice(0, 5).map((r, i) => `${i + 1}. ${r.title}${r.date ? ` (${r.date})` : ''}：${r.text}`).join('\n')
          : '目前搜不到相關資料，請如實告知使用者。'
      } else if (name === 'look_at_screen') {
        const target = String(args.target || '')
        const durationSeconds = Number(args.duration_seconds) || 0
        const shot = await deps.lookAtScreen({ target, durationSeconds })
        sendJson({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${shot.data}` }]
          }
        })
        await new Promise((resolve) => setTimeout(resolve, 60))
        if (shot.watchingSeconds < 0) {
          output = `已截取畫面並送進對話（${shot.text}），接下來會持續看著這個畫面（畫面有明顯變動才更新；若完全沒有對話且畫面也沒變化一段時間，系統會自動關閉，也可以隨時叫你停或換螢幕）。請只回答一次就好。`
        } else if (shot.watchingSeconds > 0) {
          output = `已截取畫面並送進對話（${shot.text}），接下來會持續看這個畫面約 ${shot.watchingSeconds} 秒（畫面有明顯變動才更新，時間到自動停止；提早不需要可呼叫 stop_watching_screen）。請只回答一次就好。`
        } else {
          output = `已截取畫面並送進對話（${shot.text}），請直接根據這張圖簡短回答使用者一次即可。`
        }
      } else if (name === 'stop_watching_screen') {
        output = deps.stopWatchingScreen ? await deps.stopWatchingScreen() : '已停止持續看畫面。'
      } else if (name === 'end_voice') {
        pendingCloseAfterReply = true
        clearTimeout(drainTimer)
        drainTimer = null
        output = '已收到結束語音指示，請簡短自然道別一句，講完系統會自動結束語音通話。'
      } else {
        output = `不支援的工具：${name}`
      }
    } catch (error) {
      output = `執行失敗：${error?.userMessage || friendlyError(error?.message)}`
    } finally {
      activeToolCalls = Math.max(0, activeToolCalls - 1)
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    sendJson({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: callId, output: String(output).slice(0, MAX_TOOL_OUTPUT) }
    })
    sendJson({ type: 'response.create' })
    if (status === 'working' && activeToolCalls === 0) emitStatus('listening')
  }

  function handleMessage(raw) {
    let event
    try { event = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) } catch { return }
    const type = event?.type || ''

    if (type === 'session.created') {
      if (!configured && !sessionUpdateSent) {
        sessionUpdateSent = true
        sendJson(buildSessionPayload(instructions, { compat: false, voice: activeVoice, openRouter: Boolean(activeModel?.openRouter) }))
      }
      return
    }
    if (type === 'session.updated') {
      configured = true
      reconnectAttempts = 0
      idleClosing = false
      connOpenedAt = now()
      lastWireSentAt = connOpenedAt
      const wasRotated = rotating || needsWatchResync
      rotating = false
      needsWatchResync = false
      silenceGate.reset()
      emitStatus('listening')
      if (totalCostDollars() > 0) emitCost()
      if (wasRotated) deps.onSessionRotated?.()
      if (pendingNotes.length) sendNote(pendingNotes.splice(0).join('\n\n'))
      return
    }
    if (type === 'openrouter.session.cost') {
      const c = Number(event.cost_dollars)
      if (Number.isFinite(c) && c >= 0) {
        connCostDollars = c
        emitCost()
      }
      return
    }
    if (type === 'input_audio_buffer.speech_started') {
      markActivity()
      // 已經進入道別準備掛斷時，不被喇叭回音取消掛斷
      if (drainTimer || pendingCloseAfterReply) return
      deps.onVoice({ type: 'interrupt' })
      flushAi(true)
      emitStatus('listening')
      return
    }
    if (type === 'conversation.item.input_audio_transcription.delta') {
      markActivity()
      appendUserTranscript(String(event.delta || ''))
      return
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      markActivity()
      const finalUserText = String(event.transcript || '').trim()
      appendUserTranscript('', finalUserText)
      flushUser(true)
      if (!pendingCloseAfterReply && isExplicitEndUtterance(finalUserText)) {
        pendingCloseAfterReply = true
        // 若模型已先說完道別才收到轉錄定稿，或模型靜默不回應，保底在幾秒內掛斷並收起彈窗
        if (status !== 'speaking' && !drainTimer) {
          drainTimer = setTimeout(() => stop('user_voice'), END_VOICE_DRAIN_MS + 2500)
        }
      }
      return
    }
    if (type === 'response.output_audio.delta' || type === 'response.audio.delta') {
      const b64 = String(event.delta || '')
      if (b64) {
        if (pendingCloseAfterReply && drainTimer) {
          clearTimeout(drainTimer)
          drainTimer = null
        }
        if (status !== 'speaking') emitStatus('speaking')
        deps.onVoice({ type: 'audio', data: b64 })
      }
      return
    }
    if (
      type === 'response.output_audio_transcript.delta' ||
      type === 'response.audio_transcript.delta' ||
      type === 'response.output_text.delta' ||
      type === 'response.text.delta'
    ) {
      if (pendingCloseAfterReply && drainTimer) {
        clearTimeout(drainTimer)
        drainTimer = null
      }
      if (status !== 'speaking') emitStatus('speaking')
      appendAiTranscript(String(event.delta || ''))
      return
    }
    if (
      type === 'response.output_audio_transcript.done' ||
      type === 'response.audio_transcript.done' ||
      type === 'response.output_text.done' ||
      type === 'response.text.done'
    ) {
      const full = String(event.transcript || event.text || '')
      if (full) appendAiTranscript('', full)
      flushAi(true)
      return
    }
    if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
      pendingCalls.set(event.item.call_id || event.item.id, { name: event.item.name, args: '' })
      return
    }
    if (type === 'response.function_call_arguments.delta') {
      const entry = pendingCalls.get(event.call_id)
      if (entry) entry.args += String(event.delta || '')
      return
    }
    if (type === 'response.function_call_arguments.done') {
      const entry = pendingCalls.get(event.call_id)
      pendingCalls.delete(event.call_id)
      const name = event.name || entry?.name || ''
      const args = event.arguments ?? entry?.args ?? ''
      if (name && event.call_id) void runTool(event.call_id, name, args)
      return
    }
    if (type === 'response.done' || type === 'response.cancelled') {
      flushAi(true)
      markActivity()
      const inp = Number(event.response?.usage?.input_tokens) || 0
      if (inp > 0) connInputTokens = inp
      if (type === 'response.done') connTurns += 1
      if (pendingCloseAfterReply) {
        clearTimeout(drainTimer)
        drainTimer = setTimeout(() => stop('user_voice'), END_VOICE_DRAIN_MS)
        return
      }
      if (status !== 'idle') emitStatus('listening')
      if (shouldRotate()) scheduleIdleRotation()
      return
    }
    if (type === 'error') {
      const code = String(event.error?.code || event.error?.type || '')
      // idle_timeout / provider_closed 等瞬斷交給接下來的 close 自動無縫重連，不在畫面上誤彈紅字
      if (RECOVERABLE_UPSTREAM_CODES.has(code)) {
        if (IDLE_RESET_CODES.has(code)) idleClosing = true
        console.warn('[axon-voice] recoverable upstream error:', code)
        return
      }
      if (!configured && !retriedCompat) {
        retriedCompat = true
        sessionUpdateSent = true
        sendJson(buildSessionPayload(instructions, { compat: true, voice: '', openRouter: Boolean(activeModel?.openRouter) }))
        return
      }
      const msg = friendlyError(`${event.error?.status || ''} ${code}`)
      console.warn('[axon-voice] upstream error:', code || 'ERROR')
      deps.onVoice({ type: 'error', message: msg })
    }
  }

  function scheduleIdleRotation() {
    if (rotationTimer || rotating || closingByUser || !activeModel) return
    rotationTimer = setTimeout(() => void rotateSession(), rotCfg.quietMs)
  }

  /** 長通話防上下文二次膨脹：挑完全安靜的空檔重新建立 WebSocket，帶入最新幾句對話摘要無縫接續 */
  async function rotateSession() {
    clearTimeout(rotationTimer)
    rotationTimer = null
    if (closingByUser || !activeModel || rotating || pendingCloseAfterReply) return
    if (status !== 'listening' || pendingCalls.size > 0 || activeToolCalls > 0 || (now() - lastActivityAt) < rotCfg.quietMs) {
      rotationTimer = setTimeout(() => void rotateSession(), rotCfg.retryMs)
      return
    }
    rotating = true
    priorCostDollars += connCostDollars
    connCostDollars = 0
    connInputTokens = 0
    connTurns = 0
    rotationCount += 1
    emitStatus('reconnecting', { rotation: true })
    try {
      const ctx = await deps.getContext()
      if (closingByUser || !activeModel) { rotating = false; return }
      searchKeys = ctx.searchKeys || {}
      instructions = buildInstructions(ctx)
    } catch { /* 取最新上下文失敗仍沿用原 instructions */ }
    const old = ws
    ws = null
    configured = false
    sessionUpdateSent = false
    if (old && (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING)) {
      try { old.close(1000, 'rotate') } catch { /* ignore */ }
    }
    try {
      await openSocket(activeModel, { isReconnect: true })
    } catch {
      rotating = false
      if (!closingByUser) scheduleReconnect(0)
    }
  }

  function scheduleReconnect(code, { freeRetry = false } = {}) {
    ws = null
    configured = false
    sessionUpdateSent = false
    needsWatchResync = true
    // 新連線的花費從零算起，舊的先收進總數，不然畫面上的金額會往回掉
    priorCostDollars += connCostDollars
    connCostDollars = 0
    flushUser(true)
    flushAi(true)
    if (!freeRetry) reconnectAttempts += 1
    const delay = freeRetry ? 300 : RECONNECT_DELAYS_MS[Math.min(reconnectAttempts - 1, RECONNECT_DELAYS_MS.length - 1)]
    console.warn(`[axon-voice] closed (${code}), auto-reconnect #${reconnectAttempts}${freeRetry ? ' (idle)' : ''} in ${delay}ms`)
    emitStatus('reconnecting', { attempt: reconnectAttempts, rotation: freeRetry })
    clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null
      if (closingByUser || !activeModel) return
      // 重連前重讀最新對話摘要與螢幕狀態，避免瞬斷後忘記剛聊過的內容
      try {
        const ctx = await deps.getContext()
        if (closingByUser || !activeModel) return
        searchKeys = ctx.searchKeys || {}
        instructions = buildInstructions(ctx)
      } catch { /* 取脈絡失敗仍沿用原 instructions */ }
      openSocket(activeModel, { isReconnect: true }).catch(() => {
        if (closingByUser) return
        if (reconnectAttempts < MAX_AUTO_RECONNECTS) scheduleReconnect(code)
        else {
          cleanup('reconnect_failed')
          deps.onVoice({ type: 'error', message: '即時語音連線已由伺服器中斷，點麥克風即可重新連線。' })
        }
      })
    }, delay)
  }

  function openSocket(model, { isReconnect = false, silentFail = false } = {}) {
    configured = false
    sessionUpdateSent = false
    retriedCompat = false
    pendingCalls.clear()
    const url = realtimeUrlOf(model)
    const headers = { Authorization: `Bearer ${model.key}` }
    if (model.openRouter) {
      headers['HTTP-Referer'] = 'https://github.com/RX5950XT/AxonDeck'
      headers['X-Title'] = 'AxonDeck'
    }

    return new Promise((resolve, reject) => {
      let settled = false
      const socket = new WebSocket(url, { headers })
      ws = socket
      const settleOk = (val) => {
        if (settled) return
        settled = true
        clearTimeout(openTimer)
        if (cancelPendingOpen === cancelSelf) cancelPendingOpen = null
        resolve(val)
      }
      const settleErr = (err) => {
        if (settled) return
        settled = true
        // 這條已經放棄，重試由叫的人決定；不放手的話隨後的 close 會自己再排一次重連，變成兩條連線
        if (ws === socket) ws = null
        clearTimeout(openTimer)
        if (cancelPendingOpen === cancelSelf) cancelPendingOpen = null
        reject(err)
      }
      const cancelSelf = () => settleOk({ status: 'idle', cancelled: true })
      cancelPendingOpen = cancelSelf

      const openTimer = setTimeout(() => {
        if (settled) return
        try { socket.close() } catch { /* ignore */ }
        settleErr(new Error('語音連線逾時，請檢查網路或模型設定。'))
      }, 15000)

      socket.addEventListener('open', () => {
        if (ws !== socket || closingByUser) { try { socket.close() } catch { /* ignore */ } settleOk({ status: 'idle', cancelled: true }); return }
        // 立刻於 open 送出 session.update，搶在 OpenRouter 把預設 setup 送到 Google 之前（避免 1007 踢斷）
        sessionUpdateSent = true
        sendJson(buildSessionPayload(instructions, { compat: false, voice: activeVoice, openRouter: Boolean(model.openRouter) }))
        settleOk({ status: isReconnect ? 'reconnecting' : 'connecting', model: model.id })
      })

      socket.addEventListener('message', (ev) => {
        if (ws === socket) handleMessage(ev.data)
      })

      socket.addEventListener('error', () => {
        if (closingByUser) { settleOk({ status: 'idle', cancelled: true }); return }
        if (!settled) {
          if (!isReconnect && !silentFail) cleanup('error')
          settleErr(new Error('連不上即時語音模型，請檢查設定 → 模型設定的網址、金鑰與模型名稱。'))
        }
      })

      socket.addEventListener('close', (ev) => {
        if (ws !== socket) return
        if (closingByUser) { settleOk({ status: 'idle', cancelled: true }); return }
        const code = Number(ev.code) || 0
        const reason = `closed_${code}`
        const authDenied = code === 1008 || code === 4001 || code === 4003
        if (!settled) {
          if (!isReconnect && !silentFail) cleanup(reason)
          const message = authDenied ? '金鑰或模型權限被拒，請檢查 OpenRouter API Key（需為 Global 區域）與模型設定。' : `語音連線已關閉（${code || '連線失敗'}）。`
          settleErr(Object.assign(new Error(message), { authDenied }))
          return
        }
        const unexpected = !pendingCloseAfterReply
        const wasIdle = idleClosing
        idleClosing = false
        if (wasIdle && connOpenedAt > 0 && (now() - connOpenedAt) >= 5000) consecutiveIdleResets = 0
        const useFreeIdle = wasIdle && consecutiveIdleResets < MAX_FREE_IDLE_RESETS
        if (useFreeIdle) consecutiveIdleResets += 1
        if (unexpected && !authDenied && activeModel && (useFreeIdle || reconnectAttempts < MAX_AUTO_RECONNECTS)) {
          scheduleReconnect(code, { freeRetry: useFreeIdle })
          return
        }
        cleanup(reason)
        if (unexpected) {
          console.warn('[axon-voice] closed unexpectedly:', code)
          deps.onVoice({ type: 'error', message: authDenied ? '金鑰或模型權限被拒，請檢查設定。' : '即時語音連線已由伺服器中斷，點麥克風即可重新連線。' })
        }
      })
    })
  }

  async function start(model, { voice = '' } = {}) {
    if (status !== 'idle') return { status, model: activeModel?.id || '' }
    activeModel = model
    activeVoice = String(voice || '').trim()
    closingByUser = false
    pendingCloseAfterReply = false
    reconnectAttempts = 0
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    clearTimeout(rotationTimer)
    rotationTimer = null
    agentDelegated = false
    priorCostDollars = 0
    connCostDollars = 0
    connInputTokens = 0
    connTurns = 0
    connOpenedAt = 0
    rotationCount = 0
    rotating = false
    lastActivityAt = now()
    emitStatus('connecting')

    const ctx = await deps.getContext()
    searchKeys = ctx.searchKeys || {}
    instructions = buildInstructions(ctx)
    let lastErr = null
    for (let attempt = 0; attempt <= MAX_START_RETRIES; attempt += 1) {
      if (closingByUser) return { status: 'idle', cancelled: true }
      try {
        return await openSocket(model, { isReconnect: attempt > 0, silentFail: attempt < MAX_START_RETRIES })
      } catch (err) {
        lastErr = err
        if (err?.authDenied || closingByUser || attempt >= MAX_START_RETRIES) {
          cleanup('start_failed')
          throw err
        }
        emitStatus('reconnecting', { attempt: attempt + 1 })
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
      }
    }
    throw lastErr
  }

  function cleanup(reason = '') {
    clearTimeout(drainTimer)
    drainTimer = null
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    clearTimeout(rotationTimer)
    rotationTimer = null
    rotating = false
    flushUser(true)
    flushAi(true)
    const old = ws
    ws = null
    configured = false
    sessionUpdateSent = false
    pendingCloseAfterReply = false
    idleClosing = false
    consecutiveIdleResets = 0
    needsWatchResync = false
    activeToolCalls = 0
    lastWireSentAt = 0
    pendingCalls.clear()
    pendingNotes = []
    silenceGate.reset()
    if (old && (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING)) {
      try { old.close(1000, 'done') } catch { /* ignore */ }
    }
    if (status !== 'idle') emitStatus('idle', { reason })
  }

  function stop(reason = 'user') {
    closingByUser = true
    const cancel = cancelPendingOpen
    cancelPendingOpen = null
    if (cancel) cancel()
    cleanup(reason)
    return { status: 'idle' }
  }

  function sendAudio(base64Pcm) {
    // 一定要等 session.updated 完成才開始送音訊，否則上游容易直接中斷連線
    if (!ws || !configured || ws.readyState !== WebSocket.OPEN) return false
    if (typeof base64Pcm !== 'string' || !base64Pcm || base64Pcm.length > MAX_AUDIO_CHUNK_CHARS) return false
    const chunks = silenceGate.feed(base64Pcm)
    if (!chunks.length) {
      // 靜音省流期間每 25 秒送一幀 50ms 極小靜音心跳，防上游 idle_timeout 踢斷
      if (lastWireSentAt > 0 && (now() - lastWireSentAt) >= KEEPALIVE_SILENCE_MS) {
        return sendJson({ type: 'input_audio_buffer.append', audio: KEEPALIVE_SILENCE_CHUNK })
      }
      return false
    }
    if (silenceGate.isSpeaking()) markActivity()
    let ok = true
    for (const chunk of chunks) {
      if (!sendJson({ type: 'input_audio_buffer.append', audio: chunk })) ok = false
    }
    return ok
  }

  /** 持續看畫面（例如玩遊戲／即時指導）：OpenRouter Gemini Live 走官方 input_video_buffer.append，絕不誤觸發重複回覆 */
  function sendFrame(base64Jpeg) {
    if (!ws || !configured || ws.readyState !== WebSocket.OPEN) return false
    // 工具執行或輪換重連期間暫緩送畫面幀，避免 Gemini Live 拋出 1011
    if (pendingCalls.size > 0 || activeToolCalls > 0 || status === 'working' || rotating) return false
    if (typeof base64Jpeg !== 'string' || !base64Jpeg) return false
    if (activeModel?.openRouter) {
      return sendJson({ type: 'input_video_buffer.append', video: base64Jpeg })
    }
    return sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${base64Jpeg}` }]
      }
    })
  }

  /** 讓模型照這段話開口；連線還沒設定好就送會被上游退掉 */
  function sendNote(note) {
    if (!configured || !ws || ws.readyState !== WebSocket.OPEN) return false
    markActivity()
    const sent = sendJson({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: note }] }
    })
    return sent && sendJson({ type: 'response.create' })
  }

  /** 一定要講到的話：通話還在、只是正在重連的話先留著，接好再講 */
  function say(note) {
    if (status === 'idle') return false
    if (!sendNote(note)) pendingNotes.push(note)
    return true
  }

  /** 主對話 Agent 跑完背景任務時，把結論送進還在通話的語音裡，讓它口頭回報 */
  function notifyAgentDone(summary, failed = false) {
    if (!agentDelegated) return false
    agentDelegated = false
    // 太長就留後面：結論在最後
    const clean = String(summary || '').trim().slice(-3000)
    const note = failed
      ? `[主對話助手剛剛處理工作時遇到問題，請簡短告知使用者：${clean || '沒有完成'}]`
      : `[主對話助手已經完成剛剛交辦的工作，請用自然簡短的繁體中文口語把重點念給使用者聽：\n${clean || '已完成。'}]`
    return say(note)
  }

  /** 使用者動手中止了操控。交辦的工作不一定結束，之後真的做完還是要唸 */
  const notifyAborted = (text) => say(`[${text}請簡短告知使用者已經停手。]`)

  /** 背景助手需要使用者做選擇或安全確認時，透過 Live 口頭轉問，再由 answer_agent 回傳 */
  function notifyAgentAsk({ kind, title, options = [] } = {}) {
    const optLine = Array.isArray(options) && options.length ? ` 選項：${options.join('、')}。` : ''
    const prompt = kind === 'approve'
      ? `[背景助手需要使用者同意一個高風險動作：${title}。請立刻用簡短口語問使用者同不同意，聽到回答後呼叫 answer_agent 回傳。]`
      : `[背景助手有一個問題想請使用者決定：${title}。${optLine}請用簡短口語問使用者，聽到回答後呼叫 answer_agent 回傳。]`
    return say(prompt)
  }

  /** 排程提醒到時間且目前正在語音通話中：讓 Live 直接插一句口頭提醒（不跟 Edge TTS 打架） */
  function injectReminder(text) {
    const clean = String(text || '').trim().slice(0, 400)
    return clean ? sendNote(`[排程提醒時間到了，請用自然簡短的一句繁體中文口語提醒使用者：${clean}]`) : false
  }

  function getState() {
    return {
      active: status !== 'idle',
      status,
      model: activeModel?.id || '',
      costDollars: totalCostDollars(),
      rotations: rotationCount,
      id: crypto.randomBytes(4).toString('hex')
    }
  }

  return { start, stop, sendAudio, sendFrame, notifyAgentDone, notifyAborted, forgetAgentTask: () => { agentDelegated = false }, notifyAgentAsk, injectReminder, getState, isActive: () => status !== 'idle' }
}

module.exports = { createVoiceLive, isExplicitEndUtterance }
