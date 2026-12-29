'use strict'

/**
 * Axon 端到端語音引擎（薄轉接層）：
 * - 透過模型設定裡的「即時語音」模型連線（預設 OpenRouter Realtime，OpenAI Realtime WebSocket 協定）
 * - 雙向 24kHz PCM16 串流＋即時插話打斷（barge-in）＋AI／使用者逐字稿即時更新
 * - 按下就開始收音，還沒接通時講的先留著，接通立刻補送
 * - 不設靜音自動掛斷：只有使用者按下停止、語音明確要求結束（end_voice）或關閉視窗時才切斷
 * - 語音端只當溝通橋樑：查證、判斷、看畫面、動手都用 ask_agent 交給主對話 Pi Agent，做完自動念出結果；
 *   它該交辦卻自己答的時候，由 `voice-handoff.js` 直接替它交辦
 * - 系統要它開口的話（答案、提問、提醒）先排隊，等雙方都講完才送：插在它講到一半時，上游會把那句切掉
 */

const crypto = require('crypto')
const { WebSocket } = require('undici')
const { realtimeUrlOf } = require('./config')
const { friendlyError } = require('./items')
const { dial } = require('./voice-dial')
const { createSilenceGate } = require('./voice-gate')
const { handoffNote, needsHandoff, wantsWatching } = require('./voice-handoff')
const { buildInstructions, buildSessionPayload } = require('./voice-session')
const { tidyTranscript, isExplicitEndUtterance } = require('./voice-text')

const TRANSCRIPT_FLUSH_MS = 45
const END_VOICE_DRAIN_MS = 2200
const MAX_AUTO_RECONNECTS = 6
/** 第一次馬上接，撥號那邊已經會自己補撥 */
const RECONNECT_DELAYS_MS = [0, 1000, 1800, 2800, 4200, 6000]
/** 還沒接通時先留著的聲音，最多 30 秒（每塊 100 毫秒） */
const MAX_WAITING_AUDIO = 300
const MAX_AUDIO_CHUNK_CHARS = 512 * 1024
const MAX_TOOL_OUTPUT = 6000
/** 靜音超過 25 秒送 1 幀 50ms 極小靜音心跳（每分鐘 ~3 tokens），防 OpenRouter idle_timeout 主動斷線 */
const KEEPALIVE_SILENCE_MS = 25_000
const KEEPALIVE_SILENCE_CHUNK = Buffer.alloc(2400).toString('base64')
/** 上游可自動重連恢復的瞬斷錯誤碼（不誤彈紅字、由緊接的 close 自動無縫接回） */
const RECOVERABLE_UPSTREAM_CODES = new Set(['provider_closed', 'idle_timeout', 'session_expired', 'server_error', 'internal_error'])
const IDLE_RESET_CODES = new Set(['idle_timeout', 'session_expired'])
const MAX_FREE_IDLE_RESETS = 2
const ROTATE_INPUT_TOKENS = 36000 // 單條連線輸入上下文達 36K 時，於靜音空檔無縫輪換避免二次膨脹
const ROTATE_MAX_MS = 10 * 60 * 1000
const ROTATE_MIN_TURNS = 4
const ROTATE_QUIET_MS = 2500
const ROTATE_RETRY_MS = 2000

/** `acted`＝這一輪用過工具；`asked`＝交辦過的那句話 */
const freshExchange = () => ({ said: '', reply: '', acted: false, asked: '' })
/** 只是看，不算已經把事情處理掉 */
const LOOKING = new Set(['watch_screen'])
/** 說完後等一下再判斷：它可能話講完才叫工具 */
const HANDOFF_WAIT_MS = 700
/** 系統要它講的話最多等這麼久；旁邊一直有聲音時不能等到天荒地老 */
const NOTE_MAX_WAIT_MS = 8000
/** 背景助手覺得上一個答案已經講到了：不用再唸 */
const ANSWERED = '剛剛已經回答了'
/** 使用者說完、它還沒開口的空檔也不能插話，最多等這麼久 */
const REPLY_WAIT_MS = 5000
/** 聲音快播完就可以先送，它想下一句也要時間 */
const PLAY_TAIL_MS = 800
/** 24kHz PCM16 一秒幾個 byte */
const PCM_BYTES_PER_SEC = 48000

