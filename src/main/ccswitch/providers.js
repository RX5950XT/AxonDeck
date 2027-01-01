'use strict'

/**
 * Claude Code 要用哪些模型（Main Process）。
 *
 * 來源只有兩種：Claude 官方訂閱（把我們寫的 env 清掉），或設定頁「模型設定」裡的模型——
 * 整份對話模型都給 Claude Code（它開機時向閘道的 `/v1/models` 要，列在 `/model`），一律經本機閘道送出去。
 * 供應商的網址、金鑰、模型清單只有「模型設定」那一份，這裡只記 Opus／Sonnet／Haiku 三個名字各代表誰。
 *
 * 選擇存在 `<userData>/cc-providers.json`（MCP 停用清單與閘道金鑰也在這份），不進 `STORE_ALLOWLIST`。
 * 檔案裡舊版的 `providers`／`currentId` 只有 `migrate.js` 會讀。
 */

const { AGY_ID, builtinOf } = require('../cloud-providers')
const { createSerialStore } = require('../serial-store')
const { fail } = require('../user-error')

/** 三格各自對應的 env 鍵，以及自己沒選時依序借誰的 */
const SLOTS = Object.freeze({
  opus: { env: 'ANTHROPIC_DEFAULT_OPUS_MODEL', borrow: ['sonnet', 'haiku'] },
  sonnet: { env: 'ANTHROPIC_DEFAULT_SONNET_MODEL', borrow: ['opus', 'haiku'] },
  haiku: { env: 'ANTHROPIC_DEFAULT_HAIKU_MODEL', borrow: ['sonnet', 'opus'] }
})
const SLOT_KEYS = Object.freeze(Object.keys(SLOTS))
/** Claude Code 只收名字裡有 claude 的模型，給它的清單一律加這段；送來時再拿掉 */
const LIST_PREFIX = 'claude/'

/**
 * 「宣告 1M 上下文」：模型名尾巴補 `[1m]`，Claude Code 就把視窗當成 1M；
 * 兩個窗口鍵一起寫是為了自動壓縮的門檻。閘道送出前會把後綴剝掉。
 */
const ONE_M_TOKENS = '1000000'

const { getStore, withStore } = createSerialStore('cc-providers')

/** @type {{ getCloudProviders: () => Promise<Array<object>>, getAgy: () => Promise<{ running: boolean, baseUrl: string, apiKey: string } | null> }} */
const deps = { getCloudProviders: async () => [], getAgy: async () => null }

/** @param {Partial<typeof deps>} options */
function configure(options) {
  Object.assign(deps, options)
}

// ===== 來源 =====

/**
 * 模型設定裡有對話模型、也填好金鑰的供應商（自己架的可以沒有金鑰）。`slug` 是模型名的前綴（`openrouter/moonshotai/kimi-k3`），
 * Claude Code 畫面與用量統計看到的就是它；由名稱產生，撞名加編號。
 * @param {Array<object>} list
 * @returns {Array<{ id: string, name: string, slug: string, apiUrl: string, apiKey: string, wire?: string, xApiKey?: boolean, models: string[] }>}
 */
