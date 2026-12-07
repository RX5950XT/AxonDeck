'use strict'

const { createResponsesProxy } = require('../agy/responses-proxy')
const catalog = require('./catalog')
const logs = require('./logs')
const upstream = require('./upstream')

/**
 * Grok 反代的請求處理：模型名是 `grok-*` 的請求由 `agy/server.js` 轉到這裡。
 * 管線與三種協議的轉換在 `agy/responses-proxy.js`（跟 ChatGPT 共用）。
 */
module.exports = createResponsesProxy({
  upstream,
  catalog,
  logs,
  messages: {
    QUOTA_EXHAUSTED: 'Grok 本週額度已用完，等重置後再試',
    UPSTREAM_AUTH: '上游拒絕了 Grok 登入（可能要重新登入 grok）'
  }
})
