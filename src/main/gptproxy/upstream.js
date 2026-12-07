'use strict'

const { setTimeout: delay } = require('timers/promises')
const credential = require('../ccswitch/gateway/credential')
const { readSse } = require('../local-proxy-http')

/**
 * ChatGPT 訂閱的上游：Codex CLI 自己打的 `chatgpt.com/backend-api/codex`。
 *
 * 實測（2026-12-07）：
 * - `/responses` 只收串流；`store` 要 false、不收 `max_output_tokens`／`temperature`（見 gateway/convert.forCodexBackend）。
 * - `/models` 要帶 `client_version`，版本太舊會拿到空清單；回 `{ models: [{ slug, visibility, supported_reasoning_levels… }] }`。
 * - 額度在 `/backend-api/wham/usage`（跟額度儀表板同一支）。
 *
 * 憑證沿用 `~/.codex/auth.json`（Codex CLI 登入的那組 ChatGPT OAuth），過期由 `credential.js` 換新並寫回——跟 CC Proxy 閘道同一套。
 */

const BASE_URL = 'https://chatgpt.com/backend-api/codex'
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
/** 查不到本機 Codex CLI 版本時用的版本（太舊上游會回空清單） */
const FALLBACK_CLIENT_VERSION = '0.174.0'
const PROVIDER = 'codex'

class UpstreamError extends Error {
  /** @param {string} code @param {number} status @param {string} [retryAfter] */
  constructor(code, status, retryAfter) {
    super(code)
    this.code = code
    this.status = status
    if (retryAfter) this.retryAfter = retryAfter
  }
}

function credOf(options) {
  return options?.credential || credential
}

let clientVersion = ''
/** 本機 Codex CLI 的版本（只問一次）；沒裝就用固定版本 */
async function versionOf(options) {
  if (options?.clientVersion) return options.clientVersion
  if (!clientVersion) {
    const found = await require('../ccswitch/cli-version').runVersion('codex').catch(() => '')
    clientVersion = String(found || '').match(/\d+\.\d+\.\d+/)?.[0] || FALLBACK_CLIENT_VERSION
  }
  return clientVersion
}

/**
 * @param {object} options
 * @param {boolean} force
 * @returns {Promise<Record<string, string>>}
 */
async function authHeaders(options, force) {
  try {
    const { token, accountId } = await credOf(options).acquire(PROVIDER, { force })
    return {
      Authorization: `Bearer ${token}`,
      'chatgpt-account-id': accountId || '',
      originator: 'codex_cli_rs',
      'OpenAI-Beta': 'responses=experimental'
    }
  } catch (error) {
    const code = error?.code === 'NO_CREDENTIAL' ? 'NO_CREDENTIAL' : 'TOKEN_EXPIRED'
    const wrapped = new Error(error?.userMessage || 'ChatGPT 登入無法使用，請在終端機重跑一次 codex 登入')
    wrapped.code = code
    wrapped.userMessage = wrapped.message
    throw wrapped
  }
}

/** 上游狀態碼 → 我們的錯誤代碼（不透傳上游 body） */
function codeForStatus(status) {
  if (status === 429) return 'RATE_LIMITED'
  if (status === 401 || status === 403) return 'UPSTREAM_AUTH'
  if (status === 400) return 'UPSTREAM_REJECTED'
  return `UPSTREAM_${status}`
}

/**
 * 打一次上游，401 換 token 重來、502／503／504 等半秒重試一次。失敗一律丟 UpstreamError。
 * @param {string} url 完整網址
 * @returns {Promise<Response>}
 */
async function request(url, { method = 'GET', body, signal, accept = 'application/json', options = {} }) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  let force = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetchImpl(url, {
      method,
      headers: {
        Accept: accept,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(await authHeaders(options, force))
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal
    })
    if (response.ok) return response
    try {
      await response.body?.cancel()
    } catch {
      // 已經關了
    }
    const retryable = attempt === 0 && (response.status === 401 || [502, 503, 504].includes(response.status))
    if (!retryable) {
      throw new UpstreamError(codeForStatus(response.status), response.status, response.headers?.get?.('retry-after') || '')
    }
    force = response.status === 401
    if (force) credOf(options).invalidate(PROVIDER)
    else await delay(500, undefined, { signal })
  }
  throw new UpstreamError('UPSTREAM_UNREACHABLE', 502)
}

/** 送 Responses 請求（一律串流），回傳 ok 的 Response，body 是 SSE */
function responses(body, { signal, options = {} } = {}) {
  return request(`${options.baseUrl || BASE_URL}/responses`, {
    method: 'POST', body: { ...body, stream: true }, signal, accept: 'text/event-stream', options
  })
}

/** @returns {Promise<object>} 上游 `/models` */
async function models({ signal, options = {} } = {}) {
  const url = `${options.baseUrl || BASE_URL}/models?client_version=${encodeURIComponent(await versionOf(options))}`
  return (await request(url, { signal, options })).json()
}

/** @returns {Promise<object>} `/wham/usage` */
async function usage({ signal, options = {} } = {}) {
  const url = options.baseUrl ? `${options.baseUrl}/usage` : USAGE_URL
  return (await request(url, { signal, options })).json()
}

/**
 * 憑證檢查：讀得到、沒過期就算連上。不打上游（狀態每 5 秒輪詢一次）。
 * @returns {Promise<{ connected: boolean, code: string, message: string, sources: { cli: boolean } }>}
 */
async function credentialStatus(options = {}) {
  const sources = { cli: credOf(options) === credential ? credential.detect().codex : true }
  try {
    await authHeaders(options, false)
    return { connected: true, code: '', message: '', sources }
  } catch (error) {
    return { connected: false, code: error.code, message: error.userMessage, sources }
  }
}

module.exports = {
  BASE_URL,
  UpstreamError,
  credentialStatus,
  models,
  readSse,
  responses,
  usage
}
