'use strict'

const { randomUUID } = require('crypto')
const { sendJson, sendProtocolError: sendError } = require('../local-proxy-http')
const convert = require('../ccswitch/gateway/convert')
const openai = require('../grokproxy/openai')

/**
 * 上游只講 Responses 串流的那幾家（Grok、ChatGPT）共用的請求處理。本機 HTTP 服務只有一個
 * （`agy/server.js`，同一個埠與金鑰），依模型名分過來；防護（127.0.0.1、Host、金鑰、body 上限）都在那邊做。
 * 上游狀態碼不透傳（只有 429 照回），錯誤訊息只用我們自己寫的字。
 *
 * 三種客戶端協議，上游一律是 Responses 串流：
 * - `/v1/chat/completions`（OpenAI Chat）→ 轉 Responses，再把串流轉回 Chat
 * - `/v1/messages`（Anthropic，Claude Code）→ 共用 CC Proxy 閘道的轉換器
 * - `/v1/responses`（OpenAI Responses，Codex 之類）→ 只換模型名，串流原樣轉送
 */

const FIRST_TOKEN_MS = 120_000
const IDLE_MS = 180_000

function statusFor(code) {
  if (code === 'BODY_TOO_LARGE') return 413
  if (code === 'INVALID_JSON') return 400
  if (code === 'NO_CREDENTIAL' || code === 'TOKEN_EXPIRED') return 503
  if (code === 'RATE_LIMITED') return 429
  if (code === 'CLIENT_ABORTED') return 499
  return 502
}

const COMMON_MESSAGES = Object.freeze({
  RATE_LIMITED: '上游要求稍後再試',
  UPSTREAM_TIMEOUT: '上游太久沒有回應',
  UPSTREAM_IDLE: '上游串流太久沒有動靜',
  UPSTREAM_FAILED: '上游回報這次生成失敗',
  BODY_TOO_LARGE: '請求太大',
  INVALID_JSON: '請求不是合法的 JSON'
})

/** Responses 原樣轉送時，從事件裡撿用量與最後的 response 物件 */
function trackResponses(collector, payload) {
  const type = String(payload?.type || '')
  if (type === 'response.output_text.delta' && typeof payload.delta === 'string') collector.text += payload.delta
  if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
    collector.final = payload.response || null
    collector.finish = type
    const usage = payload.response?.usage
    if (usage) {
      collector.usage = {
        input: Number(usage.input_tokens) || 0,
        output: Number(usage.output_tokens) || 0,
        cached: Number(usage.input_tokens_details?.cached_tokens) || 0,
        thought: Number(usage.output_tokens_details?.reasoning_tokens) || 0
      }
    }
  }
}

/**
 * Claude Code 會呼叫 count_tokens 估上下文。上游沒有這支，用字數粗估（約 4 字元一 token），
 * 比回 404 讓它整段功能失效好。
 */
async function handleCountTokens(req, res, request) {
  try {
    const { body } = request
    if (body === undefined) throw Object.assign(new Error('INVALID_JSON'), { code: 'INVALID_JSON' })
    const size = JSON.stringify([body?.system ?? '', body?.messages ?? [], body?.tools ?? []]).length
    sendJson(res, 200, { input_tokens: Math.ceil(size / 4) })
  } catch (error) {
    const code = error?.code || 'INVALID_JSON'
    sendError(res, 'anthropic', statusFor(code), code, COMMON_MESSAGES[code] || '無法計算 token')
  }
}

/**
 * @param {object} config
 * @param {{ responses: Function }} config.upstream
 * @param {{ resolveModel: Function, snapshot: Function }} config.catalog
 * @param {{ append: Function }} config.logs
 * @param {Record<string, string>} config.messages 這一家自己的錯誤說明（蓋過共用的）
 * @param {(request: object) => object} [config.shapeRequest] 送上游前最後一道（例如 ChatGPT 後端不收某些欄位）
 */
