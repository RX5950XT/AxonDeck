/** 各家 CLI 的 `/` 指令與模型。`menu`＝按下去會在終端機跳選單，要切過去選。 */
import { desk } from './bridge.js'

const row = (name, note, menu = false) => ({ name, note, menu })
const COMMANDS = {
  claude: [
    row('/model', '換模型', true), row('/compact', '把前面的對話整理成重點'), row('/clear', '清空重來'), row('/context', '看記憶用了多少', true), row('/usage', '看額度', true),
    row('/resume', '接續舊對話', true), row('/rewind', '回到前面某一步', true), row('/plan', '先想計畫再動手'), row('/effort', '調整思考多深', true), row('/agents', '管理幫手', true),
    row('/mcp', '看 MCP 連線', true), row('/permissions', '哪些事不用問', true), row('/memory', '改記憶檔', true), row('/init', '幫專案寫說明檔'), row('/review', '檢查改動'), row('/config', '設定', true),
    row('/status', '目前狀態', true), row('/export', '匯出對話', true), row('/btw', '順便問一句，不打斷它'), row('/help', '全部指令', true)
  ],
  codex: [
    row('/model', '換模型與思考多深', true), row('/approvals', '哪些事不用問', true), row('/review', '檢查改動', true), row('/new', '開新對話'), row('/resume', '接續舊對話', true), row('/compact', '把前面的對話整理成重點'),
    row('/plan', '先想計畫再動手'), row('/diff', '看改了什麼', true), row('/status', '目前狀態', true), row('/mcp', '看 MCP 連線', true), row('/init', '幫專案寫說明檔')
  ],
  grok: [row('/model', '換模型', true), row('/compact', '把前面的對話整理成重點'), row('/new', '開新對話'), row('/resume', '接續舊對話', true), row('/plan', '先想計畫再動手'), row('/context', '看記憶用了多少', true), row('/help', '全部指令', true)],
  opencode: [row('/models', '換模型', true), row('/new', '開新對話'), row('/sessions', '接續舊對話', true), row('/compact', '把前面的對話整理成重點'), row('/undo', '回到上一步'), row('/redo', '再做一次'), row('/agents', '換角色', true), row('/init', '幫專案寫說明檔'), row('/help', '全部指令', true)],
  agy: [row('/model', '換模型', true), row('/resume', '接續舊對話', true), row('/clear', '清空重來'), row('/context', '看記憶用了多少', true), row('/usage', '看額度', true), row('/help', '全部指令', true)]
}

/** 技能打 `/名稱` 就能用的 @type {Map<string, Promise<any[]>>} */
const skills = new Map()
const SKILL_HOMES = new Set(['claude', 'grok'])

export async function commandsOf(agent) {
  const own = COMMANDS[agent] || []
  if (!SKILL_HOMES.has(agent)) return own
  if (!skills.has(agent)) {
    skills.set(agent, desk('ccswitch:listSkills', agent).then(({ skills: rows }) => rows.filter((skill) => skill.enabled).map((skill) => row(`/${skill.id}`, skill.description || '技能')))
      .catch(() => { skills.delete(agent); return [] }))
  }
  return [...own, ...await skills.get(agent)]
}

export const opensMenu = (agent, text) => Boolean(COMMANDS[agent]?.find((command) => command.name === text.trim())?.menu)

const CLAUDE = [
  { id: 'opus', label: 'Opus', note: '最會做難的事' }, { id: 'sonnet', label: 'Sonnet', note: '平常用，又快又好' }, { id: 'haiku', label: 'Haiku', note: '最快最省' },
  { id: 'opusplan', label: 'Opus 想、Sonnet 做', note: '先想清楚再動手' }, { id: 'sonnet[1m]', label: 'Sonnet 長記憶', note: '一次看得下 100 萬字元' }, { id: 'default', label: '帳號預設', note: '照 Claude Code 自己的設定' }
]

/**
 * 能直接指定名稱的才回清單；其他家（Codex、OpenCode、Antigravity）只有終端機裡的選單。
 * Claude Code 換成用自己的供應商時，三格對應到的模型也標出來。
 * @returns {Promise<Array<{ id: string, label: string, note: string }> | null>}
 */
export async function modelsOf(agent) {
  if (agent === 'grok') return []
  if (agent !== 'claude') return null
  const source = await desk('ccswitch:claudeSource').catch(() => null)
  if (source?.active !== 'models') return CLAUDE
  const used = (slot) => source.selection?.[slot]?.model || source.auto || ''
  return CLAUDE.slice(0, 3).map((model) => ({ ...model, note: used(model.id) || model.note }))
}
export const modelCommand = (agent) => (agent === 'opencode' ? '/models' : '/model')
