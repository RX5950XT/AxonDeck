'use strict'

/**
 * 單價自動更新：抓 models.dev 的公開報價（參考 magpie 用 models.dev 補模型資訊）。
 *
 * 優先序：這裡（半天自動更新一次）→ 內建表（離線時的底，也補 models.dev 沒收的舊模型）。
 * 只收原廠那一家的價：同一顆模型在 models.dev 會掛在幾十家轉售商底下，價錢各不相同，拿錯一家就差好幾倍。
 * 半天最多抓一次（整包約 6MB），只把原廠模型的單價存一份小檔在 userData。
 */

const fsp = require('fs').promises
const path = require('path')

const API_URL = 'https://models.dev/api.json'
const REFRESH_MS = 12 * 3600_000
const FETCH_TIMEOUT_MS = 30_000
/** 原廠（models.dev 的 provider id）；轉售商一律不收 */
const FIRST_PARTY = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'moonshotai', 'zai', 'zhipuai', 'alibaba', 'mistral', 'minimax']

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

/**
 * models.dev 的一格 cost → Price 的四個欄位。
 * 沒給快取寫入價的當成不收（只有 Anthropic 系列收寫入費，其他家寫 0 才不會被推成 ×1.25）。
 */
function toPrice(cost, provider) {
  const input = num(cost?.input)
  const output = num(cost?.output)
  if (input === undefined || output === undefined || input + output === 0) return null
  const cacheWrite = num(cost.cache_write) ?? 0
  return {
    input,
    output,
    ...(num(cost.cache_read) !== undefined ? { cacheRead: num(cost.cache_read) } : {}),
    cacheWrite,
    // Anthropic 的 1 小時快取是 5 分鐘的 1.6 倍（交給 costParts 推）；其他家沒有兩檔
    ...(provider === 'anthropic' ? {} : { cacheWrite1h: cacheWrite })
  }
}

/** 長上下文加價（`tiers` 裡依輸入長度分級的那一格）→ `longContext` */
function longContextOf(cost, provider) {
  const tier = (Array.isArray(cost?.tiers) ? cost.tiers : [])
    .find((item) => item?.tier?.type === 'context' && Number(item.tier.size) > 0)
  const price = tier && toPrice(tier, provider)
  return price ? { ...price, threshold: Number(tier.tier.size) } : null
}

/**
 * models.dev 的 api.json → `{ 正規化 id: Price }`。
 * @param {unknown} api
 * @param {(id: string) => string} normalize `pricing.normalizeModel`
 */
function extractPrices(api, normalize) {
  const out = {}
  for (const provider of FIRST_PARTY) {
    const models = api?.[provider]?.models
    if (!models || typeof models !== 'object') continue
    for (const [rawId, model] of Object.entries(models)) {
      const price = toPrice(model?.cost, provider)
      const id = price && normalize(rawId)
      if (!id || id === 'unknown' || id === '__proto__' || Object.hasOwn(out, id)) continue
      const longContext = longContextOf(model.cost, provider)
      out[id] = longContext ? { ...price, longContext } : price
    }
  }
  return out
}

/**
 * @param {{ file: string, normalize: (id: string) => string, fetchImpl?: typeof fetch, now?: () => number }} deps
 */
function createModelsDev({ file, normalize, fetchImpl = fetch, now = Date.now }) {
  let prices = {}
  let fetchedAt = 0
  let loaded = null
  let refreshing = null

  async function load() {
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'))
      if (raw && typeof raw.prices === 'object') prices = raw.prices
      fetchedAt = Number(raw?.fetchedAt) || 0
    } catch { /* 第一次用或檔案壞了：等下次抓 */ }
  }

  async function refresh() {
    const res = await fetchImpl(API_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) throw Object.assign(new Error('MODELS_DEV_HTTP'), { status: res.status })
    const next = extractPrices(await res.json(), normalize)
    if (!Object.keys(next).length) throw new Error('MODELS_DEV_EMPTY')
    prices = next
    fetchedAt = now()
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    await fsp.writeFile(tmp, JSON.stringify({ fetchedAt, prices }), 'utf8')
    await fsp.rename(tmp, file)
  }

  return {
    /** 讀快取，過期就背景重抓（不擋查詢；抓到之後下一次查詢就有價） */
    async ensure() {
      loaded ||= load()
      await loaded
      if (refreshing || now() - fetchedAt < REFRESH_MS) return
      refreshing = refresh()
        .catch((error) => console.warn(`[models.dev] refresh failed: ${error.status ? `HTTP ${error.status}` : error.code || error.name}`))
        .finally(() => { refreshing = null })
    },
    priceOf: (model) => (Object.hasOwn(prices, model) && prices[model]) || null,
    /** 最後一次抓到的時間（0＝還沒抓過，用的是內建表） */
    fetchedAt: () => fetchedAt
  }
}

module.exports = { createModelsDev, extractPrices, FIRST_PARTY }