function toSources(list) {
  const used = new Set()
  return list.map((p) => {
    const base = p.id === AGY_ID ? 'proxy'
      : p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || p.id.toLowerCase()
    let slug = base
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`
    used.add(slug)
    return { id: p.id, name: p.name, slug, apiUrl: p.apiUrl, apiKey: p.apiKey, wire: p.wire, xApiKey: p.xApiKey,
      models: p.models.filter((m) => m.type === 'chat').map((m) => m.id) }
  }).filter((p) => p.models.length && (p.apiKey || !builtinOf(p.apiUrl)))
}

async function sources() {
  return toSources(await deps.getCloudProviders())
}

/**
 * 三格的選擇；指到已經不在模型設定裡的供應商或模型就當成沒選。
 * `lost`＝有選過但一顆都不剩：這時不可自動換成別家（會把內容與費用送到使用者沒選的地方），等他重選。
 * @param {unknown} raw
 * @param {ReturnType<typeof toSources>} list
 */
function sanitizeSelection(raw, list) {
  const slots = Object.fromEntries(SLOT_KEYS.map((key) => {
    const source = list.find((p) => p.id === raw?.[key]?.providerId)
    const model = raw?.[key]?.model
    return [key, source?.models.includes(model) ? { providerId: source.id, model } : null]
  }))
  const lost = SLOT_KEYS.some((key) => raw?.[key]) && !SLOT_KEYS.some((key) => slots[key])
  return { ...slots, context1m: raw?.context1m === true, lost }
}

/** 沒選的格子借別格的，從來沒選過就用清單第一顆 @param {ReturnType<typeof sanitizeSelection>} selection @param {ReturnType<typeof toSources>} list @param {string} key */
function slotOf(selection, list, key) {
  return [key, ...SLOTS[key].borrow].map((name) => selection[name]).find(Boolean)
    || (list.length && !selection.lost ? { providerId: list[0].id, model: list[0].models[0] } : null)
}

/** 閘道 `/v1/models` 的內容 */
async function listModels() {
  const { selection, list } = await readSelection()
  const suffix = selection.context1m ? '[1m]' : ''
  return list.flatMap((p) => p.models.map((model) => ({
    type: 'model', id: `${LIST_PREFIX}${p.slug}/${model}${suffix}`, display_name: `${model} · ${p.name}`, description: 'AxonDeck 模型設定'
  })))
}

async function readSelection() {
  const [store, list] = await Promise.all([getStore(), sources()])
  return { selection: sanitizeSelection(store.get('claudeModels', null), list), list }
}

/** @param {unknown} raw renderer 給的三格 `{ providerId, model }` 與 `context1m` */
function saveSelection(raw) {
  return withStore(async () => {
    const list = await sources()
    const selection = sanitizeSelection(raw, list)
    for (const key of SLOT_KEYS) {
      if (raw?.[key] && !selection[key]) throw fail('MODEL_NOT_FOUND', '這個模型已經不在「模型設定」裡，請重新選')
    }
    const store = await getStore()
    const old = store.get('claudeModels', null)
    // 選過的都不在了、這次也沒重選（只動了 1M）：舊的選擇留著，洗掉就會變成「沒選過」而自動用清單第一家
    const stillLost = sanitizeSelection(old, list).lost && !SLOT_KEYS.some((key) => selection[key])
    const next = stillLost ? { ...old, context1m: selection.context1m } : selection
    store.set('claudeModels', next)
    return sanitizeSelection(next, list)
  })
}

// ===== 寫進 settings.json 的 env =====

/**
 * @param {ReturnType<typeof sanitizeSelection>} selection
 * @param {ReturnType<typeof toSources>} list
 * @param {{ baseUrl: string, apiKey: string }} gateway
 * @returns {Record<string, string>}
 */
function envFor(selection, list, gateway) {
  if (!list.length) throw fail('MISSING_MODEL', '設定頁「模型設定」還沒有可以用的對話模型')
  if (selection.lost) throw fail('MODEL_GONE', '之前選的模型已經不在「模型設定」裡，請到「AI 設定 → 模型管理」重新選')
  const suffix = selection.context1m ? '[1m]' : ''
  const models = Object.fromEntries(SLOT_KEYS.map((key) => {
    const slot = slotOf(selection, list, key)
    return [SLOTS[key].env, `${list.find((p) => p.id === slot.providerId).slug}/${slot.model}${suffix}`]
  }))
  return {
    ANTHROPIC_BASE_URL: gateway.baseUrl,
    ANTHROPIC_AUTH_TOKEN: gateway.apiKey,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    ...models,
    ...(selection.context1m
      ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: ONE_M_TOKENS, CLAUDE_CODE_AUTO_COMPACT_WINDOW: ONE_M_TOKENS } : {})
  }
}

// ===== 閘道：模型名 → 上游 =====

/** 接在 API 根網址後面的路徑 */
const WIRE_PATHS = Object.freeze({ anthropic: '/messages', chat: '/chat/completions', responses: '/responses' })

/**
 * @param {string} name Claude Code 送來的模型名（已剝掉 `[1m]`）
 * @param {ReturnType<typeof sanitizeSelection>} selection
 * @param {ReturnType<typeof toSources>} list
 * @returns {{ source: object, model: string } | null}
 */
function matchModel(name, selection, list) {
  for (const ref of name.startsWith(LIST_PREFIX) ? [name.slice(LIST_PREFIX.length), name] : [name]) {
    const cut = ref.indexOf('/')
    const source = list.find((p) => p.slug === ref.slice(0, cut))
    const model = ref.slice(cut + 1)
    if (source?.models.includes(model)) return { source, model }
  }
  // 供應商改過名，但開著的 Claude Code 還拿著舊前綴；或者直接指名 `claude-…`（子代理、背景小工作）
  const tier = SLOT_KEYS.find((key) => name.includes(key)) || 'opus'
  const slot = SLOT_KEYS.map((key) => selection[key]).find((item) => item && name.endsWith(`/${item.model}`))
    || (/^claude-/.test(name) ? slotOf(selection, list, tier) : null)
  return slot ? { source: list.find((p) => p.id === slot.providerId), model: slot.model } : null
}

/**
 * 閘道每個請求都問一次，所以改金鑰、反代換埠都不必重寫 settings.json。
 * @param {string} name
 * @returns {Promise<{ wire: 'anthropic' | 'chat' | 'responses', url: string, key: string, xApiKey?: boolean, model: string, builtin: string }>}
 */
async function resolveModel(name) {
  const { selection, list } = await readSelection()
  const hit = matchModel(name, selection, list)
  if (!hit) throw fail('MODEL_NOT_FOUND', '模型設定裡沒有這個模型，請用 /model 重新選')
  const { source, model } = hit
  if (source.id === AGY_ID) {
    const agy = await deps.getAgy()
    if (!agy?.running) throw fail('AGY_OFFLINE', '反向代理開不起來，請到 AxonDeck 設定頁「反向代理」查看')
    return { wire: 'anthropic', url: `${agy.baseUrl}/v1/messages`, key: agy.apiKey, model, builtin: '' }
  }
  const builtin = builtinOf(source.apiUrl)
  const base = source.apiUrl.replace(/\/+$/, '')
  // 沒註明協議時看網址：本身就是 Anthropic 端點的（`…/anthropic`、`…/anthropic/v1`）直接轉送
  const wire = builtin?.wire || source.wire || (/\/anthropic(\/v1)?$/i.test(base) ? 'anthropic' : 'chat')
  const version = wire === 'anthropic' && !/\/v1$/i.test(base) ? '/v1' : ''
  return { wire, url: `${base}${version}${WIRE_PATHS[wire]}`, key: source.apiKey, xApiKey: source.xApiKey, model, builtin: builtin?.id || '' }
}

module.exports = {
  SLOT_KEYS,
  configure,
  // MCP 的停用清單借用同一個 electron-store 實例（同一份 cc-providers.json）
  getStore,
  toSources,
  sanitizeSelection,
  slotOf,
  readSelection,
  saveSelection,
  envFor,
  listModels,
  resolveModel
}
