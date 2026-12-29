'use strict'

const { fail } = require('../user-error')

/** 模型、擴充工具與 Skills：都沿用 App 裡已經設好的，Axon 只記「用哪顆、關掉哪些」。 */

const hostOf = (url) => { try { return new URL(url).hostname } catch { return '' } }
const isOpenRouter = (provider) => hostOf(provider.apiUrl) === 'openrouter.ai'
const usable = (provider) => Boolean(provider.apiUrl && provider.apiKey)

/** 可以選的模型：完全對齊設定「模型設定」裡已填好網址與金鑰的同用途模型 */
function listModels(providers, type = 'chat') {
  return providers.filter(usable).flatMap((provider) =>
    provider.models
      .filter((model) => model.type === type)
      .map((model) => ({ value: `${provider.id}:${model.id}`, id: model.id, group: provider.name }))
  )
}

/** 選到的那顆；沒選過、或選的被刪了就用第一顆，一顆都沒有回 null */
function pick(providers, chosen, type) {
  const models = listModels(providers, type)
  const hit = models.find((row) => row.value === chosen) || models[0]
  if (!hit) return null
  const provider = providers.find((row) => hit.value.startsWith(`${row.id}:`) && row.models && hit.group === row.name)
  return { value: hit.value, providerId: provider.id, id: hit.id, baseUrl: provider.apiUrl.replace(/\/+$/, ''), key: provider.apiKey, openRouter: isOpenRouter(provider) }
}

function pickModel(providers, chosen) {
  const model = pick(providers, chosen, 'chat')
  if (!model) throw fail('NO_MODEL', '還沒有可以用的模型，先到設定 → 模型設定新增供應商與模型')
  return model
}

const pickImageModel = (providers, chosen) => pick(providers, chosen, 'image')
const pickVoiceModel = (providers, chosen) => pick(providers, chosen, 'realtime')

/** 從模型設定的供應商網址推導 Realtime WebSocket 端點（OpenRouter 走 alpha realtime，其餘走標準 /realtime） */
function realtimeUrlOf({ baseUrl, id, openRouter }) {
  const query = `model=${encodeURIComponent(id)}`
  if (openRouter) return `wss://openrouter.ai/api/alpha/realtime?${query}`
  const wsBase = String(baseUrl || '').replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/+$/, '')
  return /\/realtime$/i.test(wsBase) ? `${wsBase}?${query}` : `${wsBase}/realtime?${query}`
}

/** 五家 AI CLI 設好的 MCP 合成一份（同名只留第一個）；sse 是舊連線方式，Pi 不支援 */
async function listMcp({ homes, list }) {
  const rows = new Map()
  for (const { id: home } of homes()) {
    const { servers } = await Promise.resolve().then(() => list(home)).catch(() => ({ servers: [] }))
    for (const { id, enabled, spec } of servers) {
      if (!enabled || !spec || spec.type === 'sse' || rows.has(id)) continue
      rows.set(id, spec.url ? { url: spec.url, headers: spec.headers || {} } : { command: spec.command, args: spec.args || [], env: spec.env || {} })
    }
  }
  return [...rows].map(([name, config]) => ({ name, config }))
}

module.exports = { isOpenRouter, listModels, pickModel, pickImageModel, pickVoiceModel, realtimeUrlOf, listMcp }
