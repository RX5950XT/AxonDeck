/** 各家 CLI 的 `/` 指令（含技能）與可以選的模型。 */
import { desk } from './bridge.js'
import { COMMANDS } from './command-list.js'

/** 技能打 `/名稱` 就能用的 @type {Map<string, Promise<any[]>>} */
const skills = new Map()
const SKILL_HOMES = new Set(['claude', 'grok', 'agy'])
/** 換模型與思考強度的指令：手機有自己的面板，不用進終端機選 */
const BRAIN = new Set(['/model', '/models', '/effort', '/variants', '/fast'])
/** OpenCode 這幾個第一下 Enter 只是把名字填進去，要再按一下 */
const TWICE = new Set(['/init', '/review', '/goal', '/automation'])

export async function commandsOf(agent) {
  const own = COMMANDS[agent] || []
  if (!SKILL_HOMES.has(agent)) return own
  if (!skills.has(agent)) {
    skills.set(agent, desk('ccswitch:listSkills', agent).then(({ skills: rows }) => rows.filter((skill) => skill.enabled).map((skill) => ({ name: `/${skill.id}`, note: skill.description || '技能', menu: false })))
      .catch(() => { skills.delete(agent); return [] }))
  }
  const known = new Set(own.map((row) => row.name))
  return [...own, ...(await skills.get(agent)).filter((row) => !known.has(row.name))]
}

export const opensMenu = (agent, text) => Boolean(COMMANDS[agent]?.find((command) => command.name === text.trim())?.menu)
export const asksBrain = (agent, text) => BRAIN.has(text.trim()) && Boolean(COMMANDS[agent]?.some((command) => command.name === text.trim()))
export const needsTwice = (agent, text) => agent === 'opencode' && TWICE.has(text.trim())

/** 換成用自己的供應商時，Claude Code 只認得這三格 */
const SLOTS = ['opus', 'sonnet', 'haiku']

/**
 * 這家可以選的模型與每個模型的思考強度，給 `pickBrain` 用。純終端機回 null。
 * @returns {Promise<import('./brain-sheet.js').Model[] | null>}
 */
export async function brainOf(agent) {
  if (!Object.hasOwn(COMMANDS, agent)) return null
  const models = (await desk('remote:models', agent).catch(() => [])).map((row) => ({ ...row, value: row.id }))
  if (agent !== 'claude') return models
  const source = await desk('ccswitch:claudeSource').catch(() => null)
  if (source?.active !== 'models') return models
  // 三格對應到的模型標出來
  return SLOTS.map((slot) => ({ ...models.find((row) => row.id === slot), value: slot, label: source.selection?.[slot]?.model || source.auto || slot, note: `${slot[0].toUpperCase()}${slot.slice(1)} 這格` }))
    .map((row) => ({ ...row, efforts: row.efforts || [] }))
}
