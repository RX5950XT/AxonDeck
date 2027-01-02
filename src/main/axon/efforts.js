'use strict'

const fs = require('fs/promises')
const path = require('path')

/**
 * Axon 的每個模型實際分幾檔思考強度。一律查 Pi 的 OpenRouter 型錄：別家賣的同一顆模型檔次一樣，用名字對。
 * 型錄裡沒有的就是空的（選單不顯示、`host.mjs` 也不送）。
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

/** 名字後半段：`deepseek/deepseek-v4-pro` 別家可能只寫 `deepseek-v4-pro` @param {string} id */
const bareOf = (id) => id.slice(id.lastIndexOf('/') + 1).toLowerCase()

/** 型錄裡的同一顆：整個名字一樣優先，再比後半段 @template {{ id: string }} T @param {readonly T[]} models @param {string} id @returns {T | undefined} */
const sameModel = (models, id) => models.find((model) => model.id === id) || models.find((model) => bareOf(model.id) === bareOf(id))

async function load() {
  const groups = Object.values(JSON.parse(await fs.readFile(CATALOG, 'utf8')))
  const chats = groups.flatMap((models) => Object.values(models)).filter((model) => model.type === 'chat')
  return (id) => levelsOf(sameModel(chats, id))
}

/** @template {{ id: string }} T @param {T[]} models @returns {Promise<Array<T & { efforts: string[] }>>} */
async function withEfforts(models) {
  catalog ||= load().catch((error) => { console.warn('[axon] 讀不到模型型錄：', error?.message); return () => USUAL })
  const effortsOf = await catalog
  return models.map((model) => ({ ...model, efforts: effortsOf(model.id) }))
}

module.exports = { sameModel, withEfforts }
