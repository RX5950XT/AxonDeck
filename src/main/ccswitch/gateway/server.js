'use strict'

/**
 * Claude Code 專用的本機閘道（Main Process）：所有來源聚合成一個 Anthropic 端點。
 *
 *     Claude Code → http://127.0.0.1:<port>/v1/messages → 依模型名分到各供應商
 *
 * 模型名長 `<供應商>/<模型>`，要打哪裡、用哪把金鑰由 main 的 `providers.resolveModel` 決定，
 * 客戶端指定不了網址。上游講 Responses／Chat 的在這裡轉換；本來就講 Anthropic 的
 * （OpenRouter、反向代理）只換模型名與金鑰，內容原樣轉送。
 *
 * 防護寫法沿用 AGY 的 `agy/server.js`：**只綁 127.0.0.1**、`Host` 必須是本機
 * （擋 DNS rebinding）、強制帶金鑰、請求本體有上限。
 */

const http = require('http')
const { setTimeout: delay } = require('timers/promises')
const { safeEqual, hostAllowed, presentedKey, readSse, sendJson } = require('../../local-proxy-http')
const convert = require('./convert')
const clientHeaders = require('./client-headers')

const HOST = '127.0.0.1'
const MAX_BODY_BYTES = 32 * 1024 * 1024
/** 上游錯誤內容最多讀這麼多 */
const MAX_ERROR_BYTES = 64 * 1024
/** 首個 token 的等待上限；之後改看閒置 */
const FIRST_TOKEN_MS = 120_000
const IDLE_MS = 180_000

let server = null
/** @type {{ port: number, apiKey: string, resolveModel: (name: string) => Promise<object>, listModels: () => Promise<Array<object>> }} */
let settings = { port: 0, apiKey: '', resolveModel: async () => { throw new Error('NOT_READY') }, listModels: async () => [] }
let startedAt = 0

// ===== 共用小工具 =====

/**
 * 錯誤要長成 Anthropic 的形狀，否則 Claude Code 解析不了。
 * @param {import('http').ServerResponse} res
 * @param {number} status
 * @param {string} message
 */
function sendError(res, status, message) {
  sendJson(res, status, {
    type: 'error',
    error: { type: status === 401 ? 'authentication_error' : 'api_error', message }
  })
}

/**
 * @param {import('http').IncomingMessage} req
 * @returns {Promise<object>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    /** @type {Buffer[]} */
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('BODY_TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error('INVALID_JSON'))
      }
    })
    req.on('error', () => reject(new Error('READ_FAILED')))
  })
}

// ===== 上游 =====

/** 本來就講 Anthropic 的上游要看得到這幾個標頭 */
const PASS_HEADERS = Object.freeze(['anthropic-version', 'anthropic-beta', 'user-agent'])

/**
 * @param {object} target `providers.resolveModel` 的結果
 * @param {object} body Claude Code 送來的請求
 */
function upstreamBody(target, body) {
  if (target.wire === 'anthropic') return { ...body, model: target.model }
  return target.wire === 'responses'
    ? convert.toResponsesRequest(body, target.model)
    : convert.toChatRequest(body, target.model)
}

/** @param {object} target @param {import('http').IncomingMessage} req @param {object} body */
function upstreamHeaders(target, req, body) {
  const passed = target.wire === 'anthropic'
    ? Object.fromEntries(PASS_HEADERS.filter((name) => req.headers[name]).map((name) => [name, String(req.headers[name])]))
    : target.builtin === 'opencode-go' ? clientHeaders.forOpenCode(req.headers, body) : {}
  return {
    'Content-Type': 'application/json',
    Accept: target.wire === 'anthropic' && body.stream !== true ? 'application/json' : 'text/event-stream',
    ...passed,
    ...(target.key ? (target.xApiKey ? { 'x-api-key': target.key } : { Authorization: `Bearer ${target.key}` }) : {})
  }
}

/**
 * 502／503／504 等半秒再試一次，不重播已開始的串流。
 * @param {object} target
 * @param {{ method: string, headers: object, body: string, signal: AbortSignal }} init
 * @returns {Promise<Response>}
 */
async function callUpstream(target, init) {
  const response = await fetch(target.url, init)
  if (![502, 503, 504].includes(response.status)) return response
  await discard(response)
  await delay(500, undefined, { signal: init.signal })
  return fetch(target.url, init)
}

