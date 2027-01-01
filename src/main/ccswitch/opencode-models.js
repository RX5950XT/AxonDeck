'use strict'

/**
 * OpenCode 的模型設定（Main Process）：讀寫全域 `opencode.json` 裡的供應商、模型開關與預設模型。
 *
 * - 供應商條目有兩種寫法：舊的在 `provider`（隱藏＝`status: "deprecated"`、`options.baseURL`），
 *   新的在 `providers`（隱藏＝`disabled: true`、`settings.baseURL`）。同一條不能混用欄位，
 *   所以原本是哪種就照哪種寫，我們不認得的欄位全部留著；新加的一律用新寫法。
 * - 內建型錄的供應商（不寫在設定檔裡的）要問 CLI 才知道有哪些模型。
 * - 金鑰不出 main，畫面只拿得到有沒有與末四碼；寫入前備份、原子替換。
 */

const claudeSettings = require('./claude-settings')
const plugins = require('./plugins')
const cliVersion = require('./cli-version')
const { mcpFile } = require('./mcp-homes')
const { fail } = require('../user-error')

const CLI_MS = 20_000
const MAX_MODELS = 1000
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SCHEMA_URL = 'https://opencode.ai/config.json'
/** 自己填網址的供應商要寫明用哪個套件連線；沒寫的話模型看得到，一用就是 `Unsupported package` */
const CUSTOM_PACKAGE = '@opencode/ai/providers/openai-compatible'
/** 設定檔沒寫名稱時顯示的名字 */
const NAMES = Object.freeze({
  opencode: 'OpenCode Zen', xai: 'xAI', openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google',
  'github-copilot': 'GitHub Copilot', huggingface: 'Hugging Face'
})
/** 兩種寫法各自的欄位名 */
const SHAPES = Object.freeze({
  provider: {
    options: 'options',
    hidden: (model) => model?.status === 'deprecated',
    show: ({ status, ...rest }) => (status === 'deprecated' ? rest : { status, ...rest }),
    hide: (model) => ({ ...model, status: 'deprecated' })
  },
  providers: {
    options: 'settings',
    hidden: (model) => model?.disabled === true,
    show: ({ disabled: _disabled, ...rest }) => rest,
    hide: (model) => ({ ...model, disabled: true })
  }
})

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key))

// ===== 檔案 =====

const configFile = () => mcpFile('opencode')

function readRoot() {
  const root = claudeSettings.readJsonFile(configFile())
  for (const key of Object.keys(SHAPES)) {
    if (root[key] !== undefined && !isObject(root[key])) throw fail('OPENCODE_SHAPE', `opencode.json 的 ${key} 不是物件，請先修好再操作`)
  }
  return root
}

/** 上次問到的型錄（null＝還沒問過）；寫檔後先用它回畫面，不讓人等 CLI @type {Array<{ provider: string, id: string, name: string }> | null} */
let lastLive = null
/** 背景服務正在重讀設定；問型錄前要等它，不然問到舊的 */
let reloading = Promise.resolve()

/** 寫回，再於背景請開著的服務重讀 @param {(root: Record<string, any>) => Record<string, any>} edit */
async function change(edit) {
  const file = configFile()
  const next = edit(readRoot())
  claudeSettings.backupFile(file, 'opencode-models')
  claudeSettings.writeJsonFile(file, { $schema: SCHEMA_URL, ...next })
  reloading = reloading.then(reloadService)
  return read()
}

async function reloadService() {
  if (!await serviceRunning()) return
  await plugins.cli('opencode', ['reload'], CLI_MS)
    .catch((error) => console.warn('[opencode] 重新載入設定失敗：', error?.code || 'unknown'))
}

// ===== 型錄 =====

async function serviceRunning() {
  try {
    return /^https?:\/\//m.test(await plugins.cli('opencode', ['service', 'status'], CLI_MS))
  } catch {
    return false
  }
}

/**
 * OpenCode 現在選得到的模型。背景服務沒開就用一次性的，不替使用者留一個在背景跑。
 * @returns {Promise<Array<{ provider: string, id: string, name: string }>>}
 */
async function liveModels() {
  await reloading
  if (await serviceRunning()) {
    return (await require('../remote/opencode-api').listModels())
      .filter((row) => typeof row?.id === 'string' && typeof row?.providerID === 'string')
      .map((row) => ({ provider: row.providerID, id: row.id, name: text(row.name, 200) || row.id }))
  }
  const output = await plugins.cli('opencode', ['models', '--standalone'], CLI_MS)
  return [...output.matchAll(/^([A-Za-z0-9][\w.-]*)\/(\S+)\s*$/gm)].map(([, provider, id]) => ({ provider, id, name: id }))
}

// ===== 讀 =====

/** 設定檔裡的供應商條目；兩種寫法都寫了同一家時以新的為準 @param {Record<string, any>} root */
function entriesOf(root) {
  const found = new Map()
  for (const shape of Object.keys(SHAPES)) {
    for (const [id, entry] of Object.entries(root[shape] || {})) if (isObject(entry)) found.set(id, { shape, entry })
  }
  return found
}

const listOf = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : null)

