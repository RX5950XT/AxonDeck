/**
 * Axon 的代理程序（utilityProcess）：Pi 在這裡跑，約 112 MB，閒置由主程序收掉。
 * 跟主程序只傳 JSON：主程序送 `{ id, op, … }`、這裡回 `{ id, result | error }`；
 * 這裡要用到畫面或設定時送 `{ rpc, method, args }`，進度送 `{ event, threadId, … }`。
 */

import { createRequire } from 'node:module'
import path from 'node:path'
import {
  convertToLlm, createAgentSession, createMcpExtension, createToolSearchExtension, DefaultResourceLoader,
  getLatestCompactionEntry, ModelRuntime, serializeConversation, SessionManager, SettingsManager
} from '../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js'

const require = createRequire(import.meta.url)
require('../http-dispatcher')
const { LABELS, checkShell, checkMcp } = require('./guard')
const { createFileTools, isDocument } = require('./file-tools')
const { DIGEST_TOKENS, digestPrompt, compactionFor } = require('./digest')
const { dropSpares, readImage, saveImage } = require('./gallery')
const { searchHistory } = require('./history')
const { createImageSearch } = require('./image-search')
const { createImageTools } = require('./image-tools')
const { TURN_ENTRY, itemsOf, resultItem, turnItem, digestItem, friendlyError } = require('./items')
const { createLocateTool } = require('./locate')
const { createTools, text, params, string } = require('./tools')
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
const USE_READER = '這種檔案直接讀是亂碼，改用 read_document。'
const REFUSED = '使用者不同意這個動作。不要換別的方法做同一件事；跳過它，或問使用者想怎麼做。'

const port = process.parentPort
/** @type {Map<string, any>} 對話代號 → 開著的 Pi 對話 */
const threads = new Map()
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

