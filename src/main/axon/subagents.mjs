/**
 * Axon 子代理協作引擎（跑在同一個 Pi utilityProcess 內，零額外程序啟動開銷）：
 * - 主代理用 `subagent` 一個工具開啟、傳話、等待、查看、停止子代理，可同時開好幾個平行分工
 * - 每個子代理共享目前對話／頻道的 cwd 與 tmpDir、共用同一套安全關卡（createGate）與費用累計（thread.spent）
 * - 支援主從雙向溝通＋子代理之間點對點／廣播互通（`peers`）：
 *   目標正在跑時即時插話（steer），已待命時自動喚醒處理，內建互傳上限防無窮迴圈
 */

import { createRequire } from 'node:module'
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager
} from '../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js'

const require = createRequire(import.meta.url)
const { friendlyError } = require('./items')
const { paceThinking } = require('./pace')
const { dropOldShots } = require('./old-shots')
const { params, string, text } = require('./tool-kit')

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
- 用 peers 互通：list 看其他代理的狀態；send 傳訊息給某一個（填名稱）、全部（"all"）或主代理（"main"），交換資料、核對或請對方幫忙；read 讀別人傳來的。
- 收到同組子代理的訊息時，直接處理並回傳有用資訊；雙方確認完畢就收尾，不要無意義客套來回互傳。
- 任務結束時把完整結論寫在最後回覆中，主代理會讀取並彙整給使用者。
- 用 computer 的背景瀏覽器時分頁是你自己的，每次交出結論就會關掉；主代理需要的內容與網址要寫進結論。`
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
    const prompt = `[來自 ${senderLabel} 的訊息]\n${body}\n\n（如需回覆對方或協作，請直接用 peers 的 send 傳給 "${fromId}"，完成工作後輸出最終結論。）`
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

  /** 主代理與同組子代理的狀態；`selfId` 是問的那一個 */
  function peersList(selfId) {
    const rows = [...agents.values()].map((a) => `- ${a.id}${a.id === selfId ? ' [自己]' : ''}（${a.role}，狀態：${a.status}）${a.lastReply ? `｜最新摘要：${clip(a.lastReply, 120)}` : ''}`)
    return ['- main（主代理）', ...rows].join('\n')
  }

  const createPeerTool = (selfId) => ({
    name: 'peers',
    label: '跟同組代理互通',
    description: '跟主代理與同組的子代理互通。action：list 看有誰、做到哪；send 傳訊息，對方在忙會馬上看到，閒著會被叫醒；read 讀跟你有關的訊息。',
    parameters: params({
      action: { type: 'string', enum: ['list', 'send', 'read'] },
      to: string('send：「main」主代理、「all」全部子代理，或某一個的名稱'),
      message: string('send：要說的話'),
      from: string('read 選填：只看誰傳的'),
      since_seq: { type: 'integer', minimum: 0, description: 'read 選填：只看編號比這個大的' }
    }, ['action']),
    async execute(_id, { action, to, message, from = '', since_seq = 0 }) {
      if (action === 'send') return text(sendMessage(selfId, to, message))
      return text(action === 'read' ? readMessages(selfId, { from, sinceSeq: since_seq }) : peersList(selfId))
    }
  })

  async function spawn({ name, role, task, wait = false }, signal) {
    if (disposed) throw new Error('目前對話已關閉')
    if (liveAgents().length >= MAX_SUBAGENTS) {
      throw new Error(`最多同時保留 ${MAX_SUBAGENTS} 個子代理，請先用 subagent 的 stop 收掉不需要的再建立。`)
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
        paceThinking(api, config.thinking)
        api.on('context', (event) => ({ messages: dropOldShots(event.messages) }))
        api.on('tool_call', createGate(thread.threadId, api))
        for (const tool of [...createSharedTools(id), createPeerTool(id)]) api.registerTool(tool)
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
    return `已啟動子代理「${id}」（角色：${cleanRole}），正在背景執行。你可以同時再啟動其他子代理平行分工，再用 subagent 的 wait 等它們做完並彙整結果；先回覆使用者也可以，它們都做完時系統會把成果交給你收尾。`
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
      if (a.status === 'running') return `${head}\n仍在執行中（已達本次等待上限），可稍後再 wait，或用 send 傳話給它。${a.lastReply ? `\n先前進度：${clip(a.lastReply, 600)}` : ''}`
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

  function overview() {
    if (!agents.size) return '目前沒有開啟任何子代理。'
    const rows = [...agents.values()].map((a) => `- ${a.id}（${a.role}）｜狀態：${a.status}${a.lastReply ? `｜摘要：${clip(a.lastReply, 140)}` : ''}`)
    const extra = mainInbox.length ? `\n\n主代理未讀回報（${mainInbox.length} 則）：\n${mainInbox.map((m) => `- #${m.seq} ${m.from}：${clip(m.text, 200)}`).join('\n')}` : ''
    return `${rows.join('\n')}${extra}`
  }

  const mainTool = {
    name: 'subagent',
    label: '子代理',
    description: `開子代理平行分工（最多同時 ${MAX_SUBAGENTS} 個）。它們跟你共用資料夾，能讀寫檔案、跑指令、上網、讀文件、用背景瀏覽器，彼此也能直接傳訊息。action：
- start 開一個（name、role、task）。要開好幾個就連續叫，再用一次 wait 收成果
- wait 等它們做完並取回結果（names 不給就是全部）
- send 補充指示或給新任務（names 填一個，或 all）
- list 看狀態；stop 停掉不需要的（names 填一個，或 all）`,
    parameters: params({
      action: { type: 'string', enum: ['start', 'wait', 'send', 'list', 'stop'] },
      name: string('start：短的識別名，像 researcher、coder'),
      role: string('start：負責什麼，2～10 字'),
      task: string('start：完整的任務，寫清楚範圍、輸入檔案、要交什麼、怎樣算完成；要跟別的子代理對接就寫對方名稱'),
      wait: { type: 'boolean', description: 'start：要不要等它做完才回，預設不等' },
      names: { type: 'array', items: { type: 'string' }, description: 'wait、send、stop：子代理名稱，或 all' },
      message: string('send：要說的話'),
      timeout_seconds: { type: 'integer', minimum: 10, maximum: 300, description: 'wait：最多等幾秒，預設 180' }
    }, ['action']),
    async execute(_id, { action, names = [], message, timeout_seconds = 180, ...args }, signal, onUpdate) {
      if (action === 'start') return text(await spawn(args, signal))
      if (action === 'list') return text(overview())
      if (action === 'wait') return text(await waitFor(names.includes('all') ? [] : names, timeout_seconds, signal, onUpdate))
      if (!names.length) throw new Error('要給 names（子代理名稱，或 all）')
      const done = []
      for (const name of names) done.push(action === 'send' ? sendMessage('main', name, message) : await stopTarget(name))
      return text(done.join('\n'))
    }
  }

  return {
    mainTool,
    abortAll,
    disposeAll,
    whenIdle,
    /** 還在做，或做完了主代理還沒看過 */
    hasWork: () => running().length > 0 || unread().length > 0,
    collect: () => waitFor(unread().map((rec) => rec.id)),
    lost: () => dropped
  }
}
