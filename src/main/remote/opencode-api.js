'use strict'

/**
 * OpenCode 2 的背景服務（畫面只是它的客戶端）：換模型沒有可以打的指令，要跟這個服務講。
 * 位址與密碼是它自己寫的檔，每次重讀；密碼只拿來連本機，不留、不印。
 */

const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { setTimeout: delay } = require('timers/promises')
const { fail } = require('../user-error')

const ASK_MS = 15 * 1000
const serviceFile = () => path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'opencode', 'service.json')

/** @returns {Promise<{ url: string, password: string } | null>} */
async function service() {
  try {
    const { url, password } = JSON.parse(await fs.readFile(serviceFile(), 'utf8'))
    return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/?$/.test(url) && typeof password === 'string' ? { url: url.replace(/\/$/, ''), password } : null
  } catch { return null }
}

async function request({ url, password }, method, route, body) {
  const response = await fetch(`${url}${route}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(ASK_MS),
    headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  })
  if (!response.ok) throw fail('OPENCODE_HTTP', `OpenCode 沒有照做（${response.status}）`)
  return response.status === 204 ? null : response.json()
}

/** 服務沒開著（重開機後第一次）就叫 CLI 開起來再試一次 */
async function ask(method, route, body) {
  const known = await service()
  if (known) {
    try { return await request(known, method, route, body) } catch (error) { if (error?.code === 'OPENCODE_HTTP') throw error }
  }
  await require('../ccswitch/plugins').cli('opencode', ['api', 'model.list'], ASK_MS * 2)
  const fresh = await service()
  if (!fresh) throw fail('OPENCODE_OFF', 'OpenCode 的背景服務沒有開起來')
  return request(fresh, method, route, body)
}

/** `供應商/模型` → 服務要的寫法；模型代號自己也可能有 `/` */
function modelRef(model, effort) {
  const at = String(model).indexOf('/')
  if (at < 1) throw fail('BAD_MODEL', '這個模型名稱不對')
  return { providerID: model.slice(0, at), id: model.slice(at + 1), ...(effort ? { variant: effort } : {}) }
}

/** 間隔要比它載入時停在半套清單的時間長（2.6.7 實測最久 0.2 秒） */
const SETTLE_MS = 400
const SETTLE_TRIES = 12
/** 服務剛醒的半秒內先回空的、再回還沒套用設定的；連兩次一樣才是真的 @returns {Promise<any[]>} */
async function listModels() {
  let rows = []
  for (let last = '', tries = 0; tries < SETTLE_TRIES; tries++) {
    rows = (await ask('GET', '/api/model')).data
    const now = JSON.stringify(rows)
    if (rows.length && now === last) break
    last = now
    await delay(SETTLE_MS)
  }
  return rows
}
const switchModel = (sessionId, model, effort) => ask('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { model: modelRef(model, effort) })
/** 開畫面時不能指定模型，所以先開好一段對話再接上去 @returns {Promise<string>} */
const createSession = async (directory, model, effort) => String((await ask('POST', '/api/session', { location: { directory }, model: modelRef(model, effort) })).data.id)

module.exports = { listModels, switchModel, createSession }