/** @param {Record<string, any>} root @param {string} id */
function isEnabled(root, id) {
  const allowed = listOf(root.enabled_providers)
  return (!allowed || allowed.includes(id)) && !(listOf(root.disabled_providers) || []).includes(id)
}

/** 設定檔寫的與型錄有的合成一份 @param {{ shape: string, entry: any } | undefined} found @param {Array<object>} live */
function modelsOf(found, live) {
  const models = new Map(live.map(({ id, name }) => [id, { id, name, visible: true }]))
  for (const [id, model] of Object.entries(isObject(found?.entry.models) ? found.entry.models : {})) {
    models.set(id, { id, name: text(model?.name, 200) || models.get(id)?.name || id, visible: !SHAPES[found.shape].hidden(model) })
  }
  return [...models.values()]
}

/** @param {any} root @param {string} id @param {any} found @param {Array<object>} live */
function describe(root, id, found, live) {
  const options = found?.entry[SHAPES[found.shape].options] || {}
  const key = text(options.apiKey, 600)
  return {
    id,
    name: text(found?.entry.name, 80) || NAMES[id] || id,
    baseUrl: text(options.baseURL, 500),
    keyTail: /^\{(env|file):/.test(key) ? '外部' : key.length > 12 ? key.slice(-4) : '',
    hasKey: Boolean(key),
    inConfig: Boolean(found),
    enabled: isEnabled(root, id),
    models: modelsOf(found, live)
  }
}

/** @param {boolean} [withCatalog] false＝讀設定檔配上次的型錄（馬上回）；true＝重問 CLI 內建型錄有哪些 */
async function read(withCatalog = false) {
  let catalogError = ''
  if (withCatalog) {
    try {
      lastLive = await liveModels()
    } catch (error) {
      catalogError = error?.code === 'PLUGIN_NO_CLI' ? '這台電腦還沒安裝 OpenCode' : '問不到 OpenCode 內建的模型，先只列設定檔裡的'
    }
  }
  // 問完型錄才讀檔：問的那幾秒裡設定可能又被改過
  const root = readRoot()
  const live = lastLive || []
  const found = entriesOf(root)
  const ids = new Set([...found.keys(), ...(listOf(root.enabled_providers) || []), ...live.map((row) => row.provider)])
  return {
    path: configFile(),
    model: text(root.model, 300),
    catalog: withCatalog || lastLive !== null,
    catalogError,
    providers: [...ids].map((id) => describe(root, id, found.get(id), live.filter((row) => row.provider === id)))
  }
}

// ===== 寫 =====

/** @param {unknown} id */
function assertId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw fail('OPENCODE_BAD_ID', '供應商代號不正確')
  return id
}

/** @param {unknown} raw @returns {Array<{ id: string, visible: boolean }>} */
function assertModels(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_MODELS) throw fail('OPENCODE_BAD_MODELS', `模型清單不正確或超過 ${MAX_MODELS} 個`)
  return raw.map((item) => {
    const id = text(item?.id, 200)
    if (!id || /[\s\u0000-\u001f]/.test(id)) throw fail('OPENCODE_BAD_MODELS', '模型 ID 不能空白，也不能有空格')
    // added＝使用者自己打的 ID，型錄沒有，要寫進設定檔才會出現
    return { id, visible: item.visible !== false, keep: item.added === true }
  })
}

