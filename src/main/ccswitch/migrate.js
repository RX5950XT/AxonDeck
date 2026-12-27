'use strict'

/**
 * 一次性搬移：預設供應商補進「模型設定」，舊版「Claude Code 供應商」各自填的金鑰與模型一起搬過去，
 * 原本選用的那一家換成三格的選擇。舊資料留在 `cc-providers.json` 不刪。
 */

const cloud = require('../cloud-providers')
const claudeSettings = require('./claude-settings')
const providers = require('./providers')

const DONE_KEY = 'cloudDefaultsAdded'
/** 舊版留空的格子等於這家的預設模型 */
const GLM = 'glm-5.3-flash'
const OLD_DEFAULTS = Object.freeze({
  openrouter: { opus: 'anthropic/claude-opus-5', sonnet: 'anthropic/claude-sonnet-5', haiku: 'anthropic/claude-haiku-4.5' },
  'ollama-cloud': { opus: GLM, sonnet: GLM, haiku: GLM },
  'opencode-go': { opus: GLM, sonnet: GLM, haiku: GLM },
  commandcode: { opus: `z-ai/${GLM}`, sonnet: `z-ai/${GLM}`, haiku: `z-ai/${GLM}` }
})
/** 舊版自訂供應商選的格式 → 閘道講的協議；沒存過就是當時的預設 Anthropic */
const WIRES = Object.freeze({ openai_chat: 'chat', openai_responses: 'responses' })
const ONE_M = /\[1m\]$/i
const text = (value) => (typeof value === 'string' ? value.trim() : '')

/** 舊清單的一筆 → `withDefaults` 要的形狀，加上三格各選了什麼 @param {any} item */
function legacyOf(item) {
  const preset = text(item?.presetId)
  const custom = preset === 'custom'
  const apiKey = text(item?.apiKey)
  const named = providers.SLOT_KEYS.map((key) => [key, text(item?.[`${key}Model`]) || text(item?.model) || (apiKey && OLD_DEFAULTS[preset]?.[key]) || ''])
  // 有人自己在名字後面打 `[1m]`：那是給 Claude Code 看的記號，不是模型名
  const slots = Object.fromEntries(named.map(([key, model]) => [key, model.replace(ONE_M, '')]))
  const base = text(item?.baseUrl).replace(/\/+$/, '')
  return { rowId: text(item?.id), preset, id: custom ? text(item.id) : preset, name: text(item?.name),
    apiUrl: custom ? base : '', wire: WIRES[item?.apiFormat] || 'anthropic', xApiKey: item?.authField === 'ANTHROPIC_API_KEY', apiKey, slots, context1m: item?.context1m === true || named.some(([, model]) => ONE_M.test(model)),
    models: [...new Set(Object.values(slots).filter(Boolean))] }
}

/** @param {unknown} raw @param {string} currentId 選用中的排最前面：同一家有兩把金鑰時以它為準 */
function legacyList(raw, currentId) {
  const rows = (Array.isArray(raw) ? raw : []).map(legacyOf).filter((row) => row.id && (row.preset !== 'custom' || /^https?:\/\//i.test(row.apiUrl)))
  return [...rows.filter((row) => row.rowId === currentId), ...rows.filter((row) => row.rowId !== currentId)]
}

/** 舊的那一家在模型設定裡是哪一筆 @param {ReturnType<typeof legacyOf>} row @param {Array<object>} list */
function findCloud(row, list) {
  if (row.preset === 'agy') return list.find((p) => p.id === cloud.AGY_ID)
  if (row.preset === 'custom') return list.find((p) => p.apiUrl === row.apiUrl && p.apiKey === row.apiKey)
  return list.find((p) => cloud.builtinOf(p.apiUrl)?.id === row.preset && p.apiKey === row.apiKey)
}

/** @param {ReturnType<typeof legacyOf>} row @param {Array<object>} list */
function selectionFrom(row, list) {
  const target = findCloud(row, list)
  if (!target) return null
  const chat = target.models.filter((m) => m.type === 'chat').map((m) => m.id)
  // 反向代理那筆留空＝由反代挑最新的 Claude；現在三格都要指名，照等級名字找一顆
  const pick = (key) => row.slots[key] || chat.find((id) => id.includes(key)) || chat[0]
  const raw = Object.fromEntries(providers.SLOT_KEYS.map((key) => [key, { providerId: target.id, model: pick(key) }]))
  const selection = providers.sanitizeSelection({ ...raw, context1m: row.context1m }, providers.toSources(list))
  return selection.lost ? null : selection
}

/** settings.json 現在用的是不是這幾把金鑰之一 @param {string[]} keys */
function isLive(keys) {
  const { baseUrl, env } = claudeSettings.readManagedEnv()
  return Boolean(baseUrl) && keys.some((key) => key && [env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY].includes(key))
}

/** 舊的那一家換成三格的選擇 @param {object} store @param {object} cc @param {ReturnType<typeof legacyOf>} row @param {boolean} current @param {Array<object>} list */
function moveSelection(store, cc, row, current, list) {
  const gatewayKey = cc.get('gatewayKey', '')
  const selection = selectionFrom(row, list)
  if (selection) {
    cc.set('claudeModels', selection)
    // 正在用舊供應商的話，閘道起來後要把 settings.json 換成新的寫法
    if (current && isLive([row.apiKey, gatewayKey, store.get('agyApiKey', '')])) cc.set('claudePending', true)
  } else if (current && isLive([gatewayKey])) {
    // 對不到模型（舊的那家沒填）又原本走閘道：記成「選過但不在了」，等使用者重選。直連的不動，照原本的設定繼續用
    cc.set('claudeModels', { opus: { providerId: row.id, model: row.slots.opus } })
  }
}

/**
 * @param {object} store 主設定檔
 * @param {(list: Array<object>) => void} save 寫回模型設定（main 給的會順便收斂各頁的選擇）
 */
async function run(store, save) {
  if (store.get(DONE_KEY) === true) return
  const cc = await providers.getStore()
  const currentId = text(cc.get('currentId', ''))
  const legacy = legacyList(cc.get('providers', []), currentId)
  const list = cloud.withDefaults(cloud.read(store), legacy.filter((row) => row.preset === 'custom' || cloud.BUILTIN_IDS.includes(row.preset)))
  save(list)
  const usable = legacy.filter((row) => row.preset !== 'official')
  const row = usable.find((item) => item.rowId === currentId) || usable.find((item) => item.apiKey)
  if (row && !cc.has('claudeModels')) moveSelection(store, cc, row, row.rowId === currentId, list)
  // 舊版 App 內登入留下的權杖，已經沒有功能會用
  cc.delete('oauthAccounts')
  store.set(DONE_KEY, true)
}

module.exports = { run }