function createGate(threadId, api) {
  const risky = (event) => {
    const { toolName, input } = event
    if (toolName === SHELL) return checkShell(input.command)
    if (toolName.startsWith('mcp__')) return checkMcp(toolName, api.getAllTools().find((tool) => tool.name === toolName)?.annotations)
    return null
  }
  return async (event, ctx) => {
    if (event.toolName === 'read' && isDocument(String(event.input.path || ''))) return { block: true, reason: USE_READER }
    const risk = risky(event)
    if (!risk) return undefined
    const detail = event.toolName === SHELL ? event.input.command : `${event.toolName.replace(/^mcp__/, '').replace(/_\d+__/, ' → ')}\n${JSON.stringify(event.input, null, 2)}`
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

async function buildModel({ providerId, id, baseUrl, key, openRouter }) {
  const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, authPath: path.join(process.argv[2], 'auth.json') })
  const known = openRouter ? runtime.getModel('openrouter', id) : undefined
  const compat = openRouter
    ? { ...known?.compat, thinkingFormat: 'openrouter', openRouterRouting: { data_collection: 'deny', ...(id.startsWith('deepseek/deepseek-v4.1') ? { quantizations: ['fp8'] } : {}) } }
    : undefined
  const provider = `axon-${providerId}`
  runtime.registerProvider(provider, {
    baseUrl, apiKey: key, api: 'openai-completions', authHeader: true,
    models: [{
      id, name: id,
      reasoning: known?.reasoning ?? false,
      thinkingLevelMap: known?.thinkingLevelMap,
      input: known?.input ?? ['text', 'image'],
      cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: known?.contextWindow ?? 128000,
      maxTokens: Math.min(known?.maxTokens ?? MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS),
      ...(compat ? { compat } : {})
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

async function openThread({ threadId, cwd, sessionDir, config }) {
  const thread = { threadId, sessionDir, configKey: JSON.stringify(config), pending: [], dirty: new Map(), timer: null, found: [], said: '', spent: 0, mcp: new Set(), reopenMcp: async (_names) => {} }
  const agentDir = process.argv[2]
  const { runtime, model } = await buildModel(config.model)
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ['read', SHELL, 'edit', 'write'], retry: { enabled: true, maxRetries: 2 }, compaction: compactionFor(model.contextWindow)
  })
  const search = createWebSearch({ keys: () => config.searchKeys })
  const own = (api) => {
    thread.api = api
    api.on('tool_call', createGate(threadId, api))
    api.on('session_before_compact', (event) => writeDigest(event, { runtime, model, cwd }))
    const tools = createTools({
      search, searchHistory: (query) => searchHistory(sessionDir, query), rpc: (...args) => rpc(threadId, ...args),
      saveShot: (bytes, items, rect) => saveImage(sessionDir, bytes, { kind: 'screen', items, ...(rect ? { rect } : {}) }),
      readShot: (image) => readImage(sessionDir, image)
    })
    const imageTools = createImageTools({
      dir: sessionDir, cwd, finder: createImageSearch({ webSearch: search }), maker: config.imageModel,
      onFound: (names) => thread.found.push(...names), onSpent: (usd) => { thread.spent += usd }
    })
    const locate = createLocateTool({ dir: sessionDir, see: (prompt, jpeg, signal) => seeImage(thread, { runtime, model, prompt, jpeg, signal }) })
    const fileTools = createFileTools({ cwd, tmpDir: config.tmpDir, convert: (file, signal) => rpc(threadId, 'convert', { path: file }, signal) })
    const subToolNames = new Set(['web_search', 'web_fetch', 'search_history', 'list_channels', 'read_channel', 'cua_browser'])
    const subagents = createSubagentPool({
      thread, runtime, model, cwd, tmpDir: config.tmpDir, agentDir, config, createGate,
      createSharedTools: () => [...tools.filter((t) => subToolNames.has(t.name)), ...fileTools.filter((t) => t.name === 'read_document')]
    })
    thread.subagents = subagents
    for (const tool of [...tools, ...imageTools, locate, ...fileTools, ...subagents.mainTools]) api.registerTool(tool)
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
    sessionManager: SessionManager.continueRecent(cwd, sessionDir)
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
  if (event.type === 'agent_settled') settle(thread)
}

const costOf = (thread) => thread.session.getSessionStats().cost + thread.spent

function settle(thread) {
  // 停止時排著隊的已經還給使用者；留著的話，之後每一句都會對錯人
  thread.pending = []
  const last = thread.session.messages.findLast((message) => message.role === 'assistant')
  const failed = last?.stopReason === 'error'
  if (failed) push(thread, itemsOf(last).filter((item) => item.type === 'error'))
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
  port.postMessage({ event: 'settled', threadId: thread.threadId, failed })
}

/* ── 主程序叫得到的動作 ── */

const images = (list) => list.map((url) => {
  const [, mimeType, data] = url.match(/^data:([^;]+);base64,(.*)$/s)
  return { type: 'image', mimeType, data }
})

const OPS = {
  async prompt(request) {
    const { threadId, message, pictures, pendingKey } = request
    let thread = threads.get(threadId)
    const old = thread
    if (thread && !thread.session.isStreaming && thread.configKey !== JSON.stringify(request.config)) thread = await close(threadId)
    if (!thread) {
      thread = await openThread(request)
      threads.set(threadId, thread)
      if (old) await thread.reopenMcp(old.mcp)
    }
    thread.pending.push(pendingKey)
    thread.turn ||= { at: Date.now(), cost: costOf(thread) }
    // 不等它跑完：進度與結束都走事件
    thread.session.prompt(message, { images: images(pictures), expandPromptTemplates: false, ...(thread.session.isStreaming ? { streamingBehavior: 'steer' } : {}) })
      .catch((error) => {
        console.error('[axon] prompt failed:', error?.name || 'Error')
        push(thread, [{ key: `e${Date.now()}`, type: 'error', text: friendlyError(error?.message) }])
        settle(thread)
      })
    return true
  },
  async stop({ threadId }) {
    const thread = threads.get(threadId)
    const session = thread?.session
    // 排隊中的插話也不要了，總管會把字還給使用者；一併中止進行中的子代理
    await thread?.subagents?.abortAll()
    session?.clearQueue()
    await session?.abort()
    return true
  },
  async close({ threadId }) {
    await close(threadId)
    return true
  },
  async record({ threadId, role, text, timestamp, modelId }) {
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
    thread.session.sessionManager.appendMessage(message)
    return true
  }
}

async function close(threadId) {
  const thread = threads.get(threadId)
  const session = thread?.session
  threads.delete(threadId)
  await thread?.subagents?.disposeAll()
  // dispose 不會通知擴充工具，不說一聲它們的程式會一直開著
  await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
  session?.dispose()
  return undefined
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
