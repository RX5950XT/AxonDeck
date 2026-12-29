/** Axon 用哪個模型：對話頁的按鈕、Axon 設定、「AI 設定」三處共用。 */
import { desk } from './bridge.js'
import { brainName, foldVariants, pickBrain } from './brain-sheet.js'
import { pickModel } from './model-sheet.js'
import { attempt, listRow } from './ui.js'

const models = (state) => foldVariants(state.models.map((row) => ({ value: row.value, label: row.id, group: row.group, efforts: row.efforts || [] })))
const nameOf = (rows, value, none) => rows.find((row) => row.value === value)?.id.split('/').pop() || none

export const axonBrainName = (state) => brainName(models(state), { model: state.settings.model, effort: state.settings.thinking }, '選模型')

/** @param {any} state @param {() => any} after */
export function pickAxonBrain(state, after) {
  pickBrain({
    title: 'Axon 的模型', models: models(state), model: state.settings.model, effort: state.settings.thinking,
    done: async ({ model, effort }) => { if (await attempt(desk('axon:configure', { model, ...(effort ? { thinking: effort } : {}) }))) await after() }
  })
}

/** 對話、畫圖、語音各用哪個 @param {any} state @param {() => any} after @returns {HTMLElement[]} */
export function axonModelRows(state, after) {
  const { settings } = state
  const one = (label, rows, key, none) => listRow({ label, value: nameOf(rows, settings[key], none), more: true, run: () => pickModel(label, rows, settings[key], async (value) => { if (await attempt(desk('axon:configure', { [key]: value }))) await after() }) })
  return [
    listRow({ label: '對話', value: axonBrainName(state), more: true, run: () => pickAxonBrain(state, after) }),
    one('畫圖', state.imageModels, 'imageModel', '沒有'),
    one('語音', state.voiceModels || [], 'voiceModel', '沒有')
  ]
}
