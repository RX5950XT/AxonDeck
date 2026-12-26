/**
 * Axon 子代理協作引擎（跑在同一個 Pi utilityProcess 內，零額外程序啟動開銷）：
 * - 主代理可同時開啟多個子代理（spawn_subagent）平行分工，並用 message_subagent / wait_subagent / list_subagents / stop_subagent 管理
 * - 每個子代理共享目前對話／頻道的 cwd 與 tmpDir、共用同一套安全關卡（createGate）與費用累計（thread.spent）
 * - 支援主從雙向溝通＋子代理之間點對點／廣播互通（list_peers / send_agent_message / read_agent_messages）：
 *   目標正在跑時即時插話（steer），已待命時自動喚醒處理，內建互傳上限防無窮迴圈
 */

import { createRequire } from 'node:module'
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager
} from '../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js'

const require = createRequire(import.meta.url)
const { friendlyError } = require('./items')
const { params, string, text } = require('./tools')

const SHELL = process.platform === 'win32' ? 'powershell' : 'bash'
const MAX_SUBAGENTS = 6
const MAX_BOARD = 80
const MAX_MSG_CHARS = 4000
const MAX_REPLY_CHARS = 6000
const MAX_PEER_TURNS = 12
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function slugName(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
  if (!clean || clean === 'main' || clean === 'all') return 'worker'
  return clean
}

function clip(str, max = MAX_REPLY_CHARS) {
  const s = String(str || '').trim()
  return s.length <= max ? s : `${s.slice(0, max)}\n…（後略 ${s.length - max} 字）`
}

function extractAssistantText(session) {
  const last = session?.messages?.findLast((m) => m.role === 'assistant')
  if (!last) return ''
  return (Array.isArray(last.content) ? last.content : [])
    .filter((p) => p.type === 'text' && p.text)
    .map((p) => p.text)
    .join('\n')
    .trim()
}

function buildSubagentPrompt({ id, role, cwd, tmpDir, peersText }) {
  return `你是 Axon 的子代理「${id}」（角色：${role}），正在協助主代理完成任務。

工作規則
- 一律用繁體中文、臺灣用語，回答精簡、直接給結論與證據（含檔案路徑或數據）。
- 工作資料夾：${cwd}（產出檔案放這裡）；臨時腳本（如 .py）與中間檔放暫存資料夾：${tmpDir}。
- 只做分派給你的範圍，不要越權重做其他子代理的工作。

團隊協作（主代理＋子代理互通）
- 目前同組代理：${peersText || '主代理（main）'}
- 可用 list_peers 查看其他子代理的即時狀態與最新進度。
- 可用 send_agent_message 直接傳訊息給其他子代理（填對方名稱或 "all"）交換資料、核對介面或請對方協助，也可以傳給 "main" 向主代理回報關鍵發現或提問。
- 可用 read_agent_messages 閱讀共用訊息板上來自其他代理的訊息。
- 收到同組子代理的訊息時，直接處理並回傳有用資訊；雙方確認完畢就收尾，不要無意義客套來回互傳。
- 任務結束時把完整結論寫在最後回覆中，主代理會讀取並彙整給使用者。
- 用 cua_browser 時分頁是你自己的，每次交出結論就會關掉；主代理需要的內容與網址要寫進結論。`
}

/**
 * @param {{
 *   thread: any,
 *   runtime: any,
 *   model: any,
 *   cwd: string,
 *   tmpDir: string,
 *   agentDir: string,
 *   config: any,
 *   createGate: (threadId: string, api: any) => any,
 *   createSharedTools: (id: string) => any[],
 *   releaseBrowser: (id: string) => void
 * }} deps
 */