/** @param {unknown} raw */
function assertUrl(raw) {
  const value = text(raw, 500).replace(/\/+$/, '')
  if (!value) return ''
  let url = null
  try { url = new URL(value) } catch { /* 下面一起報錯 */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail('OPENCODE_BAD_URL', 'API URL 要以 http:// 或 https:// 開頭')
  return value
}

/** 只動有變的模型：本來就看得到又沒寫在設定檔的，不必為它多寫一條 */
function mergeModels(shape, current, models) {
  const next = { ...(isObject(current) ? current : {}) }
  for (const { id, visible, keep } of models) {
    const old = Object.hasOwn(next, id) ? next[id] : null
    if (!visible) next[id] = shape.hide(isObject(old) ? old : {})
    else if (old) next[id] = shape.show(old)
    else if (keep) next[id] = {}
  }
  return next
}

/**
 * 舊版 AxonDeck 新增的漏寫了 `package`。內建型錄的供應商自己帶套件，不可以補：
 * 型錄裡有設定檔沒寫的模型就是內建的；還沒問到型錄就先不動。
 * @param {string} id @param {any} entry
 */
function lacksPackage(id, entry) {
  const live = (lastLive || []).filter((row) => row.provider === id)
  return !entry.package && Boolean(entry.settings?.baseURL) && live.length > 0
    && live.every((row) => Object.hasOwn(entry.models || {}, row.id) && !entry.models[row.id]?.package)
}

/** @param {Record<string, any>} root @param {string} id @param {string} shapeKey @param {{ name: string, baseUrl: string | null, apiKey: string, package?: string, models: Array<object> }} patch */
function putEntry(root, id, shapeKey, patch) {
  const shape = SHAPES[shapeKey]
  const old = root[shapeKey]?.[id] || {}
  const options = { ...(isObject(old[shape.options]) ? old[shape.options] : {}) }
  if (patch.baseUrl) options.baseURL = patch.baseUrl
  if (patch.apiKey) options.apiKey = patch.apiKey
  const entry = {
    ...old,
    ...(patch.name ? { name: patch.name } : {}),
    ...(patch.package ? { package: patch.package } : {}),
    ...(Object.keys(options).length ? { [shape.options]: options } : {}),
    models: mergeModels(shape, old.models, patch.models)
  }
  return allow({ ...root, [shapeKey]: { ...root[shapeKey], [id]: entry } }, id)
}

/** 有白名單時，新供應商不加進去就不會出現 */
function allow(root, id) {
  const allowed = listOf(root.enabled_providers)
  const blocked = listOf(root.disabled_providers)
  return {
    ...root,
    ...(allowed && !allowed.includes(id) ? { enabled_providers: [...allowed, id] } : {}),
    ...(blocked?.includes(id) ? { disabled_providers: blocked.filter((item) => item !== id) } : {})
  }
}

/** 新加的用新寫法，舊版 OpenCode 看不懂整份設定檔會壞掉 */
async function assertV2() {
  const version = await cliVersion.runVersion('opencode')
  const major = Number(/(\d+)\.\d+/.exec(version || '')?.[1])
  if (major && major < 2) throw fail('OPENCODE_OUTDATED', 'OpenCode 版本太舊，請先到設定頁「CLI 版本」更新再新增')
}

/** 改一家現有的 @param {any} req */
function updateProvider(req) {
  const id = assertId(req.id)
  const models = assertModels(req.models)
  const patch = { name: text(req.name, 80), baseUrl: assertUrl(req.baseUrl), apiKey: text(req.apiKey, 600), models }
  return change((root) => {
    const found = entriesOf(root).get(id)
    const wasEnabled = isEnabled(root, id)
    const shapeKey = found?.shape || (isObject(root.provider) && !isObject(root.providers) ? 'provider' : 'providers')
    const repair = found?.shape === 'providers' && lacksPackage(id, found.entry) ? { package: CUSTOM_PACKAGE } : {}
    const next = putEntry(root, id, shapeKey, { ...patch, ...repair })
    // 編輯關著的那家不該順便把它打開
    return wasEnabled ? next : { ...next, enabled_providers: root.enabled_providers, disabled_providers: root.disabled_providers }
  })
}

/** @param {Record<string, any>} root @param {string} base */
function freeId(root, base) {
  const used = entriesOf(root)
  let id = base
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`
  return id
}

/** 自己填網址新增一家 @param {any} req */
async function createProvider(req) {
  const name = text(req.name, 80)
  const baseUrl = assertUrl(req.baseUrl)
  if (!name) throw fail('OPENCODE_NO_NAME', '請填名稱')
  if (!baseUrl) throw fail('OPENCODE_BAD_URL', '請填 API URL')
  const models = assertModels(req.models).map((model) => ({ ...model, keep: true }))
  if (!models.length) throw fail('OPENCODE_BAD_MODELS', '至少加一個模型')
  await assertV2()
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'custom'
  return change((root) => putEntry(root, freeId(root, slug), 'providers',
    { name, baseUrl, apiKey: text(req.apiKey, 600), package: CUSTOM_PACKAGE, models }))
}

/** @param {any} req `{ id, … }` 修改、其他＝新增 */
function saveProvider(req) {
  return req?.id ? updateProvider(req) : createProvider(req || {})
}

/** 從設定檔拿掉；預設模型是它的就一起清掉 @param {string} rawId */
function removeProvider(rawId) {
  const id = assertId(rawId)
  lastLive = lastLive && lastLive.filter((row) => row.provider !== id)
  return change((root) => {
    const next = { ...root }
    for (const shape of Object.keys(SHAPES)) if (isObject(root[shape])) next[shape] = without(root[shape], id)
    for (const key of ['enabled_providers', 'disabled_providers']) {
      if (listOf(root[key])) next[key] = listOf(root[key]).filter((item) => item !== id)
    }
    return text(root.model, 300).startsWith(`${id}/`) ? without(next, 'model') : next
  })
}

/** @param {string} rawId @param {boolean} enabled */
function setProviderEnabled(rawId, enabled) {
  const id = assertId(rawId)
  return change((root) => {
    if (enabled) return allow(root, id)
    const allowed = listOf(root.enabled_providers)
    if (allowed) return { ...root, enabled_providers: allowed.filter((item) => item !== id) }
    return { ...root, disabled_providers: [...new Set([...(listOf(root.disabled_providers) || []), id])] }
  })
}

/** @param {unknown} raw `供應商/模型`；空字串＝交給 OpenCode 自己決定 */
function setDefaultModel(raw) {
  const model = text(raw, 300)
  if (model && !/^[^/\s]+\/\S+$/.test(model)) throw fail('OPENCODE_BAD_MODELS', '模型不正確')
  return change((root) => (model ? { ...root, model } : without(root, 'model')))
}

module.exports = { read, saveProvider, removeProvider, setProviderEnabled, setDefaultModel }
