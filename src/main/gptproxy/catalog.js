'use strict'

const upstream = require('./upstream')

/**
 * ChatGPT（Codex 後端）模型型錄：上游 `/models` 的解析與快取，加上「客戶端送來的名字 → 上游模型＋思考強度」。
 * 只列 `visibility: list` 的（跟 Codex CLI 模型選單同一份）；每顆自帶 `supported_reasoning_levels`，
 * 多開一組 `<模型>-<強度>` 別名給只能填模型名的客戶端。
 */

const CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_MODEL = 'gpt-6-luna'
const EFFORTS = Object.freeze(['ultra', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal'])
const EFFORT_SUFFIX = new RegExp(`^(.+)-(${EFFORTS.join('|')})$`)

let cache = { at: 0, models: [], quota: null }

function reset() {
  cache = { at: 0, models: [], quota: null }
}

/** 路由用：哪些模型名歸 ChatGPT（Antigravity 的 gpt-oss 不算） */
function isGptModel(model) {
  const id = typeof model === 'string' ? model.trim() : ''
  return /^(gpt-|codex-)/i.test(id) && !/^gpt-oss/i.test(id)
}

/**
 * @param {object} payload 上游 `/models`
 * @returns {Array<{ id: string, name: string, description: string, contextWindow: number, efforts: string[], defaultEffort: string }>}
 */
function parseModels(payload) {
  const rows = Array.isArray(payload?.models) ? payload.models : []
  return rows
    .filter((row) => typeof row?.slug === 'string' && row.slug && row.visibility === 'list' && row.supported_in_api !== false)
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0))
    .map((row) => ({
      id: row.slug,
      name: typeof row.display_name === 'string' ? row.display_name.slice(0, 80) : row.slug,
      description: typeof row.description === 'string' ? row.description.slice(0, 200) : '',
      contextWindow: Number(row.context_window) > 0 ? Number(row.context_window) : 0,
      efforts: (Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels : [])
        .map((item) => String(item?.effort || ''))
        .filter((id) => EFFORTS.includes(id)),
      defaultEffort: typeof row.default_reasoning_level === 'string' ? row.default_reasoning_level : ''
    }))
}

/**
 * 額度：`/wham/usage` 的兩道窗口取用得比較兇的那道。
 * @returns {{ usedPercent: number, resetAt: string } | null}
 */
function parseQuota(payload) {
  const windows = [payload?.rate_limit?.primary_window, payload?.rate_limit?.secondary_window]
    .filter((item) => item && Number.isFinite(Number(item.used_percent)))
  if (!windows.length) return null
  const worst = windows.reduce((a, b) => (Number(b.used_percent) > Number(a.used_percent) ? b : a))
  const reset = Number(worst.reset_at)
  return {
    usedPercent: Math.max(0, Math.min(100, Number(worst.used_percent))),
    resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : ''
  }
}

/**
 * @param {{ force?: boolean, options?: object, now?: () => number }} [params]
 * @returns {Promise<{ models: Array<object>, quota: object|null, cached: boolean, fetchedAt: number }>}
 */
async function list({ force = false, options = {}, now = Date.now } = {}) {
  const nowMs = now()
  if (!force && cache.at && nowMs - cache.at < CACHE_TTL_MS) {
    return { models: cache.models, quota: cache.quota, cached: true, fetchedAt: cache.at }
  }
  const signal = AbortSignal.timeout(30_000)
  const [models, quota] = await Promise.all([
    upstream.models({ signal, options }).then(parseModels),
    // 額度只是附帶資訊，查不到不能讓模型清單跟著失敗
    upstream.usage({ signal, options }).then(parseQuota).catch(() => null)
  ])
  cache = { at: nowMs, models, quota }
  return { models, quota, cached: false, fetchedAt: nowMs }
}

/** 給轉送用：有快取就用，沒有才查；查不到回舊的（可能是空陣列，退回預設模型） */
async function snapshot({ options } = {}) {
  if (cache.at && Date.now() - cache.at < CACHE_TTL_MS) return cache.models
  try {
    return (await list({ options })).models
  } catch {
    return cache.models
  }
}

/**
 * 客戶端送來的名字 → 上游模型與思考強度。
 * 型錄裡有的照用；`<模型>-<強度>` 拆開；其他 `gpt-*` 原樣送；其餘換成第一顆。
 * @returns {{ model: string, mapped: string, effort: string }}
 */
function resolveModel(raw, models) {
  const model = String(raw || '').replace(/\[1m\]$/i, '').trim()
  const known = new Set(models.map((item) => item.id))
  if (known.has(model)) return { model, mapped: model, effort: '' }
  const match = model.match(EFFORT_SUFFIX)
  if (match && (known.has(match[1]) || (!known.size && isGptModel(match[1])))) {
    return { model, mapped: match[1], effort: match[2] }
  }
  if (isGptModel(model)) return { model, mapped: model, effort: '' }
  return { model, mapped: models[0]?.id || DEFAULT_MODEL, effort: '' }
}

/** OpenAI `/v1/models` 形狀：本體加上各強度別名 */
async function listForApi({ options } = {}) {
  const models = await snapshot({ options })
  const rows = models.length ? models : [{ id: DEFAULT_MODEL, efforts: ['low', 'medium', 'high'] }]
  return rows.flatMap((model) => [model.id, ...model.efforts.map((effort) => `${model.id}-${effort}`)])
    .map((id) => ({ id, object: 'model', created: 0, owned_by: 'openai' }))
}

module.exports = {
  CACHE_TTL_MS,
  DEFAULT_MODEL,
  isGptModel,
  list,
  listForApi,
  parseModels,
  parseQuota,
  reset,
  resolveModel,
  snapshot
}
