'use strict'

const { MODEL_TYPES } = require('../shared/cloud-model-types.mjs')
const KEY = 'cloudProviders'
const AGY_ID = 'builtin_antigravity'
const AGY_NAME = '反向代理'
/** 型錄還沒查到前的起始清單；查到後整份換成反代當下可用的模型（`agy/index.js` 的 `syncCloudProvider`） */
const AGY_MODELS = Object.freeze([{ id: 'gemini-4-hydrogen-medium', type: 'chat' }, { id: 'gemini-3.1-flash-image', type: 'image' }])
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(id) && id !== '__local'

function sanitize(raw) {
  if (!Array.isArray(raw) || raw.length > 30) throw new Error('供應商清單不正確或超過 30 組')
  const ids = new Set(), chatIds = new Set(), asrIds = new Set()
  return raw.map((p) => {
    if (!p || !validId(p.id) || ids.has(p.id)) throw new Error('供應商 ID 不正確或重複')
    ids.add(p.id)
    const chatId = validId(p.chatId) ? p.chatId : p.id
    const asrId = validId(p.asrId) ? p.asrId : p.id
    if (chatIds.has(chatId) || asrIds.has(asrId)) throw new Error('供應商對應 ID 重複')
    chatIds.add(chatId); asrIds.add(asrId)
    const apiUrl = typeof p.apiUrl === 'string' ? p.apiUrl.trim() : ''
    if (apiUrl) {
      let url
      try { url = new URL(apiUrl) } catch { throw new Error('API URL 格式不正確') }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || apiUrl.length > 500) throw new Error('API URL 格式不正確')
    }
    if (!Array.isArray(p.models) || p.models.length > 120) throw new Error('每組最多 120 個模型')
    const seen = new Set()
    const models = p.models.map((m) => {
      if (!m || typeof m.id !== 'string' || !m.id.trim() || m.id.length > 200 || /[\u0000-\u001f]/.test(m.id)) throw new Error('模型 ID 不正確')
      const id = m.id.trim()
      if (seen.has(id)) throw new Error('模型 ID 重複')
      seen.add(id)
      return { id, type: Object.hasOwn(MODEL_TYPES, m.type) ? m.type : 'unknown' }
    })
    const name = typeof p.name === 'string' ? p.name.trim().slice(0, 40) || '未命名供應商' : '未命名供應商'
    // 內建反代供應商舊版叫 Antigravity；反代不必啟動就改成新名字（使用者自己取的名字不動）
    return { id: p.id, chatId, asrId, name: p.id === AGY_ID && name === 'Antigravity' ? AGY_NAME : name,
      apiUrl, apiKey: typeof p.apiKey === 'string' ? p.apiKey.trim() : '', models }
  })
}

function read(store) {
  const saved = store.get(KEY)
  if (Array.isArray(saved)) return sanitize(saved)
  const chat = require('./chat').sanitizeProviders(store.get('chatProviders', []))
  const asr = require('./cloud-asr').sanitizeAsrClouds(store.get('asrClouds', []))
  const freeId = (base, used) => {
    let id = base, n = 0
    while (used(id)) id = `m${++n}_${base.slice(0, 32)}`
    return id
  }
  const list = chat.map((p) => ({ ...p, chatId: p.id, asrId: p.id,
    models: p.models.map((id) => ({ id, type: p.imageModels.includes(id) ? 'image' : 'chat' })) }))
  for (const p of asr) {
    const match = list.find((c) => c.apiUrl && c.apiUrl.replace(/\/+$/, '') === p.apiUrl.replace(/\/+$/, '')
      && c.apiKey === p.apiKey && !c.asrMerged && !c.models.some((m) => p.models.includes(m.id)))
    if (match) {
      match.asrId = p.id
      match.asrMerged = true
      match.models.push(...p.models.map((id) => ({ id, type: 'asr' })))
    } else {
      const id = freeId(p.id, (value) => list.some((c) => c.id === value || c.chatId === value))
      list.push({ ...p, id, chatId: id, asrId: p.id, asrMerged: true, models: p.models.map((id) => ({ id, type: 'asr' })) })
    }
  }
  // 各舊清單的 ID 可能撞名；未使用的對應 ID 另取一個，已選模型的 ID 保留。
  for (const p of list.filter((c) => !c.asrMerged)) {
    p.asrId = freeId(p.asrId, (value) => list.some((c) => c !== p && c.asrId === value))
  }
  if (!list.length && saved === undefined && !store.has('chatProviders') && !store.has('asrClouds')) list.push({ id: 'openrouter', name: 'OpenRouter', apiUrl: 'https://openrouter.ai/api/v1', apiKey: '', models: [] })
  return sanitize(list)
}

function write(store, raw) {
  const list = sanitize(raw)
  const project = (p, types, id) => ({ id, name: p.name, apiUrl: p.apiUrl, apiKey: p.apiKey,
    models: p.models.filter((m) => types.includes(m.type)).map((m) => m.id),
    imageModels: p.models.filter((m) => m.type === 'image').map((m) => m.id) })
  const chatProviders = list.map((p) => project(p, ['chat', 'image'], p.chatId)).filter((p) => p.models.length)
  const asrClouds = list.map((p) => project(p, ['asr'], p.asrId)).filter((p) => p.models.length)
  // 一次寫入，避免新用途已儲存、功能頁仍讀到舊清單。
  store.set({ [KEY]: list, chatProviders, asrClouds })
  return { list, chatProviders, asrClouds }
}

/**
 * 內建的「反向代理」供應商（id 沿用舊名）跟著本機反代走：名稱、網址、金鑰，以及（有給 models 時）模型清單。
 * @param {object} store
 * @param {{ running: boolean, baseUrl: string, apiKey: string }} endpoint
 * @param {Array<{ id: string, type: string }> | null} [models] 反代當下可用的模型；null＝不動模型
 * @param {(list: Array<object>) => unknown} [save] 寫回整份清單（main 給的會順便收斂各頁選用的模型）
 */
function syncAntigravity(store, endpoint, models = null, save = (list) => write(store, list)) {
  if (!store || !endpoint?.running) return
  const list = read(store)
  const old = list.find((p) => p.id === AGY_ID)
  const entry = { ...(old || { id: AGY_ID, models: AGY_MODELS.map((m) => ({ ...m })) }),
    name: AGY_NAME, apiUrl: `${endpoint.baseUrl.replace(/\/+$/, '')}/v1`, apiKey: endpoint.apiKey }
  if (Array.isArray(models) && models.length) entry.models = models.slice(0, 120)
  if (old && old.name === entry.name && old.apiUrl === entry.apiUrl && old.apiKey === entry.apiKey
    && JSON.stringify(old.models) === JSON.stringify(entry.models)) return
  save(old ? list.map((p) => p.id === AGY_ID ? entry : p) : [...list, entry])
}

module.exports = { AGY_ID, KEY, read, write, sanitize, syncAntigravity }