function createResponsesProxy(config) {
  const { upstream, catalog, logs } = config
  const messages = { ...COMMON_MESSAGES, ...config.messages }
  const shape = typeof config.shapeRequest === 'function' ? config.shapeRequest : (request) => request

  /** e2e 注入點（baseUrl／fetchImpl／credential），不經 IPC */
  let upstreamOptions = {}
  /** 共用服務的設定（只用到 logBodies），由 `agy/server.js` 綁上 */
  let settingsOf = () => ({ logBodies: false })

  /**
   * 依協議組上游請求與收集器。
   * @param {'openai'|'anthropic'|'responses'} protocol
   */
  function adapterFor(protocol, body, resolved) {
    const { model, mapped, effort } = resolved
    let adapter
    if (protocol === 'openai') {
      adapter = {
        request: openai.toResponsesRequest(body, mapped, ''),
        collector: openai.createCollector(model, body?.stream_options?.include_usage === true),
        mapper: openai
      }
    } else if (protocol === 'anthropic') {
      adapter = { request: convert.toResponsesRequest(body, mapped), collector: convert.createCollector(model), mapper: convert }
    } else {
      adapter = { request: { ...body, model: mapped }, collector: { usage: null, finish: '', final: null, text: '' }, mapper: null }
    }
    if (effort) adapter.request.reasoning = { ...(adapter.request.reasoning || {}), effort }
    adapter.request = shape(adapter.request)
    return adapter
  }

  /**
   * 三種協議共用的管線：解析模型 → 打上游串流 → 轉回客戶端協議 → 記日誌。
   * @param {'openai'|'anthropic'|'responses'} protocol
   * @param {{ raw: string, body: object | undefined }} request 共用服務已讀好的 body；`body` undefined＝不是合法 JSON
   */
  async function handleCompletion(req, res, protocol, request) {
    const startedMs = Date.now()
    const entry = { id: randomUUID(), ts: startedMs, protocol, path: String(req.url || '').split('?')[0], status: 0, durationMs: 0, stream: false }
    let adapter = null
    let wroteHeaders = false
    const controller = new AbortController()
    let timer = null
    let timeoutCode = ''
    const arm = (ms, code) => {
      clearTimeout(timer)
      timer = setTimeout(() => { timeoutCode = code; controller.abort() }, ms)
    }
    res.on('close', () => {
      clearTimeout(timer)
      if (!res.writableEnded) controller.abort()
    })

    try {
      const { raw, body } = request
      if (settingsOf().logBodies) entry.requestBody = raw
      if (body === undefined) throw Object.assign(new Error('INVALID_JSON'), { code: 'INVALID_JSON' })

      const resolved = catalog.resolveModel(body?.model, await catalog.snapshot({ options: upstreamOptions }))
      entry.model = resolved.model
      entry.mappedModel = resolved.effort ? `${resolved.mapped} · ${resolved.effort}` : resolved.mapped
      entry.stream = body?.stream === true
      adapter = adapterFor(protocol, body, resolved)

      arm(FIRST_TOKEN_MS, 'UPSTREAM_TIMEOUT')
      const response = await upstream.responses(adapter.request, { signal: controller.signal, options: upstreamOptions })
      const state = convert.newConsumeState()
      const write = (text) => { if (text && !res.writableEnded) res.write(text) }

      if (entry.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        })
        wroteHeaders = true
      }
      entry.status = 200

      await upstream.readSse(response, (payload, rawData) => {
        if (!adapter.mapper) {
          trackResponses(adapter.collector, payload)
          if (entry.stream) write(`event: ${payload.type || 'message'}\ndata: ${rawData}\n\n`)
          return
        }
        for (const delta of convert.consumeResponses(payload, state)) {
          const chunk = adapter.mapper.apply(adapter.collector, delta)
          if (entry.stream) write(chunk)
        }
      }, () => arm(IDLE_MS, 'UPSTREAM_IDLE'))
      clearTimeout(timer)

      if (!adapter.collector.finish) throw Object.assign(new Error('UPSTREAM_FAILED'), { code: 'UPSTREAM_FAILED' })
      if (entry.stream) {
        if (adapter.mapper) write(adapter.mapper.closeStream(adapter.collector))
      } else if (adapter.mapper) {
        sendJson(res, 200, adapter.mapper.toResponse(adapter.collector))
      } else if (adapter.collector.final) {
        sendJson(res, 200, adapter.collector.final)
      } else {
        throw Object.assign(new Error('UPSTREAM_FAILED'), { code: 'UPSTREAM_FAILED' })
      }
      if (settingsOf().logBodies) entry.responseBody = adapter.collector.text
    } catch (error) {
      clearTimeout(timer)
      const own = typeof error?.code === 'string' ? error.code : ''
      const code = timeoutCode || (controller.signal.aborted ? 'CLIENT_ABORTED' : '') ||
        (error?.message === 'UPSTREAM_FAILED' ? 'UPSTREAM_FAILED' : own) || 'INTERNAL_ERROR'
      entry.errorCode = code
      entry.status = statusFor(code)
      if (wroteHeaders) {
        if (adapter?.mapper && !res.writableEnded) res.write(adapter.mapper.errorStream(adapter.collector, code))
      } else if (!res.writableEnded && !res.headersSent) {
        if (error?.retryAfter) res.setHeader('retry-after', error.retryAfter)
        sendError(res, protocol === 'anthropic' ? 'anthropic' : 'openai', entry.status, code,
          error?.userMessage || messages[code] || `上游請求失敗（${code}）`)
      }
    } finally {
      if (!res.writableEnded) res.end()
      entry.durationMs = Date.now() - startedMs
      const usage = adapter?.collector?.usage
      if (usage) {
        entry.inputTokens = usage.input
        entry.outputTokens = usage.output
        entry.cachedTokens = usage.cached
        entry.thoughtTokens = usage.thought || 0
      }
      logs.append(entry)
    }
  }

  return {
    bindSettings(getSettings) { settingsOf = getSettings },
    configureUpstream(options) { upstreamOptions = options && typeof options === 'object' ? options : {} },
    getUpstreamOptions() { return upstreamOptions },
    handleCompletion,
    handleCountTokens
  }
}

module.exports = { createResponsesProxy, statusFor }
