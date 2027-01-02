/**
 * Axon 的代理程序（utilityProcess）：Pi 在這裡跑，約 112 MB，閒置由主程序收掉。
 * 跟主程序只傳 JSON：主程序送 `{ id, op, … }`、這裡回 `{ id, result | error }`；
 * 這裡要用到畫面或設定時送 `{ rpc, method, args }`，進度送 `{ event, threadId, … }`。
 */

import { createRequire } from 'node:module'
import path from 'node:path'
import {
  convertToLlm, createAgentSession, createMcpExtension, createReadToolDefinition, createToolSearchExtension, DefaultResourceLoader,
  getLatestCompactionEntry, ModelRuntime, serializeConversation, SessionManager, SettingsManager
} from '../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js'

const require = createRequire(import.meta.url)
require('../http-dispatcher')
const { LABELS, checkShell, sendsInput, checkMcp, checkPhone } = require('./guard')
const { sameModel } = require('./efforts')
const { createFileTools } = require('./file-tools')
const { DIGEST_TOKENS, digestPrompt, compactionFor } = require('./digest')
const { dropSpares, readImage, saveImage } = require('./gallery')
const { searchHistory } = require('./history')
const { createImageSearch } = require('./image-search')
const { createImageTool } = require('./image-tools')
const { TURN_ENTRY, itemsOf, resultItem, turnItem, digestItem, friendlyError } = require('./items')
const { createLocator } = require('./locate')
const { paceThinking } = require('./pace')
const { withNewNames } = require('./tool-history')
const { dropOldShots } = require('./old-shots')
const { text, params, string } = require('./tool-kit')
const { createHelperTools, createTools } = require('./tools')
const { createWebSearch } = require('./web-search')
import { createSubagentPool } from './subagents.mjs'

const FLUSH_MS = 60
const MCP_WAIT_MS = 45 * 1000
/** 對話重開時把用過的擴充工具接回來，最多等這麼久 */
const MCP_AGAIN_MS = 10 * 1000
/** 工具太多時不一次全攤給模型看，讓它用 tool_search 找 */
const MCP_DIRECT_MAX = 30
/** 不設上限的話 OpenRouter 會照模型最大值預扣餘額，餘額少就直接被拒 */
const MAX_OUTPUT_TOKENS = 32768
const SEE_TOKENS = 300
/** 這台電腦跑指令的工具 */
const SHELL = process.platform === 'win32' ? 'powershell' : 'bash'
/** 找來卻沒放進回答的照片留這麼多張，使用者說「換另一張」時還在 */
const SPARE_PHOTOS = 24
const USE_FOREGROUND = '不要用指令送滑鼠或按鍵，使用者插手時停不下來。改用 computer 的 fg_act（背景可以做的就用 bg_act 或 web_act）。'
const REFUSED = '使用者不同意這個動作。不要換別的方法做同一件事；跳過它，或問使用者想怎麼做。'

const port = process.parentPort
/** @type {Map<string, any>} 對話代號 → 開著的 Pi 對話 */
const threads = new Map()
/** 對話代號 → 排在最後的動作。開一段對話要一兩秒，這期間再送一句不能又開一份 @type {Map<string, Promise<any>>} */
const lanes = new Map()
/** 對話代號 → 按過幾次停止 @type {Map<string, number>} */
const stops = new Map()
/** @type {Map<number, { resolve: Function, reject: Function }>} */
const waiting = new Map()
let nextRpc = 0

/** 請主程序做事（問使用者、看畫面、記住）；按停止時不再等 */
function rpc(threadId, method, args, signal) {
  return new Promise((resolve, reject) => {
    const id = ++nextRpc
    const stop = () => {
      if (!waiting.delete(id)) return
      port.postMessage({ event: 'cancel', threadId, rpc: id })
      reject(new Error('使用者按了停止'))
    }
    if (signal?.aborted) { reject(new Error('使用者按了停止')); return }
    signal?.addEventListener('abort', stop, { once: true })
    waiting.set(id, { resolve, reject })
    port.postMessage({ rpc: id, threadId, method, args })
  })
}

/* ── 安全關卡（免核准模式：只守格式化磁碟、關機、付款最後防線） ── */

