'use strict'

const fs = require('fs/promises')
const path = require('path')
const { isOpenRouter } = require('./config')

/**
 * Axon 的每個模型實際分幾檔思考強度。Pi 的型錄只認得 OpenRouter 上的，
 * 其他供應商送不出強度（`host.mjs` 的 `buildModel`），就是空的。
 */

const CATALOG = path.join(__dirname, '../../../node_modules/@earendil-works/pi-ai/dist/providers/data/openrouter.json')
/** 型錄讀不到時照舊給這幾檔，Pi 會自己換成最近的 */
const USUAL = ['off', 'low', 'medium', 'high', 'xhigh']
/** Pi 還有一檔 minimal，跟 low 幾乎一樣，不多佔一格 */
const LEVELS = [...USUAL, 'max']
/** @type {Promise<(id: string) => string[]> | null} */
let catalog = null

/** 跟 Pi 的 `getSupportedThinkingLevels` 同一套：寫 null＝沒有，最高兩檔要有寫才有 @param {any} model */
function levelsOf(model) {
  if (!model?.reasoning) return []
  const map = model.thinkingLevelMap || {}
  const levels = LEVELS.filter((level) => map[level] !== null && (!['xhigh', 'max'].includes(level) || map[level] !== undefined))
  return levels.length > 1 ? levels : []
}

async function load() {
  const groups = Object.values(JSON.parse(await fs.readFile(CATALOG, 'utf8')))
  const chats = groups.flatMap((models) => Object.values(models)).filter((model) => model.type === 'chat')
  const known = new Map(chats.map((model) => [model.id, model]))
  return (id) => levelsOf(known.get(id))
}

/** @template {{ value: string, id: string }} T @param {T[]} models @param {any[]} providers @returns {Promise<Array<T & { efforts: string[] }>>} */
async function withEfforts(models, providers) {
  catalog ||= load().catch((error) => { console.warn('[axon] 讀不到模型型錄：', error?.message); return () => USUAL })
  const effortsOf = await catalog
  const open = new Set(providers.filter(isOpenRouter).map((row) => row.id))
  return models.map((model) => ({ ...model, efforts: open.has(model.value.slice(0, -model.id.length - 1)) ? effortsOf(model.id) : [] }))
}

module.exports = { withEfforts }