/**
 * @param {{
 *   onVoice: (payload: any) => void,
 *   onItems: (items: any[]) => void,
 *   onRecord: (entry: { role: 'user' | 'assistant', text: string, timestamp: number, modelId: string }) => Promise<void>,
 *   getContext: () => Promise<{ globalMemory: string, mainMemory: string, recentSummary: string, screensSummary: string }>,
 *   askAgent: (request: { message: string, screen?: string, said?: string, why?: string }) => Promise<string>,
 *   agentStatus: () => string,
 *   agentBusy: () => boolean,
 *   stopAgent: () => Promise<string>,
 *   watchScreen: (opts: { target: string, seconds: number }) => Promise<{ text: string, data?: string }>,
 *   isWatching: () => boolean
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
  let closingByUser = false
  let pendingCloseAfterReply = false
  let idleClosing = false
  let consecutiveIdleResets = 0
  let needsWatchResync = false
  let activeToolCalls = 0
  let reconnectAttempts = 0
  let reconnectTimer = null
  let drainTimer = null
  /** 正在撥號時，叫它就不撥了 @type {(() => void) | null} */
  let hangUp = null
  let starts = 0
  let agentDelegated = false
  /** 系統要它開口講的話；`offRecord`＝唸的內容對話裡已經有了，不再記一次 @type {Array<{ text: string, offRecord: boolean, passing: boolean, at: number }>} */
  let notes = []
  let noteTimer = null
  let noteSentAt = 0
  let offRecord = false
  /** 有一句還等著它回（使用者剛說完，或剛送出要它講的話），從什麼時候開始等 */
  let replyDueAt = 0
  /** 已經送出去的聲音會播到什麼時候 */
  let playsUntil = 0
  /** 還沒接通時講的 @type {string[]} */
  let waitingAudio = []
  /** 使用者這一句與語音端的回答，說完時看要不要替它交辦 */
  let handoffTimer = null
  let exchange = freshExchange()
  let aiTurn = null
  let userTurn = null
  let aiFlushTimer = null
  let userFlushTimer = null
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
  let keepAliveTimer = null
  const now = deps.now || Date.now
  const rotCfg = {
    inputTokens: deps.rotationConfig?.inputTokens ?? ROTATE_INPUT_TOKENS,
    maxMs: deps.rotationConfig?.maxMs ?? ROTATE_MAX_MS,
    minTurns: deps.rotationConfig?.minTurns ?? ROTATE_MIN_TURNS,
    quietMs: deps.rotationConfig?.quietMs ?? ROTATE_QUIET_MS,
    retryMs: deps.rotationConfig?.retryMs ?? ROTATE_RETRY_MS
  }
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
    deps.onVoice({ type: 'status', status, helping: agentDelegated, model: activeModel?.id || '', costDollars: totalCostDollars(), rotations: rotationCount, ...extra })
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
    if (text.trim() && !aiTurn.offRecord) {
      deps.onItems([{ key: aiTurn.key, type: 'text', at: aiTurn.at, text }])
      deps.onVoice({ type: 'transcript', role: 'assistant', key: aiTurn.key, text, done: final })
    }
    if (final) {
      const done = aiTurn
      aiTurn = null
      if (done.text.trim() && !done.offRecord) {
        void deps.onRecord({ role: 'assistant', text: done.text.trim(), timestamp: done.at, modelId: activeModel?.id || '' })
          .catch((err) => console.warn('[axon-voice] record assistant:', err?.code || 'ERR'))
      }
    }
  }

  function flushUser(final = false) {
    clearTimeout(userFlushTimer)
    userFlushTimer = null
    if (!userTurn) return
    const text = tidyTranscript(userTurn.text)
    if (text.trim()) {
      deps.onItems([{ key: userTurn.key, type: 'user', at: userTurn.at, text, quotes: [], from: '', files: [], images: [] }])
      deps.onVoice({ type: 'transcript', role: 'user', key: userTurn.key, text, done: final })
    }
    if (final) {
      const done = userTurn
      userTurn = null
      if (text.trim()) {
        void deps.onRecord({ role: 'user', text: text.trim(), timestamp: done.at, modelId: activeModel?.id || '' })
          .catch((err) => console.warn('[axon-voice] record user:', err?.code || 'ERR'))
      }
    }
  }

  function appendAiTranscript(delta, fullText = '') {
    if (!aiTurn) {
      const at = Date.now()
      aiTurn = { at, key: `a${at}-0`, text: '', offRecord }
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

  /** 逐字稿到的先後不一定，兩邊都有了才看要不要替它交辦 */
  function noteExchange(part) {
    exchange = { ...exchange, ...part }
    clearTimeout(handoffTimer)
    handoffTimer = setTimeout(() => void handOff(), HANDOFF_WAIT_MS)
  }

  /** 它該交辦卻自己答（或說做不到）：直接替它交出去，再請它跟使用者說一聲 */
  async function handOff() {
    const kind = needsHandoff({ ...exchange, watching: deps.isWatching() })
    if (!kind || !configured || pendingCloseAfterReply) return
    // 它正在做的話就當成補充併進去，答案出來會一起講，不用另外說一聲
    const busy = deps.agentBusy()
    const { said, reply } = exchange
    exchange = { ...exchange, acted: true }
    agentDelegated = true
    try {
      await deps.askAgent({ message: said, said, why: handoffNote(kind, reply), screen: kind === 'blind' ? '目前' : '' })
      if (!busy) say('[這件事系統已經交給背景助手了，不要再呼叫 ask_agent。用一句話跟使用者說你請背景助手重新看，等一下告訴他；不要重複或辯解剛剛的說法。]')
    } catch (error) {
      if (!busy) agentDelegated = false
      console.warn('[axon-voice] handoff:', error?.code || 'ERR')
    }
  }

  async function askAgent({ message = '', screen = '', action = 'send' }) {
    if (action === 'status') return deps.agentStatus()
    if (action === 'stop') return deps.stopAgent()
    const task = String(message).trim()
    if (!task) return '沒有收到要傳的話，請再呼叫一次並寫上 message。'
    // 上游偶爾同一句話連叫兩次，背景助手會把同一件事做兩遍
    const repeat = task === exchange.asked && deps.agentBusy()
    exchange = { ...exchange, asked: task }
    if (repeat) return '這件事剛剛已經傳過去了，正在做。不用再跟使用者說一次。'
    agentDelegated = true
    return deps.askAgent({ message: task, screen: String(screen || '').trim(), said: exchange.said })
  }

  async function watchScreen({ seconds = -1, target = '' }) {
    // 「看一下我的畫面」它有時也會叫這個，然後自己看自己答，跟背景助手撞在一起：只看一次的一律交辦
    if (Number(seconds) && exchange.said && !deps.isWatching() && !wantsWatching(exchange.said)) {
      exchange = { ...exchange, acted: true }
      return askAgent({ message: exchange.said, screen: String(target) || '目前' })
    }
    const shot = await deps.watchScreen({ target: String(target), seconds: Number(seconds) || 0 })
    if (shot.data) {
      sendJson({
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${shot.data}` }] }
      })
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
    return shot.text
  }

  async function useTool(name, args) {
    if (name === 'ask_agent') return askAgent(args)
    if (name === 'watch_screen') return watchScreen(args)
    if (name !== 'end_voice') return `不支援的工具：${name}`
    pendingCloseAfterReply = true
    clearTimeout(drainTimer)
    drainTimer = null
    return '已收到結束語音指示，請簡短自然道別一句，講完系統會自動結束語音通話。'
  }

  async function runTool(callId, name, rawArgs) {
    let args = {}
    try { args = JSON.parse(rawArgs || '{}') || {} } catch { /* 參數寫壞了就當沒給，工具會說缺什麼 */ }
    activeToolCalls += 1
    markActivity()
    emitStatus('working', { tool: name })
    if (!LOOKING.has(name)) exchange = { ...exchange, acted: true }
    const output = await useTool(name, args)
      .catch((error) => `執行失敗：${error?.userMessage || friendlyError(error?.message)}`)
      .finally(() => { activeToolCalls = Math.max(0, activeToolCalls - 1) })
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    sendJson({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: callId, output: String(output).slice(0, MAX_TOOL_OUTPUT) }
    })
    replyDueAt = now()
    sendJson({ type: 'response.create' })
    if (status === 'working' && activeToolCalls === 0) emitStatus('listening')
  }

  function handleMessage(raw) {
    let event
    try { event = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) } catch { return }
    const type = event?.type || ''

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
      exchange = freshExchange()
      replyDueAt = now()
      playsUntil = 0
      // 已經進入道別準備掛斷時，不被喇叭回音取消掛斷
      if (drainTimer || pendingCloseAfterReply) return
      deps.onVoice({ type: 'interrupt' })
      flushAi(true)
      offRecord = false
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
      const finalUserText = tidyTranscript(String(event.transcript || '').trim())
      appendUserTranscript('', finalUserText)
      flushUser(true)
      noteExchange({ said: finalUserText })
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
        playsUntil = Math.max(now(), playsUntil) + b64.length * 0.75 / PCM_BYTES_PER_SEC * 1000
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
      if (aiTurn) noteExchange({ reply: aiTurn.text })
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
      if (aiTurn) noteExchange({ reply: aiTurn.text })
      flushAi(true)
      offRecord = false
      replyDueAt = 0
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
      instructions = buildInstructions(ctx)
    } catch { /* 取最新上下文失敗仍沿用原 instructions */ }
    const old = ws
    ws = null
    configured = false
    if (old && (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING)) {
      try { old.close(1000, 'rotate') } catch { /* ignore */ }
    }
    try {
      await connect(activeModel)
    } catch {
      rotating = false
      if (!closingByUser) scheduleReconnect(0)
    }
  }

  function scheduleReconnect(code, { freeRetry = false } = {}) {
    ws = null
    configured = false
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
        instructions = buildInstructions(ctx)
      } catch { /* 取脈絡失敗仍沿用原 instructions */ }
      connect(activeModel).catch(() => {
        if (closingByUser) return
        if (reconnectAttempts < MAX_AUTO_RECONNECTS) scheduleReconnect(code)
        else {
          cleanup('reconnect_failed')
          deps.onVoice({ type: 'error', message: '即時語音連線已由伺服器中斷，點麥克風即可重新連線。' })
        }
      })
    }, delay)
  }

  /** 靜音省流期間每 25 秒送一幀 50ms 極小靜音心跳，防上游 idle_timeout 踢斷。手機安靜時不送聲音過來，所以自己計時 */
  function keepAlive() {
    if (!configured || (now() - lastWireSentAt) < KEEPALIVE_SILENCE_MS) return
    sendJson({ type: 'input_audio_buffer.append', audio: KEEPALIVE_SILENCE_CHUNK })
  }

  /** 接通了：先把這段時間講的補送，再處理要它說的話 */
  function ready(socket) {
    ws = socket
    configured = true
    reconnectAttempts = 0
    idleClosing = false
    connOpenedAt = now()
    lastWireSentAt = connOpenedAt
    clearInterval(keepAliveTimer)
    keepAliveTimer = setInterval(keepAlive, 5000)
    const resumed = rotating || needsWatchResync
    rotating = false
    needsWatchResync = false
    emitStatus('listening')
    if (totalCostDollars() > 0) emitCost()
    for (const chunk of waitingAudio.splice(0)) sendJson({ type: 'input_audio_buffer.append', audio: chunk })
    if (resumed) deps.onSessionRotated?.()
    pumpNotes()
  }

  /** 通話中途斷線：能接就自己接回來 */
  function dropped(code) {
    const authDenied = code === 1008 || code === 4001 || code === 4003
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
    cleanup(`closed_${code}`)
    if (unexpected) {
      console.warn('[axon-voice] closed unexpectedly:', code)
      deps.onVoice({ type: 'error', message: authDenied ? '金鑰或模型權限被拒，請檢查設定。' : '即時語音連線已由伺服器中斷，點麥克風即可重新連線。' })
    }
  }

  /** 撥到接通為止 @returns {Promise<{ status: string, model?: string, cancelled?: boolean }>} */
  function connect(model) {
    configured = false
    pendingCalls.clear()
    const headers = { Authorization: `Bearer ${model.key}` }
    if (model.openRouter) {
      headers['HTTP-Referer'] = 'https://github.com/RX5950XT/AxonDeck'
      headers['X-Title'] = 'AxonDeck'
    }
    return new Promise((resolve, reject) => {
      let mine = null
      const cancel = dial({
        url: realtimeUrlOf(model),
        headers,
        race: Boolean(model.openRouter),
        payload: (compat) => buildSessionPayload(instructions, { compat, voice: activeVoice, openRouter: Boolean(model.openRouter) }),
        onReady: (socket) => { hangUp = null; mine = socket; ready(socket); resolve({ status, model: model.id }) },
        onMessage: (data) => { if (ws === mine) handleMessage(data) },
        onClose: (code) => { if (ws === mine && !closingByUser) dropped(code) },
        onFail: (error) => { hangUp = null; reject(error) }
      })
      hangUp = () => { hangUp = null; cancel(); resolve({ status: 'idle', cancelled: true }) }
    })
  }

  async function start(model, { voice = '' } = {}) {
    if (status !== 'idle') return { status, model: activeModel?.id || '' }
    const mine = (starts += 1)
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

    instructions = buildInstructions(await deps.getContext())
    // 按了停、或停了又重按一次：這一次就不用撥了
    if (closingByUser || mine !== starts) return { status: 'idle', cancelled: true }
    try {
      return await connect(model)
    } catch (error) {
      cleanup('start_failed')
      throw error
    }
  }

  function cleanup(reason = '') {
    clearTimeout(drainTimer)
    drainTimer = null
    clearTimeout(handoffTimer)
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
    pendingCloseAfterReply = false
    idleClosing = false
    consecutiveIdleResets = 0
    needsWatchResync = false
    activeToolCalls = 0
    lastWireSentAt = 0
    clearInterval(keepAliveTimer)
    pendingCalls.clear()
    clearTimeout(noteTimer)
    notes = []
    offRecord = false
    replyDueAt = 0
    playsUntil = 0
    waitingAudio = []
    exchange = freshExchange()
    silenceGate.reset()
    if (old && (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING)) {
      try { old.close(1000, 'done') } catch { /* ignore */ }
    }
    if (status !== 'idle') emitStatus('idle', { reason })
  }

  function stop(reason = 'user') {
    closingByUser = true
    hangUp?.()
    cleanup(reason)
    return { status: 'idle' }
  }

  function sendAudio(base64Pcm) {
    if (status === 'idle' || typeof base64Pcm !== 'string' || !base64Pcm || base64Pcm.length > MAX_AUDIO_CHUNK_CHARS) return false
    const chunks = silenceGate.feed(base64Pcm)
    // 設定完成前送聲音會被上游踢斷，先留著
    if (!ws || !configured || ws.readyState !== WebSocket.OPEN) {
      waitingAudio = [...waitingAudio, ...chunks].slice(-MAX_WAITING_AUDIO)
      return false
    }
    if (!chunks.length) return false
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
    markActivity()
    exchange = freshExchange()
    offRecord = note.offRecord
    replyDueAt = noteSentAt = now()
    sendJson({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: note.text }] }
    })
    sendJson({ type: 'response.create' })
  }

  /** 沒有人在講話，也沒有哪一句還等著它回 */
  const quiet = () => status === 'listening' && !silenceGate.isSpeaking() && !activeToolCalls && !pendingCalls.size
    && now() - replyDueAt > REPLY_WAIT_MS && playsUntil - now() < PLAY_TAIL_MS

  /** 排著的話一次送一句：連線好了、雙方都講完才送 */
  function pumpNotes() {
    clearTimeout(noteTimer)
    if (!notes.length || status === 'idle') return
    const [next, ...rest] = notes
    if (configured && ws?.readyState === WebSocket.OPEN && (quiet() || now() - Math.max(next.at, noteSentAt) > NOTE_MAX_WAIT_MS)) {
      notes = rest
      sendNote(next)
    }
    if (notes.length) noteTimer = setTimeout(pumpNotes, 150)
  }

  /** `offRecord`＝唸的內容對話裡已經有了；`passing`＝過了就不用講的（還在做的提醒） */
  function say(text, { offRecord: hidden = false, passing = false } = {}) {
    if (status === 'idle') return false
    notes = [...notes, { text, offRecord: hidden, passing, at: now() }]
    pumpNotes()
    return true
  }

  /** 交辦的事有結果了（或不做了）：還在做的提醒不用再講 */
  function settleAgent() {
    agentDelegated = false
    notes = notes.filter((note) => !note.passing)
    if (status !== 'idle') emitStatus(status)
  }

  /** 主對話 Agent 跑完背景任務時，把結論送進還在通話的語音裡，讓它口頭回報。`written`＝答案已經寫在對話裡 */
  function notifyAgentDone(summary, failed = false, written = false) {
    if (!agentDelegated) return false
    settleAgent()
    if (String(summary || '').trim().startsWith(ANSWERED)) return false
    // 太長就留後面：結論在最後
    const clean = String(summary || '').trim().slice(-3000)
    const note = failed
      ? `[背景助手處理時遇到問題，請簡短告訴使用者：${clean || '沒有完成'}]`
      : `[背景助手的答案來了，用 1～3 句口語把重點唸給使用者聽，不要加自己的料，不要再呼叫工具：\n${clean || '已完成。'}]`
    return say(note, { offRecord: written })
  }

  const expectAnswer = () => {
    if (status === 'idle' || agentDelegated) return
    agentDelegated = true
    emitStatus(status)
  }

  /** 有一句話沒送到。`busy`＝前一件還在做，它的答案還是要唸 */
  function notifyNotSent(reason, busy) {
    if (!busy) settleAgent()
    say(`[剛剛那句話沒有送出去，請簡短告訴使用者：${reason}]`)
  }

  /** 做比較久時說一聲，使用者才不會以為沒聽到又問一次 */
  const notifyStillWorking = (doing) => agentDelegated
    && say(`[背景助手還在做（${doing}）。用一句很短的話讓使用者知道還在處理，不要猜答案，也不要呼叫工具。]`, { offRecord: true, passing: true })

  /** 使用者動手中止了操控。交辦的工作不一定結束，之後真的做完還是要唸 */
  const notifyAborted = (text) => say(`[${text}請簡短告知使用者已經停手。]`)

  /** 背景助手需要使用者做選擇或安全確認時，透過 Live 口頭轉問，再由 ask_agent 回傳 */
  function notifyAgentAsk({ kind, title, options = [] } = {}) {
    const optLine = Array.isArray(options) && options.length ? ` 選項：${options.join('、')}。` : ''
    return say(kind === 'approve'
      ? `[背景助手需要使用者同意一個高風險動作：${title}。請立刻用簡短口語問使用者同不同意，聽到回答後用 ask_agent 傳回原話。]`
      : `[背景助手有一個問題想請使用者決定：${title}。${optLine}請用簡短口語問使用者，聽到回答後用 ask_agent 傳回原話。]`)
  }

  /** 排程提醒到時間且目前正在語音通話中：讓 Live 口頭提醒（不跟 Edge TTS 打架）。還沒接好就回 false，改用 TTS 唸 */
  function injectReminder(text) {
    const clean = String(text || '').trim().slice(0, 400)
    return Boolean(clean && configured) && say(`[排程提醒時間到了，請用自然簡短的一句繁體中文口語提醒使用者：${clean}]`)
  }

  function getState() {
    return {
      active: status !== 'idle',
      status,
      model: activeModel?.id || '',
      costDollars: totalCostDollars(),
      rotations: rotationCount,
      helping: agentDelegated,
      id: crypto.randomBytes(4).toString('hex')
    }
  }

  return { start, stop, sendAudio, sendFrame, notifyAgentDone, expectAnswer, notifyNotSent, notifyStillWorking, notifyAborted, forgetAgentTask: settleAgent, delegated: () => agentDelegated, notifyAgentAsk, injectReminder, getState, isActive: () => status !== 'idle' }
}

module.exports = { ANSWERED, createVoiceLive }