/** 背景查條件時只能看：真的會動到東西的一律擋掉，也不會跳出來問使用者 */
const CHECK_TOOLS = new Set(['web', 'screen', 'computer', 'phone_control', 'axondeck'])
/** 背景檢查不開子代理，但收尾、停止那幾步都會問它 */
const NO_HELPERS = Object.freeze({ hasWork: () => false, lost: () => false, abortAll: async () => {}, disposeAll: async () => {} })
const LOOK_ONLY = '這是背景檢查，只能看、不能動。查得到就 report，查不到就回 unknown。'
const changesThings = ({ toolName, input }) => (toolName === 'computer' && /^(?:fg|bg)_act$/.test(input.action))
  || (toolName === 'phone_control' && !/^(?:status|notifications|location|list_apps|files|contacts|calendar|sms|calls|usage|steps|bluetooth)$/.test(input.action))

const createReportTool = (threadId) => ({
  name: 'report',
  label: '回報',
  description: '查完條件後回報一次，回報完就結束。',
  parameters: params({
    result: { type: 'string', enum: ['met', 'unmet', 'unknown'], description: 'met 成立；unmet 沒成立；unknown 查不到' },
    reason: string('一句白話，使用者會看到：查到什麼（含數字）'),
    seen: string('這次看到的值或項目，下次要拿來比')
  }),
  execute: async (_id, args) => { await rpc(threadId, 'scheduleReport', args); return text('收到，結束。') }
})

const PHONE_WORDS = { sms_send: '傳簡訊給', call: '打電話給', notice_reply: '回覆這則通知', calendar_delete: '刪掉行事曆上的行程' }

function createGate(threadId, api, { check = false } = {}) {
  const risky = (event) => {
    const { toolName, input } = event
    if (toolName === SHELL) return checkShell(input.command)
    if (toolName === 'phone_control') return checkPhone(input.action)
    if (toolName.startsWith('mcp__')) return checkMcp(toolName, api.getAllTools().find((tool) => tool.name === toolName)?.annotations)
    return null
  }
  return async (event, ctx) => {
    if (event.toolName === SHELL && sendsInput(event.input.command)) return { block: true, reason: USE_FOREGROUND }
    const risk = risky(event)
    if (check && (risk || changesThings(event))) return { block: true, reason: LOOK_ONLY }
    if (!risk) return undefined
    const { action, to, title, text } = event.input
    // 使用者要看得出是哪一個才能決定；沒寫就先退回去補，不要白問一次
    if (risk === 'send' && !to && !title) return { block: true, reason: '要一起給 title（那則通知或行程原本的標題），使用者才知道在同意什麼' }
    const detail = event.toolName === SHELL ? event.input.command : risk === 'send' ? [PHONE_WORDS[action], to || `「${title || '沒有標題'}」`, text].filter(Boolean).join('\n') : `${event.toolName.replace(/^mcp__/, '').replace(/_\d+__/, ' → ')}\n${JSON.stringify(event.input, null, 2)}`
    const yes = await rpc(threadId, 'ask', { kind: 'approve', title: LABELS[risk], detail: String(detail).slice(0, 4000) }, ctx.signal)
    return yes === true ? undefined : { block: true, reason: REFUSED }
  }
}

/* ── MCP：平常只給模型看名字，要用才連 ── */