/** 沒有消耗掉 body 的話 undici 的連線會卡到 GC @param {Response} response */
async function discard(response) {
  try {
    await response.body?.cancel()
  } catch {
    // 已經關了
  }
}

/** @param {Response} response @param {number} max @returns {Promise<string>} */
async function readText(response, max) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body || []) {
    size += chunk.length
    if (size > max) return ''
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * 上游失敗。429 帶 retry-after 原樣回；401／403 收斂成 502，不然 Claude Code 會誤判成自己的金鑰壞了。
 * 本來就講 Anthropic 的上游，其他 4xx 原樣回：Claude Code 靠內容判斷「對話太長要壓縮」。
 * @param {import('http').ServerResponse} res
 * @param {Response} response
 * @param {object} target
 */
async function sendUpstreamFailure(res, response, target) {
  const { status } = response
  if (status === 429) {
    const retryAfter = response.headers.get('retry-after')
    if (retryAfter) res.setHeader('retry-after', retryAfter)
    await discard(response)
    return sendError(res, 429, '上游要求稍後再試')
  }
  if (target.wire === 'anthropic' && status >= 400 && status < 500 && status !== 401 && status !== 403) {
    const text = await readText(response, MAX_ERROR_BYTES).catch(() => '')
    // 有些上游會把送去的金鑰回填在錯誤裡
    if (text && !(target.key && text.includes(target.key))) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end(text)
    }
  }
  await discard(response)
  return sendError(res, 502, status === 401 || status === 403
    ? `上游拒絕了金鑰（HTTP ${status}），請到 AxonDeck 設定頁「模型設定」檢查`
    : `上游回應失敗（HTTP ${status}）`)
}

// ===== 回應 =====

/** 逾時、客戶端斷線、關閉閘道都靠這顆中止上游；計時從送出請求就開始 @param {import('http').ServerResponse} res */
function createWatch(res) {
  const controller = new AbortController()
  const watch = {
    signal: controller.signal,
    code: '',
    timer: null,
    arm(ms, code) {
      clearTimeout(watch.timer)
      watch.timer = setTimeout(() => { watch.code = code; controller.abort() }, ms)
    },
    touch: () => watch.arm(IDLE_MS, 'UPSTREAM_IDLE'),
    stop: () => clearTimeout(watch.timer)
  }
  res.on('close', () => { watch.stop(); controller.abort() })
  watch.arm(FIRST_TOKEN_MS, 'UPSTREAM_TIMEOUT')
  return watch
}

/** 原樣轉送（上游本來就講 Anthropic） */
async function relay(res, response, watch) {
  res.writeHead(200, {
    'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  try {
    for await (const chunk of response.body) {
      watch.touch()
      if (!res.write(chunk)) await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve) })
    }
    res.end()
  } catch {
    // 已經開始送了，只能斷線讓 Claude Code 自己重試；正常結束會讓它以為收完了
    res.destroy()
  }
}

/** 轉換成 Anthropic 的形狀再回 @param {string} model 回給 Claude Code 的仍是它送來的那個名字（含 `[1m]`） */
async function respondConverted(res, response, watch, { wire, model, stream }) {
  const collector = convert.createCollector(model)
  const state = convert.newConsumeState()
  const consume = wire === 'responses' ? convert.consumeResponses : convert.consumeChat
  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive'
    })
  }
  try {
    await readSse(response, (payload) => {
      for (const delta of consume(payload, state)) {
        const chunk = convert.apply(collector, delta)
        if (stream && chunk) res.write(chunk)
      }
    }, watch.touch)
    if (!collector.finish) throw new Error('UPSTREAM_STREAM_FAILED')
    if (!stream) sendJson(res, 200, convert.toResponse(collector))
    else if (!res.writableEnded) res.end(convert.closeStream(collector))
  } catch {
    if (!stream) sendError(res, 502, watch.code ? '上游太久沒有回應' : '上游串流中斷')
    else if (!res.writableEnded) res.end(convert.errorStream(collector, watch.code || 'UPSTREAM_STREAM_FAILED'))
  }
}

// ===== 請求處理 =====

/**
 * 網址、方法、金鑰、內容都對才回請求本體；不對就直接回錯誤。
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @returns {Promise<object | null>}
 */