export function createSubagentPool(deps) {
  const { thread, runtime, model, cwd, tmpDir, agentDir, config, createGate, createSharedTools, releaseBrowser } = deps
  /** @type {Map<string, any>} */
  const agents = new Map()
  /** @type {Array<{ seq: number, from: string, to: string, text: string, at: number }>} */
  const board = []
  /** @type {Array<{ seq: number, from: string, text: string, at: number }>} */
  const mainInbox = []
  let msgSeq = 0
  let disposed = false
  /** 關掉對話時手上還有子代理：重開後要告訴主代理它們不在了 */
  let dropped = false

  function uniqueId(raw) {
    const base = slugName(raw)
    if (!agents.has(base)) return base
    for (let i = 2; i <= 30; i += 1) {
      const next = `${base}-${i}`
      if (!agents.has(next)) return next
    }
    return `${base}-${Date.now().toString(36).slice(-4)}`
  }

  function liveAgents() {
    return [...agents.values()].filter((a) => a.status !== 'stopped')
  }

  const running = () => [...agents.values()].filter((rec) => rec.status === 'running')
  const unread = () => [...agents.values()].filter((rec) => rec.unread)

  function peersLine(excludeId = '') {
    const list = ['主代理（main）']
    for (const a of liveAgents()) {
      if (a.id === excludeId) continue
      list.push(`${a.id}（${a.role}，${a.status}）`)
    }
    return list.join('、')
  }

  function recordBoard(from, to, body) {
    const row = { seq: ++msgSeq, from, to, text: body, at: Date.now() }
    board.push(row)
    if (board.length > MAX_BOARD) board.shift()
    return row
  }

  function syncCost(rec) {
    try {
      const total = rec.session?.getSessionStats?.().cost || 0
      const delta = Math.max(0, total - rec.billedCost)
      if (delta > 0) {
        thread.spent += delta
        rec.billedCost = total
      }
    } catch { /* ignore */ }
  }

  function notifyWaiters(rec) {
    for (const fn of [...rec.waiters]) fn()
    rec.waiters.clear()
  }

  function runPrompt(rec, promptText) {
    if (disposed || rec.status === 'stopped' || !rec.session) return
    rec.status = 'running'
    rec.lastError = ''
    rec.runs += 1
    rec.session.prompt(promptText, { expandPromptTemplates: false, streamingBehavior: 'steer' }).catch((err) => {
      if (rec.status === 'stopped') return
      rec.status = 'error'
      rec.lastError = friendlyError(err?.message)
      rec.unread = true
      syncCost(rec)
      notifyWaiters(rec)
    }).finally(() => { rec.runs -= 1 })
  }

  function deliverToSubagent(target, fromId, body) {
    if (target.status === 'stopped') return `子代理「${target.id}」已停止，無法接收訊息。`
    if (!target.session) {
      if (target.status === 'running') {
        target.pendingMsgs.push({ fromId, body })
        return `子代理「${target.id}」正在啟動中，訊息已排隊，啟動完成會立刻送達。`
      }
      return `子代理「${target.id}」目前不可用，無法接收訊息。`
    }
    if (fromId === 'main') {
      // 主代理派了新工作：互傳次數重新算，不然前幾輪用完就再也叫不醒
      target.peerTurns = 0
    } else {
      if (target.peerTurns >= MAX_PEER_TURNS) {
        return `訊息已寫入共用板，但「${target.id}」已達子代理互傳喚醒上限（${MAX_PEER_TURNS} 次），不再自動喚醒以免無窮迴圈。`
      }
      target.peerTurns += 1
    }
    const senderLabel = fromId === 'main' ? '主代理（main）' : `子代理「${fromId}」`
    const prompt = `[來自 ${senderLabel} 的訊息]\n${body}\n\n（如需回覆對方或協作，請直接用 send_agent_message 傳給 "${fromId}"，完成工作後輸出最終結論。）`
    const wasRunning = Boolean(target.session.isStreaming)
    runPrompt(target, prompt)
    return wasRunning ? `已即時插話送給正在工作的「${target.id}」。` : `已送達並喚醒「${target.id}」處理。`
  }

  function sendMessage(fromId, rawTo, rawText) {
    const body = String(rawText || '').trim().slice(0, MAX_MSG_CHARS)
    if (!body) throw new Error('訊息內容不能是空的')
    const toClean = String(rawTo || '').trim()
    if (!toClean) throw new Error('請指定收件人（main、all 或子代理名稱）')
    const low = toClean.toLowerCase()

    if (low === 'main' || toClean === '主代理') {
      if (fromId === 'main') throw new Error('主代理不能傳訊息給自己')
      const row = recordBoard(fromId, 'main', body)
      mainInbox.push({ seq: row.seq, from: fromId, text: body, at: row.at })
      return `已把訊息 #${row.seq} 送給主代理（main）。`
    }

    if (low === 'all' || toClean === '全部') {
      const targets = liveAgents().filter((a) => a.id !== fromId)
      if (!targets.length) return '目前沒有其他運作中的子代理可接收廣播。'
      recordBoard(fromId, 'all', body)
      const notes = targets.map((t) => `- ${t.id}：${deliverToSubagent(t, fromId, body)}`)
      return `已廣播給 ${targets.length} 個子代理：\n${notes.join('\n')}`
    }

    const target = [...agents.values()].find((a) => a.id.toLowerCase() === low)
    if (!target) {
      const names = liveAgents().map((a) => a.id).join('、') || '（目前沒有子代理）'
      throw new Error(`找不到叫「${toClean}」的子代理。可用的：main、all${names !== '（目前沒有子代理）' ? `、${names}` : ''}`)
    }
    if (target.id === fromId) throw new Error('不能傳訊息給自己')
    recordBoard(fromId, target.id, body)
    return deliverToSubagent(target, fromId, body)
  }

  function readMessages(readerId, { from = '', sinceSeq = 0, limit = 20 } = {}) {
    const lowFrom = String(from || '').trim().toLowerCase()
    const minSeq = Number(sinceSeq) || 0
    const cap = Math.max(1, Math.min(50, Number(limit) || 20))
    const rows = board.filter((m) => {
      if (m.seq <= minSeq) return false
      const visible = m.to === readerId || m.to === 'all' || m.from === readerId || readerId === 'main'
      if (!visible) return false
      if (lowFrom && m.from.toLowerCase() !== lowFrom) return false
      return true
    }).slice(-cap)
    if (!rows.length) return '目前沒有符合條件的新訊息。'
    return rows.map((m) => `#${m.seq} [${m.from} → ${m.to}]：${m.text}`).join('\n\n')
  }

  function createPeerTools(selfId) {
    return [{
      name: 'list_peers',
      label: '查看同組子代理',
      description: '查看主代理與同組其他子代理的名稱、角色與目前狀態，方便決定要找誰協作。',
      parameters: params({}, []),
      async execute() {
        const rows = [`- main（主代理）`]
        for (const a of agents.values()) {
          const selfTag = a.id === selfId ? ' [自己]' : ''
          rows.push(`- ${a.id}${selfTag}（${a.role}，狀態：${a.status}）${a.lastReply ? `｜最新摘要：${clip(a.lastReply, 120)}` : ''}`)
        }
        return text(rows.join('\n'))
      }
    }, {
      name: 'send_agent_message',
      label: '傳訊息給同組代理',
      description: '直接傳訊息給主代理（"main"）、指定同組子代理（填對方名稱）或廣播給所有子代理（"all"）。對方正在跑會即時插話，待命會自動喚醒處理。',
      parameters: params({
        to: string('收件人："main"、"all" 或同組子代理名稱'),
        message: string('要傳達的資訊、問題、資料或協作請求')
      }),
      async execute(_id, { to, message }) {
        return text(sendMessage(selfId, to, message))
      }
    }, {
      name: 'read_agent_messages',
      label: '讀同組代理訊息',
      description: '讀取共用訊息板上與你有關的訊息紀錄（含主代理與其他子代理傳來的訊息）。',
      parameters: params({
        from: string('選填：只看某個發送者（如 main 或子代理名稱）'),
        since_seq: { type: 'integer', minimum: 0, description: '選填：只看編號大於此值的新訊息' }
      }, []),
      async execute(_id, { from = '', since_seq = 0 }) {
        return text(readMessages(selfId, { from, sinceSeq: since_seq }))
      }
    }]
  }

  async function spawn({ name, role, task, wait = false }, signal) {
    if (disposed) throw new Error('目前對話已關閉')
    if (liveAgents().length >= MAX_SUBAGENTS) {
      throw new Error(`最多同時保留 ${MAX_SUBAGENTS} 個子代理，請先用 stop_subagent 收掉不需要的再建立。`)
    }
    const cleanRole = String(role || '').trim().slice(0, 80) || '協作助手'
    const cleanTask = String(task || '').trim()
    if (!cleanTask) throw new Error('請提供清楚的任務內容（task）')

    const id = uniqueId(name || cleanRole)
    const rec = {
      id,
      role: cleanRole,
      status: 'running',
      session: null,
      billedCost: 0,
      lastReply: '',
      lastError: '',
      peerTurns: 0,
      runs: 0,
      /** 做完了但主代理還沒看過結果 */
      unread: false,
      pendingMsgs: [],
      waiters: new Set()
    }
    agents.set(id, rec)

    try {
      const settingsManager = SettingsManager.inMemory({
        defaultTools: ['read', SHELL, 'edit', 'write'],
        retry: { enabled: true, maxRetries: 2 }
      })
      const ext = (api) => {
        api.on('tool_call', createGate(thread.threadId, api))
        for (const tool of [...createSharedTools(id), ...createPeerTools(id)]) api.registerTool(tool)
      }
      const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager,
        systemPrompt: buildSubagentPrompt({ id, role: cleanRole, cwd, tmpDir, peersText: peersLine(id) }),
        noExtensions: true, noThemes: true, noPromptTemplates: true,
        skillsOverride: () => ({ skills: [], diagnostics: [] }),
        extensionFactories: [{ name: `axon-sub-${id}`, factory: ext }]
      })
      await resourceLoader.reload()
      const { session } = await createAgentSession({
        cwd, agentDir, model, modelRuntime: runtime, thinkingLevel: config.thinking,
        settingsManager, resourceLoader,
        sessionManager: SessionManager.inMemory(cwd)
      })
      await session.bindExtensions({ onError: (error) => console.error('[axon-sub] extension', error?.event || '') })
      if (disposed || rec.status === 'stopped' || signal?.aborted) {
        try { session.dispose() } catch { /* ignore */ }
        agents.delete(id)
        throw new Error('子代理啟動期間已取消')
      }
      rec.session = session
      session.subscribe((event) => {
        if (event.type !== 'agent_settled') return
        syncCost(rec)
        releaseBrowser(id)
        if (rec.status === 'stopped') { notifyWaiters(rec); return }
        rec.unread = !event.aborted
        const last = session.messages.findLast((m) => m.role === 'assistant')
        if (last?.stopReason === 'error') {
          rec.status = 'error'
          rec.lastError = friendlyError(last.errorMessage)
        } else {
          rec.status = 'idle'
          rec.lastReply = extractAssistantText(session) || rec.lastReply
        }
        notifyWaiters(rec)
      })
      const queued = rec.pendingMsgs.splice(0)
      const initialPrompt = queued.length
        ? `${cleanTask}\n\n${queued.map((m) => `[啟動期間來自 ${m.fromId === 'main' ? '主代理（main）' : `子代理「${m.fromId}」`} 的訊息]\n${m.body}`).join('\n\n')}`
        : cleanTask
      runPrompt(rec, initialPrompt)
    } catch (error) {
      rec.status = 'error'
      rec.lastError = friendlyError(error?.message)
      notifyWaiters(rec)
      if (!rec.session) agents.delete(id)
      throw error
    }

    if (wait) return waitFor([id], 180, signal)
    return `已啟動子代理「${id}」（角色：${cleanRole}），正在背景執行。你可以同時再啟動其他子代理平行分工，再呼叫 wait_subagent 等它們做完並彙整結果；先回覆使用者也可以，它們都做完時系統會把成果交給你收尾。`
  }

  function waitOne(rec, timeoutMs, signal) {
    if (!rec || rec.status !== 'running') return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        rec.waiters.delete(done)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => {
        clearTimeout(timer)
        rec.waiters.delete(done)
        reject(new Error('使用者按了停止'))
      }
      const timer = setTimeout(done, timeoutMs)
      rec.waiters.add(done)
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  async function waitFor(targets, timeoutSec = 180, signal, onUpdate = null) {
    const ms = Math.max(10, Math.min(300, Number(timeoutSec) || 180)) * 1000
    const wanted = Array.isArray(targets) && targets.length && !targets.includes('all')
      ? targets.map((t) => [...agents.values()].find((a) => a.id.toLowerCase() === String(t || '').trim().toLowerCase())).filter(Boolean)
      : liveAgents()
    if (!wanted.length) return '目前沒有運作中的子代理。'

    const pushProgress = () => {
      if (typeof onUpdate !== 'function') return
      const lines = wanted.map((a) => `- ${a.id}（${a.role}）：${a.status === 'running' ? '執行中' : a.status === 'idle' ? '已完成' : a.status}`)
      const recentPeers = board.filter((m) => m.from !== 'main' && m.to !== 'main').slice(-4)
      if (recentPeers.length) {
        lines.push('', '最新子代理互通：', ...recentPeers.map((m) => `- #${m.seq} ${m.from} → ${m.to}：${clip(m.text, 100)}`))
      }
      try { onUpdate(text(lines.join('\n'))) } catch { /* ignore */ }
    }

    // 迴圈等待：子代理 A 做完後若剛用訊息喚醒子代理 B，再等一輪直到這組都落定或逾時
    const deadline = Date.now() + ms
    pushProgress()
    while (true) {
      const running = wanted.filter((a) => a.status === 'running')
      const left = deadline - Date.now()
      if (!running.length || left <= 0) break
      await Promise.race(running.map((a) => waitOne(a, left, signal)))
      pushProgress()
      // 給微任務一個機會讓剛送出的 peer wakeup 標記成 running
      await pause(20)
    }

    for (const a of wanted) if (a.status !== 'running') a.unread = false
    const sections = wanted.map((a) => {
      const head = `【子代理 ${a.id}｜${a.role}｜狀態：${a.status}】`
      if (a.status === 'error') return `${head}\n失敗：${a.lastError || '執行出錯'}`
      if (a.status === 'running') return `${head}\n仍在執行中（已達本次等待上限），可稍後再 wait_subagent 或 message_subagent。${a.lastReply ? `\n先前進度：${clip(a.lastReply, 600)}` : ''}`
      return `${head}\n${clip(a.lastReply || '（無文字輸出）')}`
    })

    const inbox = mainInbox.splice(0, mainInbox.length)
    if (inbox.length) {
      sections.push(`【子代理主動傳給主代理的訊息】\n${inbox.map((m) => `- #${m.seq} ${m.from}：${clip(m.text, 600)}`).join('\n')}`)
    }
    const peerMsgs = board.filter((m) => m.from !== 'main' && m.to !== 'main').slice(-8)
    if (peerMsgs.length) {
      sections.push(`【近期子代理間互通紀錄（共 ${peerMsgs.length} 則）】\n${peerMsgs.map((m) => `- #${m.seq} ${m.from} → ${m.to}：${clip(m.text, 240)}`).join('\n')}`)
    }
    return sections.join('\n\n')
  }

  async function stopTarget(rawTarget) {
    const clean = String(rawTarget || 'all').trim().toLowerCase()
    const targets = clean === 'all' || clean === '全部'
      ? [...agents.values()]
      : [...agents.values()].filter((a) => a.id.toLowerCase() === clean)
    if (!targets.length) return `找不到子代理「${rawTarget}」。`
    for (const rec of targets) {
      rec.status = 'stopped'
      syncCost(rec)
      try { rec.session?.clearQueue?.() } catch { /* ignore */ }
      try { await rec.session?.abort?.() } catch { /* ignore */ }
      try { rec.session?.dispose?.() } catch { /* ignore */ }
      rec.session = null
      notifyWaiters(rec)
      agents.delete(rec.id)
    }
    return `已停止並釋放 ${targets.length} 個子代理（${targets.map((t) => t.id).join('、')}）。`
  }

  /** 全部同時停：一個一個等的話，還沒輪到的會用訊息把停好的又叫醒 */
  async function abortAll() {
    for (const rec of unread()) rec.unread = false
    await Promise.all(running().map(async (rec) => {
      // 還在啟動的沒有東西可停，先記成停止，啟動完 spawn 會收掉
      if (!rec.session) {
        rec.status = 'stopped'
        notifyWaiters(rec)
        return
      }
      // 剛派的工作還沒真的開跑時停不掉，等它開跑
      while (rec.runs && !rec.session.isStreaming) await pause(10)
      try {
        rec.session.clearQueue()
        await rec.session.abort()
      } catch (error) { console.error('[axon-sub] abort:', error?.name || 'Error') }
      syncCost(rec)
      if (rec.status === 'running') rec.status = 'idle'
      rec.unread = false
      notifyWaiters(rec)
    }))
  }

  /** 等到沒有子代理在跑（做完的可能又被同伴的訊息叫醒，所以要重看） */
  async function whenIdle() {
    for (;;) {
      await pause(20)
      const busy = running()
      if (!busy.length) return
      await Promise.race(busy.map((rec) => waitOne(rec, 60 * 1000)))
    }
  }

  async function disposeAll() {
    dropped = agents.size > 0
    disposed = true
    await stopTarget('all')
    board.length = 0
    mainInbox.length = 0
  }

  const mainTools = [{
    name: 'spawn_subagent',
    label: '開啟子代理',
    description: `開啟一個獨立子代理（subagent）協助分工執行任務（最多同時 ${MAX_SUBAGENTS} 個）。子代理與你共用目前頻道／主對話的資料夾與暫存資料夾，能讀寫檔案、跑指令、查網路、讀文件與操作背景瀏覽器；而且子代理不只會回報給你，還能直接用 send_agent_message 彼此溝通協作！需要多條線平行處理時，先連續呼叫多個 spawn_subagent（wait=false），再用一次 wait_subagent 統一收成果。`,
    parameters: params({
      name: string('簡短識別名（如 researcher、coder、reviewer，方便互傳訊息）'),
      role: string('這個子代理負責的角色定位（2～10 字）'),
      task: string('完整清楚的任務指令：交代範圍、輸入檔案、預期產出與完成標準；若要跟其他子代理對接也寫清楚對方名稱'),
      wait: { type: 'boolean', description: '是否立刻等到這個子代理做完才回傳；預設 false（方便同時開多個平行跑）' }
    }, ['name', 'role', 'task']),
    async execute(_id, args, signal) {
      return text(await spawn(args, signal))
    }
  }, {
    name: 'message_subagent',
    label: '傳訊息給子代理',
    description: '傳送補充指示、追問或後續任務給指定子代理（填名稱）或廣播給全部子代理（"all"）。正在執行中的會即時插話，待命中的會自動喚醒繼續工作。',
    parameters: params({
      to: string('目標子代理名稱，或 "all" 廣播給所有子代理'),
      message: string('要傳達的訊息或新任務')
    }),
    async execute(_id, { to, message }) {
      return text(sendMessage('main', to, message))
    }
  }, {
    name: 'wait_subagent',
    label: '等待子代理完成',
    description: '等待指定的一個或多個子代理（留空等全部運作中的子代理）完成目前工作，並一次取回各子代理的最終結果、給主代理的回報與子代理之間互通的摘要。',
    parameters: params({
      targets: { type: 'array', items: { type: 'string' }, description: '選填：要等待的子代理名稱清單；留空代表等全部運作中的子代理' },
      timeout_seconds: { type: 'integer', minimum: 10, maximum: 300, description: '選填：最多等待秒數，預設 180 秒' }
    }, []),
    async execute(_id, { targets = [], timeout_seconds = 180 }, signal, onUpdate) {
      return text(await waitFor(targets, timeout_seconds, signal, onUpdate))
    }
  }, {
    name: 'list_subagents',
    label: '查看子代理狀態',
    description: '列出目前對話已開啟的所有子代理狀態、最新成果摘要，以及共用訊息板的最新動態。',
    parameters: params({}, []),
    async execute() {
      if (!agents.size) return text('目前沒有開啟任何子代理。')
      const rows = [...agents.values()].map((a) => `- ${a.id}（${a.role}）｜狀態：${a.status}${a.lastReply ? `｜摘要：${clip(a.lastReply, 140)}` : ''}`)
      const extra = mainInbox.length ? `\n\n主代理未讀回報（${mainInbox.length} 則）：\n${mainInbox.map((m) => `- #${m.seq} ${m.from}：${clip(m.text, 200)}`).join('\n')}` : ''
      return text(`${rows.join('\n')}${extra}`)
    }
  }, {
    name: 'stop_subagent',
    label: '停止子代理',
    description: '停止並釋放不再需要的子代理（填子代理名稱，或 "all" 全部關閉）。',
    parameters: params({
      target: string('要停止的子代理名稱，或 "all" 關閉全部子代理')
    }),
    async execute(_id, { target }) {
      return text(await stopTarget(target))
    }
  }]

  return {
    mainTools,
    abortAll,
    disposeAll,
    whenIdle,
    /** 還在做，或做完了主代理還沒看過 */
    hasWork: () => running().length > 0 || unread().length > 0,
    collect: () => waitFor(unread().map((rec) => rec.id)),
    lost: () => dropped
  }
}