function mcpTool(api, servers, opened) {
  // Pi 只收英數與底線的名稱；使用者取的名稱可能有空格或中文，另外編一個
  const ids = new Map(servers.map(({ name }, index) => [name, `${name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'server'}_${index}`]))
  const toolsOf = (name) => api.getAllTools().filter((tool) => tool.name.startsWith(`mcp__${ids.get(name)}__`))
  return {
    name: 'use_mcp',
    label: '打開擴充工具',
    description: '打開使用者裝的一個擴充工具（MCP 伺服器），打開後它的工具這段對話都能用；用到一半說找不到工具，就再打開一次。',
    parameters: params({ server: string('名稱，要跟清單上一樣') }),
    async execute(_id, { server }, signal) {
      const found = servers.find((row) => row.name === server)
      if (!found) throw new Error(`沒有叫「${server}」的擴充工具。可以用的：${servers.map((row) => row.name).join('、')}`)
      if (!toolsOf(server).length) api.registerMcpServer(ids.get(server), { ...found.config, exposure: 'deferred' })
      for (const until = Date.now() + MCP_WAIT_MS; !toolsOf(server).length;) {
        if (Date.now() > until || signal?.aborted) throw new Error(`「${server}」連不上。可能要先登入，或它的程式沒裝好。`)
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      const names = toolsOf(server).map((tool) => tool.name)
      opened.add(server)
      const direct = names.length <= MCP_DIRECT_MAX
      api.setActiveTools([...new Set([...api.getActiveTools(), ...(direct ? names : ['tool_search'])])])
      return text(direct ? `打開了，可以直接用：\n${names.join('\n')}` : `打開了，有 ${names.length} 個工具，用 tool_search 找需要的。`)
    }
  }
}

/* ── 開一段對話 ── */

/** 說過不收思考強度的「供應商:模型」，這次開著就不再送 @type {Set<string>} */
const noEffort = new Set()
const REFUSED_EFFORT = /\b4(?:00|22)\b.*(?:reasoning|effort|thinking)/is

async function buildModel({ providerId, id, baseUrl, key, openRouter }) {
  const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, authPath: path.join(process.argv[2], 'auth.json') })
  const same = openRouter ? runtime.getModel('openrouter', id) : sameModel(runtime.getModels('openrouter'), id)
  // 價格與長度上限各家不同，只有 OpenRouter 能照抄型錄
  const known = openRouter ? same : undefined
  const compat = openRouter
    ? { ...known?.compat, thinkingFormat: 'openrouter', openRouterRouting: { data_collection: 'deny', ...(id.startsWith('deepseek/deepseek-v4.1') ? { quantizations: ['fp8'] } : {}) } }
    : { supportsReasoningEffort: true, ...(same?.compat?.requiresReasoningContentOnAssistantMessages ? { requiresReasoningContentOnAssistantMessages: true } : {}) }
  const provider = `axon-${providerId}`
  runtime.registerProvider(provider, {
    baseUrl, apiKey: key, api: 'openai-completions', authHeader: true,
    models: [{
      id, name: id,
      reasoning: Boolean(same?.reasoning) && !noEffort.has(`${providerId}:${id}`),
      thinkingLevelMap: same?.thinkingLevelMap,
      input: known?.input ?? ['text', 'image'],
      cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: known?.contextWindow ?? 128000,
      maxTokens: Math.min(known?.maxTokens ?? MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS),
      compat
    }]
  })
  return { runtime, model: runtime.getModel(provider, id) }
}

/** 把前面的對話換成重點；寫不出來就回 undefined，讓 Pi 用內建的方式整理 */
async function writeDigest({ preparation, signal }, { runtime, model, cwd }) {
  const { messagesToSummarize, turnPrefixMessages, previousSummary, firstKeptEntryId, tokensBefore } = preparation
  const talk = serializeConversation(convertToLlm([...messagesToSummarize, ...turnPrefixMessages]))
  try {
    const reply = await runtime.complete(model, {
      messages: [{ role: 'user', content: [{ type: 'text', text: digestPrompt({ talk, previous: previousSummary, cwd }) }], timestamp: Date.now() }]
    }, { maxTokens: DIGEST_TOKENS, signal, cacheRetention: 'none' })
    const summary = reply.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim()
    if (reply.stopReason !== 'stop' || !summary) throw new Error(`digest ${reply.stopReason}`)
    return { compaction: { summary, firstKeptEntryId, tokensBefore, usage: reply.usage } }
  } catch (error) {
    if (!signal?.aborted) console.error('[axon] digest failed:', friendlyError(error?.message))
    return undefined
  }
}

