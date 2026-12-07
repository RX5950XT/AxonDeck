'use strict'

const { createResponsesProxy } = require('../agy/responses-proxy')
const { forCodexBackend } = require('../ccswitch/gateway/convert')
const catalog = require('./catalog')
const logs = require('./logs')
const upstream = require('./upstream')

/**
 * ChatGPT 反代的請求處理：模型名是 `gpt-*`／`codex-*` 的請求由 `agy/server.js` 轉到這裡。
 * 管線跟 Grok 共用（`agy/responses-proxy.js`），差在 Codex 後端只收它那一套欄位。
 */
function shapeRequest(request) {
  const out = forCodexBackend(request)
  delete out.top_p
  // Codex 後端的 input 只收陣列（公版 API 允許直接給字串）
  if (typeof out.input === 'string') out.input = [{ role: 'user', content: [{ type: 'input_text', text: out.input }] }]
  // Codex 後端沒有 instructions 會回 400
  if (typeof out.instructions !== 'string') out.instructions = ''
  return out
}

module.exports = createResponsesProxy({
  upstream,
  catalog,
  logs,
  shapeRequest,
  messages: {
    RATE_LIMITED: 'ChatGPT 額度用完或上游要求稍後再試',
    UPSTREAM_AUTH: '上游拒絕了 ChatGPT 登入（可能要在終端機重新登入 codex）',
    UPSTREAM_REJECTED: 'ChatGPT 後端不接受這個請求（模型名或參數不支援）'
  }
})
