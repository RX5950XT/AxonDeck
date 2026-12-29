/** 開新對話時各家 CLI 預設用哪個模型、想多深；沒選就讓 CLI 自己決定。存在手機上，每台電腦各一份。 */
import { kept } from './computers.js'

const KEY = 'axon.brains'
const read = () => { try { return JSON.parse(kept.get(KEY) || '{}') } catch { return {} } }

/** @param {string} agent @returns {{ model: string, effort: string }} */
export const defaultBrain = (agent) => ({ model: '', effort: '', ...read()[agent] })
export const setDefaultBrain = (agent, picked) => kept.set(KEY, JSON.stringify({ ...read(), [agent]: picked }))