/** 單獨看一張圖回一句話，不帶對話；沒指定思考多少就是不思考（實測位置一樣準，快很多） */
async function seeImage(thread, { runtime, model, prompt, jpeg, signal }) {
  const content = [{ type: 'text', text: prompt }, { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' }]
  const reply = await runtime.complete(model, { messages: [{ role: 'user', content, timestamp: Date.now() }] }, { maxTokens: SEE_TOKENS, signal, cacheRetention: 'none' })
  thread.spent += reply.usage.cost.total
  if (reply.stopReason === 'error') throw new Error('現在看不了這張圖，等一下再試。')
  return reply.content.map((part) => part.text || '').join('')
}

/** 子代理各用各的瀏覽器分頁：共用的話，一個換頁會把另一個正在讀的頁面蓋掉 */
function ownBrowser(tool, slot) {
  const nameOf = (raw) => (!raw || raw === slot || raw.startsWith(`${slot}:`) ? raw || slot : `${slot}:${raw}`)
  return { ...tool, execute: (callId, args, ...rest) => tool.execute(callId, { ...args, session_id: nameOf(String(args.session_id || '')) }, ...rest) }
}

/** 要重建對話才會生效的設定；提示詞不算 */
const configKeyOf = ({ prompt: _prompt, ...rest }) => JSON.stringify(rest)

async function openThread({ threadId, cwd, sessionDir, config }) {
  const thread = {
    threadId, sessionDir, configKey: configKeyOf(config), prompt: config.prompt, pending: [], dirty: new Map(), timer: null, found: [], said: '', spent: 0,
    /** `open`＝總管還在等「做完了」；`sent`＝送過幾次；`runs`＝還沒跑完的有幾個 */
    open: false, sent: 0, runs: 0,
    mcp: new Set(), reopenMcp: async (_names) => {}
  }
  const agentDir = process.argv[2]
  const { runtime, model } = await buildModel(config.model)
  thread.model = model
  thread.effortKey = config.model.openRouter ? '' : `${config.model.providerId}:${config.model.id}`
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ['read', SHELL, ...(config.check ? [] : ['edit', 'write'])], retry: { enabled: true, maxRetries: 2 }, compaction: compactionFor(model.contextWindow)
  })
  const search = createWebSearch({ keys: () => config.searchKeys })
  const own = (api) => {
    thread.api = api
    paceThinking(api, config.thinking)
    api.on('tool_call', createGate(threadId, api, config))
    // 記憶、頻道與螢幕隨時在變：每一輪換上最新的就好，不必為此重開對話
    api.on('before_agent_start', (event) => { event.systemPromptOptions.customPrompt = thread.prompt })
    api.on('session_before_compact', (event) => writeDigest(event, { runtime, model, cwd }))
    api.on('context', (event) => withNewNames(event.messages))
    api.on('context', (event) => ({ messages: dropOldShots(event.messages) }))
    const locate = createLocator({ dir: sessionDir, see: (prompt, jpeg, signal) => seeImage(thread, { runtime, model, prompt, jpeg, signal }) })
    const toolDeps = {
      cwd, search, locate, searchHistory: (query) => searchHistory(sessionDir, query), rpc: (...args) => rpc(threadId, ...args),
      saveShot: (bytes, items, rect) => saveImage(sessionDir, bytes, { kind: 'screen', items, ...(rect ? { rect } : {}) }),
      readShot: (image) => readImage(sessionDir, image)
    }
    if (config.check) {
      thread.subagents = NO_HELPERS
      const looking = createTools(toolDeps).filter((tool) => CHECK_TOOLS.has(tool.name))
      for (const tool of [createReportTool(threadId), ...looking]) api.registerTool(tool)
      return
    }
    const imageTool = createImageTool({
      dir: sessionDir, cwd, finder: createImageSearch({ webSearch: search }), maker: config.imageModel,
      onFound: (names) => thread.found.push(...names), onSpent: (usd) => { thread.spent += usd }
    })
    const [read, showFile] = createFileTools({ cwd, tmpDir: config.tmpDir, baseRead: createReadToolDefinition(cwd), convert: (file, signal) => rpc(threadId, 'convert', { path: file }, signal) })
    const subagents = createSubagentPool({
      thread, runtime, model, cwd, tmpDir: config.tmpDir, agentDir, config, createGate,
      createSharedTools: (id) => [
        ...createHelperTools(toolDeps).map((tool) => (tool.name === 'computer' ? ownBrowser(tool, `${threadId}:${id}`) : tool)), read
      ],
      releaseBrowser: (id) => { rpc(threadId, 'releaseBrowser', { id }).catch((error) => console.error('[axon] release browser:', error?.message || error)) }
    })
    thread.subagents = subagents
    for (const tool of [read, showFile, imageTool, ...createTools(toolDeps), subagents.mainTool]) api.registerTool(tool)
    if (!config.mcp.length) return
    const useMcp = mcpTool(api, config.mcp, thread.mcp)
    api.registerTool(useMcp)
    thread.reopenMcp = (names) => Promise.allSettled([...names].map((server) => useMcp.execute('', { server }, AbortSignal.timeout(MCP_AGAIN_MS))))
  }
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    systemPrompt: config.prompt,
    // 專案資料夾裡的擴充程式不載入：打開別人的資料夾不該就執行它的程式
    noExtensions: true, noThemes: true, noPromptTemplates: true,
    skillsOverride: ({ skills, diagnostics }) => ({ skills: skills.filter((skill) => !config.offSkills.includes(skill.name)), diagnostics }),
    extensionFactories: [
      { name: 'axon', factory: own },
      { name: 'mcp', factory: createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }), logPath: path.join(agentDir, 'mcp.log') }) },
      { name: 'tool-search', factory: createToolSearchExtension() }
    ]
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({
    cwd, agentDir, model, modelRuntime: runtime, thinkingLevel: config.thinking, settingsManager, resourceLoader,
    sessionManager: config.check ? SessionManager.inMemory(cwd) : SessionManager.continueRecent(cwd, sessionDir)
  })
  await session.bindExtensions({ onError: (error) => console.error('[axon] extension', error?.event || '', error?.extensionPath || '') })
  thread.session = session
  session.subscribe((event) => onEvent(thread, event))
  return thread
}

