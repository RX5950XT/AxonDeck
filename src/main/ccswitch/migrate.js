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
const text = (value) => (typeof value === 'string' ? value.trim() : '')

/** 舊清單的一筆 → `withDefaults` 要的形狀，加上三格各選了什麼 @param {any} item */
function legacyOf(item) {
  const preset = text(item?.presetId)
  const custom = preset === 'custom'
  const apiKey = text(item?.apiKey)
  const slots = Object.fromEntries(providers.SLOT_KEYS.map((key) => [key,
    text(item?.[`${key}Model`]) || text(item?.model) || (apiKey && OLD_DEFAULTS[preset]?.[key]) || '']))
  const base = text(item?.baseUrl).replace(/\/+$/, '')
  return { rowId: text(item?.id), preset, id: custom ? text(item.id) : preset, name: text(item?.name),
    apiUrl: custom ? base : '', wire: WIRES[item?.apiFormat] || 'anthropic', xApiKey: item?.authField === 'ANTHROPIC_API_KEY', apiKey, slots, context1m: item?.context1m === true,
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
  return list.find((p) => cloud.builtinOf(p.apiUrl)?.id === row.preset)
}

/** @param {ReturnType<typeof legacyOf>} row @param {Array<object>} list */
function selectionFrom(row, list) {
  const target = findCloud(row, list)
  if (!target) return null
  const chat = target.models.filter((m) => m.type === 'chat').map((m) => m.id)
  // 反向代理那筆留空＝由反代挑最新的 Claude；現在三格都要指名，照等級名字找一顆
  const pick = (key) => row.slots[key] || chat.find((id) => id.includes(key)) || chat[0]
  const raw = Object.fromEntries(providers.SLOT_KEYS.map((key) => [key, { providerId: target.id, model: pick(key) }]))
  return providers.sanitizeSelection({ ...raw, context1m: row.context1m }, providers.toSources(list))
}

/** settings.json 現在是不是真的指著舊的那一家 @param {ReturnType<typeof legacyOf>} row @param {string[]} localKeys 閘道與反代的金鑰 */
function wasActive(row, localKeys) {
  const { baseUrl, env } = claudeSettings.readManagedEnv()
  if (!baseUrl) return false
  const live = [env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY].filter(Boolean)
  return [row.apiKey, ...localKeys].some((key) => key && live.includes(key))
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
  const selection = row && selectionFrom(row, list)
  if (selection && !cc.has('claudeModels')) {
    cc.set('claudeModels', selection)
    // 正在用舊供應商的話，閘道起來後要把 settings.json 換成新的寫法
    if (row.rowId === currentId && wasActive(row, [cc.get('gatewayKey', ''), store.get('agyApiKey', '')])) cc.set('claudePending', true)
  }
  store.set(DONE_KEY, true)
}

module.exports = { run }