async function acceptRequest(req, res) {
  const refuse = (status, message) => { sendError(res, status, message); return null }
  if (!hostAllowed(req)) return refuse(400, '只接受本機請求')
  const { pathname } = new URL(req.url || '/', `http://${HOST}`)
  // `/health` 刻意不需鑑權：頁面與客戶端都靠它探測
  if (pathname === '/health') {
    sendJson(res, 200, { ok: true, uptimeMs: startedAt ? Date.now() - startedAt : 0 })
    return null
  }
  // 舊版網址帶供應商代號；更新前就開著的 Claude Code 還會打過來
  if (/^\/[^/]+\/v1\/messages$/.test(pathname)) return refuse(400, 'AxonDeck 已更新，請重開 Claude Code；重開還是一樣，就到「AI 設定 → 模型管理」重新選轉接模型')
  const listing = pathname === '/v1/models'
  if (!listing && pathname !== '/v1/messages') return refuse(404, '沒有這個端點')
  if (req.method !== (listing ? 'GET' : 'POST')) return refuse(405, `只接受 ${listing ? 'GET' : 'POST'}`)
  if (!settings.apiKey || !safeEqual(presentedKey(req), settings.apiKey)) return refuse(401, '金鑰不正確')
  if (listing) {
    // Claude Code 啟動時來要整份清單，列在它的 /model
    sendJson(res, 200, { data: await settings.listModels(), has_more: false })
    return null
  }
  try {
    const body = await readBody(req)
    return body && typeof body === 'object' && !Array.isArray(body) ? body : refuse(400, '請求不是合法 JSON')
  } catch (error) {
    return refuse(400, error.message === 'BODY_TOO_LARGE' ? '請求太大' : '請求不是合法 JSON')
  }
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 */
async function handle(req, res) {
  const body = await acceptRequest(req, res)
  if (!body) return
  const model = typeof body.model === 'string' ? body.model : ''
  let target
  try {
    target = await settings.resolveModel(convert.stripContextMarker(model))
  } catch (error) {
    // 400：重試也不會好，讓 Claude Code 直接把原因顯示出來
    sendError(res, 400, error?.userMessage || '模型設定讀取失敗')
    return
  }

  const watch = createWatch(res)
  let response
  try {
    response = await callUpstream(target, {
      method: 'POST',
      headers: upstreamHeaders(target, req, body),
      body: JSON.stringify(upstreamBody(target, body)),
      signal: watch.signal
    })
  } catch {
    watch.stop()
    sendError(res, 502, watch.code ? '上游太久沒有回應' : '無法連線上游')
    return
  }
  if (!response.ok) await sendUpstreamFailure(res, response, target)
  else if (target.wire === 'anthropic') await relay(res, response, watch)
  else await respondConverted(res, response, watch, { wire: target.wire, model, stream: body.stream === true })
  watch.stop()
}

// ===== 生命週期 =====

/**
 * @param {{ port: number, apiKey: string, resolveModel: (name: string) => Promise<object>, listModels: () => Promise<Array<object>> }} next
 * @returns {Promise<{ port: number }>}
 */
function start(next) {
  settings = { ...settings, ...next }
  if (server) return Promise.resolve({ port: server.address()?.port || settings.port })
  return new Promise((resolve, reject) => {
    const instance = http.createServer((req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent) sendError(res, 500, '閘道內部錯誤')
        else if (!res.writableEnded) res.end()
      })
    })
    instance.on('error', (error) => {
      if (server === instance) server = null
      reject(error)
    })
    instance.listen(settings.port, HOST, () => {
      server = instance
      startedAt = Date.now()
      resolve({ port: instance.address().port })
    })
  })
}

/** @returns {Promise<void>} */
function stop() {
  if (!server) return Promise.resolve()
  const instance = server
  server = null
  startedAt = 0
  // close() 只等連線自己結束；卡住的上游請求會讓關閘道、退出 App 一直等 → 直接切斷，
  // 各請求的 res 'close' 會連帶中止上游 fetch
  const closed = new Promise((resolve) => instance.close(() => resolve()))
  instance.closeAllConnections()
  return closed
}

/**
 * @returns {{ running: boolean, port: number, baseUrl: string }}
 */
function status() {
  const port = server?.address()?.port || 0
  return {
    running: Boolean(server),
    port,
    baseUrl: port ? `http://${HOST}:${port}` : ''
  }
}

module.exports = { HOST, start, stop, status }