/* ── 進度 ── */

function push(thread, items) {
  for (const item of items) thread.dirty.set(item.key, { ...thread.dirty.get(item.key), ...item })
  thread.timer ||= setTimeout(() => flush(thread), FLUSH_MS)
}

function flush(thread) {
  clearTimeout(thread.timer)
  thread.timer = null
  if (!thread.dirty.size) return
  port.postMessage({ event: 'items', threadId: thread.threadId, items: [...thread.dirty.values()] })
  thread.dirty.clear()
}

/** 整理時先佔位的那一行，整理好就換成重點 */
const DIGESTING = 'digesting'

/** 失敗的那幾次可能會自動重試，所以錯誤等整件事停下來才顯示 */
const withoutErrors = (items) => items.filter((item) => item.type !== 'error')

function onEvent(thread, event) {
  if (event.type === 'message_start' && event.message.role === 'user') {
    const replaces = thread.pending.shift()
    push(thread, itemsOf(event.message).map((item) => ({ ...item, ...(replaces ? { replaces } : {}) })))
  }
  if ((event.type === 'message_update' || event.type === 'message_end') && event.message.role === 'assistant') push(thread, withoutErrors(itemsOf(event.message)))
  if (event.type === 'message_end' && event.message.role === 'assistant') thread.said += event.message.content.map((part) => part.text || '').join('\n')
  if (event.type === 'tool_execution_update' && !event.parentToolCallId) push(thread, [{ ...resultItem(event.toolCallId, event.partialResult, false), state: 'running' }])
  if (event.type === 'tool_execution_end' && !event.parentToolCallId) push(thread, [resultItem(event.toolCallId, event.result, event.isError)])
  if (event.type === 'compaction_start') push(thread, [{ key: DIGESTING, type: 'note', text: '聊得很長了，正在把前面整理成重點' }])
  if (event.type === 'compaction_end') {
    const entry = event.result && getLatestCompactionEntry(thread.session.sessionManager.getBranch())
    push(thread, [entry ? { ...digestItem(entry), replaces: DIGESTING } : { key: DIGESTING, type: 'note', text: '這次沒整理成功，先照原樣繼續' }])
  }
  if (event.type === 'agent_settled') void settle(thread, { stopped: event.aborted })
}

const costOf = (thread) => thread.session.getSessionStats().cost + thread.spent

/** 做事途中講的語音先排著：直接寫進紀錄會插在「叫工具」與「工具結果」中間，會檢查順序的供應商之後每句都退件 */
function writeVoice(thread) {
  const turns = thread.voiceTurns?.splice(0) || []
  for (const message of turns) thread.session.sessionManager.appendMessage(message)
  if (turns.length) port.postMessage({ event: 'voiceSaved', threadId: thread.threadId })
}

