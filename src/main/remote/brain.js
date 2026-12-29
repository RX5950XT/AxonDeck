'use strict'

/**
 * 手機看與換「跑著的對話用哪個模型、想多深」。每家都有不用開選單就能換的寫法：
 * 四家打指令，OpenCode 跟它的背景服務講。換完是不是真的換了，看對話紀錄。
 */

const { contextUsage } = require('../workspace/agent-context')
const { modelsOf } = require('./models')
const { typeLines, safeModel, safeEffort } = require('./launch')
const openCode = require('./opencode-api')
const { fail } = require('../user-error')

const STOPPED = {
  STARTING: '它還在開，等一下再換',
  MENU_OPEN: '它在問你問題，先回答，再換一次',
  CLI_GONE: '這個終端機裡的 AI 已經關掉了'
}

const onOff = (on) => (on ? 'on' : 'off')
/** @typedef {{ model?: string, effort?: string, ultra?: boolean, fast?: boolean }} Picked 沒帶的就是不動 */
/** 換成 `picked` 要打哪幾行 @type {Record<string, (picked: Picked) => Array<string | false | undefined>>} */
const COMMANDS = {
  claude: ({ model, effort, ultra, fast }) => [
    model && `/model ${model}`, effort && `/effort ${effort}`,
    ultra !== undefined && `/effort ultracode ${onOff(ultra)}`, fast !== undefined && `/fast ${onOff(fast)}`
  ],
  // 只給模型的話強度會被改回那個模型的預設，所以手機一律兩個都帶
  codex: ({ model, effort, fast }) => [(model || effort || fast !== undefined) && ['/model', model, effort && `--reasoning=${effort}`, fast !== undefined && `--speed=${fast ? 'fast' : 'standard'}`].filter(Boolean).join(' ')],
  grok: ({ model, effort }) => [model ? ['/model', model, effort].filter(Boolean).join(' ') : effort && `/effort ${effort}`],
  // 強度寫在名稱裡（手機送來的就是完整名稱）；後面多打字會被當成一句話送出去
  agy: ({ model, effort }) => [model ? `/model ${model}` : effort && `/effort ${effort}`]
}

/** 只收認得的樣子，不讓名稱變成別的指令 @param {any} raw @returns {Picked} */
function clean(raw) {
  const { model, effort, ultra, fast } = raw || {}
  return {
    ...(safeModel(model) ? { model } : {}), ...(safeEffort(effort) ? { effort } : {}),
    ...(typeof ultra === 'boolean' ? { ultra } : {}), ...(typeof fast === 'boolean' ? { fast } : {})
  }
}

const sessionOf = (meta) => meta.agentSessionId || meta.claudeSessionId || ''
/** 在純終端機裡自己打 `claude` 開的也算 Claude */
const agentOf = (meta) => (meta.claudeSessionId && !meta.agentSessionId ? 'claude' : meta.preset)

/** @param {any} meta 終端機的登記資料 */
async function now(meta) {
  const sessionId = sessionOf(meta)
  const agent = agentOf(meta)
  if (!sessionId || agent === 'shell') return null
  const usage = await contextUsage(meta.cwd, agent, sessionId).catch((error) => { if (error?.code === 'SESSION_NOT_FOUND') return null; throw error })
  if (!usage || usage.max || agent !== 'opencode') return usage
  return { ...usage, max: (await modelsOf('opencode')).find((row) => row.id === usage.model)?.window || null }
}

/** @param {any} terminal @param {any} meta @param {any} raw */
async function change(terminal, meta, raw) {
  const picked = clean(raw)
  const agent = agentOf(meta)
  if (agent === 'opencode') {
    const sessionId = sessionOf(meta)
    if (!sessionId) throw fail('NO_CHAT', '先說第一句話，之後就能換模型')
    const model = picked.model || (await now(meta))?.model
    if (!model) throw fail('NO_MODEL', '要先選一個模型')
    await openCode.switchModel(sessionId, model, picked.effort)
    return true
  }
  if (!Object.hasOwn(COMMANDS, agent)) throw fail('NOT_AGENT', '這裡沒有模型可以換')
  if (await terminal.programAlive(meta.id) === false) throw fail('CLI_GONE', STOPPED.CLI_GONE)
  await typeLines(terminal, { id: meta.id, preset: agent }, COMMANDS[agent](picked).filter(Boolean).map(String)).catch((error) => {
    throw Object.hasOwn(STOPPED, error?.code || '') ? fail(error.code, STOPPED[error.code]) : error
  })
  return true
}

/** 開新的時候啟動參數帶不了的，等它準備好再打 @param {string} preset @param {any} raw @returns {string[]} */
function afterStart(preset, raw) {
  const { ultra, fast } = clean(raw)
  return Object.hasOwn(COMMANDS, preset) ? COMMANDS[preset]({ ...(ultra ? { ultra } : {}), ...(fast ? { fast } : {}) }).filter(Boolean).map(String) : []
}

module.exports = { now, change, afterStart }