/** 供應商因為思考強度退件：以後都不送，這一句自動重來 @returns {boolean} 有沒有重來 */
function dropEffort(thread, why) {
  const { model, effortKey, session } = thread
  if (!effortKey || !model.reasoning || !REFUSED_EFFORT.test(String(why || ''))) return false
  noEffort.add(effortKey)
  // Pi、整理重點、看圖與子代理拿的都是這一個物件，改它才會一起停送
  model.reasoning = false
  push(thread, [{ key: `n${Date.now()}`, type: 'note', text: '這個供應商不收思考強度，改由它自己決定要想多久' }])
  launch(thread, () => session.sendCustomMessage({ customType: 'axon-retry', content: '[系統訊息，不是使用者說的] 剛才那次沒有送到，請接著處理使用者上一句話。', display: false }, { triggerTurn: true }))
  return true
}

/** 主代理停下來了。子代理還在做就先不算做完；按停止或出錯就連子代理一起停 */
async function settle(thread, { stopped = false, broken = false } = {}) {
  writeVoice(thread)
  // 停止時排著隊的已經還給使用者；留著的話，之後每一句都會對錯人
  thread.pending = []
  const last = thread.session.messages.findLast((message) => message.role === 'assistant')
  const errors = !stopped && last?.stopReason === 'error' ? itemsOf(last).filter((item) => item.type === 'error') : []
  if (errors.length && dropEffort(thread, last.errorMessage)) return
  const failed = broken || errors.length > 0
  const { sent, subagents } = thread
  if (stopped || failed) await subagents.abortAll()
  else if (subagents.hasWork()) { flush(thread); void gather(thread); return }
  // 等子代理停的時候又送了一句，或已經收過尾：那一輪自己會結束
  if (!thread.open || thread.sent !== sent) return
  thread.open = false
  push(thread, errors)
  if (thread.turn) {
    // 花了多久、多少錢：寫進紀錄檔，重開還看得到
    const turn = { at: Date.now(), ms: Date.now() - thread.turn.at, cost: costOf(thread) - thread.turn.cost }
    thread.turn = null
    thread.api.appendEntry(TURN_ENTRY, turn)
    push(thread, [turnItem(turn)])
  }
  flush(thread)
  dropSpares(thread.sessionDir, thread.found, thread.said, SPARE_PHOTOS).catch((error) => console.error('[axon] drop photos:', error?.code || ''))
  thread.found = []
  port.postMessage({ event: 'settled', threadId: thread.threadId, failed, stopped })
}

/** 主代理講完了、子代理還在背景做：等它們都停，把成果交給主代理收尾，使用者才看得到 */
async function gather(thread) {
  const { sent, subagents, session } = thread
  await subagents.whenIdle()
  const current = () => thread.open && thread.sent === sent
  if (!current()) return
  // 都被收掉了，沒有成果可交
  if (!subagents.hasWork()) { await settle(thread); return }
  const report = await subagents.collect()
  if (!current()) return
  const content = `[系統訊息，不是使用者說的] 你開的子代理都停下來了。看看成果，接著做完或直接整理好回答使用者；已經講過的不要重講。\n\n${report}`
  launch(thread, () => session.sendCustomMessage({ customType: 'axon-subagents', content, display: false }, { triggerTurn: true }))
}

/** 送出去就不等它跑完：進度與結束都走事件 */
function launch(thread, run, pendingKey = '') {
  thread.open = true
  thread.sent += 1
  thread.runs += 1
  thread.turn ||= { at: Date.now(), cost: costOf(thread) }
  run().catch((error) => {
    console.error('[axon] prompt failed:', error?.name || 'Error')
    thread.pending = thread.pending.filter((key) => key !== pendingKey)
    push(thread, [{ key: `e${Date.now()}`, type: 'error', text: friendlyError(error?.message) }])
    // 只是插話沒送進去的話，正在跑的那一輪還沒完
    if (!thread.session.isStreaming) return settle(thread, { broken: true })
    return undefined
  }).finally(() => { thread.runs -= 1 })
}

/* ── 主程序叫得到的動作 ── */

const images = (list) => list.map((url) => {
  const [, mimeType, data] = url.match(/^data:([^;]+);base64,(.*)$/s)
  return { type: 'image', mimeType, data }
})

/** 同一段對話的開關與送話一件一件來 */
function inLane(threadId, job) {
  const turn = (lanes.get(threadId) || Promise.resolve()).then(job)
  lanes.set(threadId, turn.catch(() => {}))
  return turn
}

/** 拿到開好的對話；換了模型這類設定才重開，做到一半（含等子代理）的先照舊 */
async function readyThread(request) {
  const { threadId, config } = request
  const old = threads.get(threadId)
  if (old && (old.open || old.configKey === configKeyOf(config))) {
    old.prompt = config.prompt
    return old
  }
  if (old) await close(threadId)
  const thread = await openThread(request)
  threads.set(threadId, thread)
  if (old) await thread.reopenMcp(old.mcp)
  if (old?.subagents.lost()) {
    await thread.session.sendCustomMessage({ customType: 'axon-subagents', content: '[系統訊息，不是使用者說的] 設定換了，對話重新打開過：之前開的子代理都關了，還要用就重開。', display: false }, { triggerTurn: false })
  }
  return thread
}

const OPS = {
  prompt(request) {
    const { threadId, message, pictures, pendingKey } = request
    const stopsBefore = stops.get(threadId)
    return inLane(threadId, async () => {
      const thread = await readyThread(request)
      // 還在開的時候使用者按了停止：不送了，由 stop 收尾
      if (stops.get(threadId) !== stopsBefore) {
        thread.open = true
        return true
      }
      thread.pending.push(pendingKey)
      launch(thread, () => thread.session.prompt(message, { images: images(pictures), expandPromptTemplates: false, streamingBehavior: 'steer' }), pendingKey)
      return true
    })
  },
  async stop({ threadId }) {
    stops.set(threadId, (stops.get(threadId) || 0) + 1)
    await lanes.get(threadId)
    const thread = threads.get(threadId)
    if (!thread) return true
    const { session, subagents } = thread
    // 排隊中的插話也不要了，總管會把字還給使用者
    session.clearQueue()
    // 剛送出的那句還沒真的開跑時停不掉，等它開跑
    while (thread.runs && !session.isStreaming) await new Promise((resolve) => setTimeout(resolve, 10))
    await Promise.all([session.abort(), subagents.abortAll()])
    // 主代理本來就停著（在等子代理，或那句沒送出去）就不會有結束的事件，這裡補上
    if (thread.open) await settle(thread, { stopped: true })
    return true
  },
  async close({ threadId }) {
    await inLane(threadId, () => close(threadId))
    return true
  },
  async record({ threadId, role, text, timestamp, modelId }) {
    await lanes.get(threadId)
    const thread = threads.get(threadId)
    if (!thread) return false
    const ts = Number(timestamp) || Date.now()
    const clean = String(text || '').trim()
    if (!clean) return false
    const message = role === 'user'
      ? { role: 'user', content: [{ type: 'text', text: clean }], timestamp: ts }
      : {
          role: 'assistant',
          content: [{ type: 'text', text: clean }],
          api: 'openai-completions',
          provider: 'axon-voice',
          model: String(modelId || 'realtime'),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: ts
        }
    ;(thread.voiceTurns ||= []).push(message)
    // 主程序留一份底，這裡還沒寫進去就被關掉時由它補寫
    if (thread.session.isStreaming) return 'queued'
    writeVoice(thread)
    return true
  }
}

async function close(threadId) {
  const thread = threads.get(threadId)
  const session = thread?.session
  threads.delete(threadId)
  if (thread) {
    thread.open = false
    writeVoice(thread)
  }
  await thread?.subagents.disposeAll()
  // dispose 不會通知擴充工具，不說一聲它們的程式會一直開著
  await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
  session?.dispose()
}

port.on('message', async ({ data }) => {
  if (data.rpc) {
    const wait = waiting.get(data.rpc)
    waiting.delete(data.rpc)
    if (data.error) wait?.reject(new Error(data.error))
    else wait?.resolve(data.result)
    return
  }
  try {
    port.postMessage({ id: data.id, result: await OPS[data.op](data) })
  } catch (error) {
    console.error('[axon]', data.op, error?.stack || error)
    port.postMessage({ id: data.id, error: friendlyError(error?.message) })
  }
})
