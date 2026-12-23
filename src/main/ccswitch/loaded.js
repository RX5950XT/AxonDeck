'use strict'

/**
 * 各家 AI「實際上還會載入」的東西（Main Process，唯讀）。
 *
 * `skills.js`／`agents.js`／`mcp-homes.js` 只列這家自己資料夾裡、能在這裡改的；
 * 共用資料夾、外掛、帳號、CLI 內建帶進來的由這裡補上。能問 CLI 就問 CLI，不自己猜：
 *
 * | 家 | Skills | 子代理 | MCP | Hooks |
 * |---|---|---|---|---|
 * | claude | `synced/`＋外掛資料夾 | 外掛資料夾 | `claude mcp list` | `settings.json`＋外掛 |
 * | codex | app-server `skills/list` | 問不到 | `codex mcp list --json` | app-server `hooks/list` |
 * | grok | `grok inspect --json` | 同左 | 同左 | 同左 |
 * | opencode | `opencode api skill.list`（服務開著才問） | `opencode api agent.list` | 只有設定檔裡的 | 沒有這種東西 |
 * | agy | `.agents`＋外掛資料夾 | 外掛資料夾 | 外掛資料夾 | `config/hooks.json`＋外掛 |
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const skills = require('./skills')
const agents = require('./agents')
const plugins = require('./plugins')
const mcpHomes = require('./mcp-homes')
const { askAppServer } = require('../usage/codex-reset')
const { fail } = require('../user-error')

const KINDS = ['skills', 'agents', 'mcp', 'hooks']
const CLI_MS = 30_000
/** 問一輪要開好幾個 CLI，一分鐘內重看就用上次的答案；在這裡改過設定會由 `forget` 清掉 */
const CACHE_MS = 60_000
const MAX_ROWS = 400
const MAX_BYTES = 256 * 1024
const NO_BUILTIN = 'CLI 內建的沒有清單可以查，所以沒列出來。'
const OPENCODE_OFF = 'OpenCode 沒有在執行，它內建的要開著才查得到。'

/**
 * @typedef {{ id: string, name: string, description: string, origin: string, badges: string[], enabled: boolean, path: string, content?: string }} Row
 * @typedef {{ supported: boolean, rows: Row[], note: string }} Loaded
 */

/** @type {Map<string, { at: number, promise: Promise<any> }>} */
const cache = new Map()

/** 同一個問題（含好幾種清單共用的那一次 CLI）只問一次 @template T @param {string} key @param {() => Promise<T>} ask @returns {Promise<T>} */
function once(key, ask) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise
  const entry = { at: Date.now(), promise: ask() }
  cache.set(key, entry)
  entry.promise.catch(() => { if (cache.get(key) === entry) cache.delete(key) }) // 失敗的不留，下次重問
  return entry.promise
}

function forget() {
  cache.clear()
}

const str = (value) => (typeof value === 'string' ? value : '')
const array = (value) => (Array.isArray(value) ? value : [])
/** 比對路徑用：斜線統一；Linux 的檔名分大小寫，其他兩家不分 @param {string} file */
function norm(file) {
  const full = path.normalize(file).replace(/\\/g, '/')
  return process.platform === 'linux' ? full : full.toLowerCase()
}

/** 資料夾可能是捷徑，CLI 回報哪一種寫法不一定，兩種都算 @param {string} dir @returns {string[]} */
function bothPaths(dir) {
  try {
    return [norm(dir), norm(fs.realpathSync.native(dir))]
  } catch {
    return [norm(dir)] // 還沒有這個資料夾
  }
}

/** @param {Partial<Row> & { name: string, origin: string }} row @returns {Row} */
function make(row) {
  return {
    id: '',
    path: '',
    badges: [],
    enabled: true,
    ...row,
    description: str(row.description).replace(/\s+/g, ' ').trim().slice(0, 300)
  }
}

/** @param {string} file @returns {any} 沒有這個檔回 null；壞掉照實說 */
function readJson(file) {
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw fail('LOADED_READ_FAILED', `讀不到 ${path.basename(file)}`)
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw fail('LOADED_PARSE_FAILED', `${path.basename(file)} 的格式有誤，讀不懂`)
  }
}

/** @param {string} tool @param {string[]} args @param {'{' | '['} open */
async function cliJson(tool, args, open) {
  return plugins.pickJson(await plugins.cli(tool, args, CLI_MS), open, open === '{' ? '}' : ']')
}

/** 啟用中的外掛各自帶了什麼 @param {string} home */
function pluginParts(home) {
  return once(`${home}:parts`, () => plugins.enabledParts(home))
}

/**
 * 問 OpenCode 的背景服務；沒開就回 null，不替使用者留一個在背景跑。
 * 不能用 `--standalone`：外掛還沒載完就回答，每次數量都不一樣（2026-12-24 實測 0、2、30）。
 * @param {string} operation
 */
async function askOpenCode(operation) {
  const status = await once('opencode:status', () => plugins.cli('opencode', ['service', 'status'], CLI_MS))
  return /^https?:\/\//m.test(status) ? cliJson('opencode', ['api', operation], '{') : null
}

// ===== Skills =====

/** 自己資料夾裡的已經列在上面了，這裡只留別處來的 @param {string} home */
function ownSkillDirs(home) {
  const { dir, skills: rows } = skills.list(home)
  const raw = skills.homes().find((row) => row.id === home).dir
  return new Set(rows.flatMap((row) => [norm(path.join(raw, row.id)), ...bothPaths(path.join(dir, row.id))]))
}

/** 看路徑判斷是誰帶來的 @param {string} home @param {string} file */
function originOf(home, file) {
  const full = norm(file)
  const shared = skills.homes().find((row) => row.id === 'agents')
  if (bothPaths(shared.dir).some((dir) => full.startsWith(`${dir}/`))) return 'shared'
  if (full.includes('/plugins/') || full.includes('/installed-plugins/')) return 'plugin'
  if (full.includes('/.system/') || full.includes('/bundled/')) return 'builtin'
  if (home !== 'claude' && full.includes('/.claude/')) return 'claude'
  return 'other'
}

/** @param {string} home @param {Array<Partial<Row> & { name: string }>} items 路徑是 SKILL.md 的位置 */
function skillRows(home, items) {
  const own = ownSkillDirs(home)
  return items
    .filter((item) => !item.path || !own.has(norm(path.dirname(item.path))))
    .map((item) => make({ origin: item.path ? originOf(home, item.path) : 'builtin', ...item }))
}

function sharedSkills() {
  const { dir, skills: rows } = skills.list('agents')
  return rows.filter((row) => row.enabled).map((row) => ({ name: row.name, description: row.description, path: path.join(dir, row.id, 'SKILL.md') }))
}

/** Claude 帳號同步下來的 skills：`skills/synced/<帳號>/<名稱>/SKILL.md` */
function syncedSkills() {
  const root = path.join(skills.homes().find((row) => row.id === 'claude').dir, 'synced')
  const folders = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name))
    } catch {
      return [] // 沒同步過
    }
  }
  const files = folders(root).flatMap(folders).map((dir) => path.join(dir, 'SKILL.md')).filter((file) => fs.existsSync(file))
  const unique = new Map(files.map((file) => [path.basename(path.dirname(file)), file]))
  return [...unique].map(([name, file]) => {
    const meta = skills.parseFrontmatter(readText(file).content)
    return { name: meta.name || name, description: meta.description, path: file, origin: 'account' }
  })
}

/** @param {string} home */
async function pluginSkills(home) {
  return (await pluginParts(home)).flatMap(({ name, parts }) => parts.skills.map((item) => (
    { name: item.name, description: item.description, path: item.path, origin: 'plugin', badges: [name] }
  )))
}

const SKILLS = {
  claude: async () => ({ rows: skillRows('claude', [...syncedSkills(), ...await pluginSkills('claude')]), note: NO_BUILTIN }),
  codex: async () => {
    const data = await askAppServer('skills/list', { cwds: [os.homedir()] })
    return {
      rows: skillRows('codex', array(data?.data).flatMap((entry) => array(entry.skills)).map((item) => {
        // 外掛的名稱長這樣：`pdf:pdf`
        const [owner, name] = str(item.name).includes(':') ? str(item.name).split(':') : ['', str(item.name)]
        return { name, description: item.description, path: str(item.path), enabled: item.enabled !== false, badges: owner ? [owner] : [] }
      }))
    }
  },
  grok: async () => {
    const data = await grokInspect()
    return {
      rows: skillRows('grok', array(data.skills).map((item) => {
        const file = str(item.source?.path)
        const owner = array(data.plugins).find((row) => row.path && norm(file).startsWith(`${norm(row.path)}/`))
        return { name: str(item.name), description: item.description, path: file, ...(owner ? { origin: 'plugin', badges: [str(owner.name)] } : {}) }
      }))
    }
  },
  opencode: async () => {
    const data = await askOpenCode('skill.list')
    if (!data) return { rows: skillRows('opencode', sharedSkills()), note: OPENCODE_OFF }
    return {
      rows: skillRows('opencode', array(data.data).map((item) => {
        const file = path.isAbsolute(str(item.path)) ? item.path : ''
        return { name: str(item.name) || str(item.id), description: item.description, path: file, content: file ? undefined : str(item.content) }
      }))
    }
  },
  agy: async () => ({ rows: skillRows('agy', [...sharedSkills(), ...await pluginSkills('agy')]) })
}

// ===== 子代理 =====

/** @param {string} home */
async function pluginAgents(home) {
  return (await pluginParts(home)).flatMap(({ name, dir, parts }) => parts.agents.map((agent) => {
    const file = path.join(dir, 'agents', `${agent}.md`)
    const meta = skills.parseFrontmatter(readText(file).content)
    return make({ name: meta.name || agent, description: meta.description, path: file, origin: 'plugin', badges: [name] })
  }))
}

const AGENTS = {
  claude: async () => ({ rows: await pluginAgents('claude'), note: NO_BUILTIN }),
  codex: async () => ({ rows: [], note: NO_BUILTIN }),
  grok: async () => {
    const own = bothPaths(agents.list('grok').dir)
    return {
      rows: array((await grokInspect()).agents)
        .filter((item) => !own.some((dir) => norm(str(item.source?.path)).startsWith(`${dir}/`)))
        .map((item) => {
          const file = str(item.source?.path)
          return make({ name: str(item.name), description: item.description, path: file.endsWith('.md') ? file : '', origin: file ? originOf('grok', file) : 'builtin' })
        })
    }
  },
  opencode: async () => {
    const own = new Set(agents.list('opencode').agents.map((row) => row.id))
    const data = await askOpenCode('agent.list')
    if (!data) return { rows: [], note: OPENCODE_OFF }
    return {
      rows: array(data.data)
        .filter((item) => !item.hidden && item.mode !== 'primary' && !own.has(item.id))
        .map((item) => make({ name: str(item.name) || str(item.id), description: item.description, origin: 'builtin' }))
    }
  },
  agy: async () => ({ rows: await pluginAgents('agy'), note: NO_BUILTIN })
}

// ===== MCP =====

/** @param {string} home */
async function ownServers(home) {
  return new Set((await mcpHomes.list(home)).servers.map((row) => row.id))
}

const CLAUDE_MCP_RE = /^(claude\.ai [^:]+|plugin:[^:]+:[^:]+): (.*) - (.+)$/

/** `claude mcp list` 沒有 JSON 輸出，一行一台 @param {string} output */
function parseClaudeMcp(output) {
  return output.split(/\r?\n/).map((line) => line.trim().match(CLAUDE_MCP_RE)).filter(Boolean).map(([, id, target, state]) => {
    const account = id.startsWith('claude.ai ')
    const status = /Connected/i.test(state) ? '已連線' : /auth/i.test(state) ? '要先登入' : '連不上'
    return make({
      name: account ? id.slice('claude.ai '.length) : id.split(':')[2],
      description: target,
      origin: account ? 'account' : 'plugin',
      badges: account ? [status] : [id.split(':')[1], status]
    })
  })
}

const MCP = {
  claude: async () => ({ rows: parseClaudeMcp(await plugins.cli('claude', ['mcp', 'list'], CLI_MS)) }),
  codex: async () => {
    const [own, rows, parts] = await Promise.all([ownServers('codex'), cliJson('codex', ['mcp', 'list', '--json'], '['), pluginParts('codex')])
    return {
      rows: rows.filter((item) => !own.has(item.name)).map((item) => {
        const owner = parts.find((row) => row.parts.mcp.includes(item.name))
        const target = item.transport || {}
        return make({
          name: str(item.name),
          description: str(target.url) || [target.command, ...array(target.args)].filter(Boolean).join(' '),
          enabled: item.enabled !== false,
          origin: owner ? 'plugin' : 'other',
          badges: owner ? [owner.name] : []
        })
      })
    }
  },
  grok: async () => {
    const own = await ownServers('grok')
    return {
      rows: array((await grokInspect()).mcpServers).filter((item) => !own.has(item.name)).map((item) => (
        make({ name: str(item.name), description: str(item.target), origin: originOf('grok', str(item.source?.path)) })
      ))
    }
  },
  opencode: async () => ({ rows: [] }),
  agy: async () => ({
    rows: (await pluginParts('agy')).flatMap(({ name, parts }) => parts.mcp.map((id) => make({ name: id, origin: 'plugin', badges: [name] })))
  })
}

// ===== Hooks =====

/** 各家寫法不同（`pre_tool_use`、`preToolUse`、`PreToolUse`），統一成一種 @param {string} name */
const eventName = (name) => name.replace(/(^|_)([a-z])/g, (_all, _sep, letter) => letter.toUpperCase())

/** @param {string} event @param {string} matcher @param {string} command @param {{ origin: string, badge?: string, enabled?: boolean }} from */
function hookRow(event, matcher, command, from) {
  return make({
    name: eventName(event),
    description: command,
    enabled: from.enabled !== false,
    origin: /axondeck-claude-hook/i.test(command) ? 'axondeck' : from.origin,
    badges: [from.badge || '', matcher && matcher !== '*' ? `只在 ${matcher}` : ''].filter(Boolean)
  })
}

/** Claude 格式：`{ 事件: [{ matcher, hooks: [{ command }] }] }` @param {any} table @param {{ origin: string, badge?: string }} from */
function claudeHooks(table, from) {
  if (!table || typeof table !== 'object') return []
  return Object.entries(table).flatMap(([event, groups]) => array(groups).flatMap((group) => (
    array(group?.hooks).map((hook) => hookRow(event, str(group.matcher), [hook.command || hook.url || hook.prompt || hook.tool || hook.type, ...array(hook.args)].join(' '), from))
  )))
}

/** @param {string} home */
async function pluginHooks(home) {
  return (await pluginParts(home)).flatMap(({ name, parts }) => claudeHooks(parts.hookTable, { origin: 'plugin', badge: name }))
}

const HOOKS = {
  claude: async () => {
    const root = path.dirname(skills.homes().find((row) => row.id === 'claude').dir)
    return { rows: [...claudeHooks(readJson(path.join(root, 'settings.json'))?.hooks, { origin: 'own' }), ...await pluginHooks('claude')] }
  },
  codex: async () => {
    const data = await askAppServer('hooks/list', { cwds: [os.homedir()] })
    return {
      rows: array(data?.data).flatMap((entry) => array(entry.hooks)).map((item) => hookRow(
        str(item.eventName), str(item.matcher), str(item.command) || str(item.tool) || str(item.handlerType),
        { origin: item.pluginId ? 'plugin' : 'own', badge: str(item.pluginId).split('@')[0], enabled: item.enabled }
      ))
    }
  },
  grok: async () => {
    const data = await grokInspect()
    // 關掉「讀 Claude 的 hooks」之後 inspect 還是會列出來，要自己濾
    const off = array(data.externalCompat?.cells).filter((cell) => cell.surface === 'hooks' && !cell.enabled).map((cell) => `/.${cell.vendor}`)
    return {
      rows: array(data.hooks)
        .filter((item) => !off.some((dir) => `${norm(str(item.source?.path))}/`.includes(`${dir}/`)))
        .map((item) => hookRow(str(item.event), str(item.matcher), str(item.target), { origin: originOf('grok', `${str(item.source?.path)}/x`) === 'claude' ? 'claude' : 'own' }))
    }
  },
  agy: async () => {
    const table = readJson(path.join(path.dirname(skills.homes().find((row) => row.id === 'agy').dir), 'hooks.json'))
    return { rows: [...claudeHooks(table?.hooks || table, { origin: 'own' }), ...await pluginHooks('agy')] }
  }
}

function grokInspect() {
  return once('grok:inspect', () => cliJson('grok', ['inspect', '--json'], '{'))
}

// ===== 對外 =====

const TABLE = { skills: SKILLS, agents: AGENTS, mcp: MCP, hooks: HOOKS }

/** @param {unknown} home @param {unknown} kind @returns {Promise<Loaded>} */
function list(home, kind) {
  if (!skills.homes().some((row) => row.id === home) || !KINDS.includes(kind)) throw fail('LOADED_BAD_KIND', '不支援這個清單')
  const ask = Object.hasOwn(TABLE[kind], home) ? TABLE[kind][home] : null
  if (!ask) return Promise.resolve({ supported: false, rows: [], note: '' })
  return once(`${home}:${kind}`, async () => {
    const { rows, note = '' } = await ask()
    const sorted = kind === 'hooks' ? rows : [...rows].sort((a, b) => a.name.localeCompare(b.name))
    return { supported: true, note, rows: sorted.slice(0, MAX_ROWS).map((row, index) => ({ ...row, id: `loaded-${index}` })) }
  })
}

/** @param {string} file */
function readText(file) {
  let raw = null
  try {
    raw = fs.readFileSync(file)
  } catch {
    throw fail('LOADED_READ_FAILED', `讀不到 ${path.basename(file)}`)
  }
  return { content: raw.subarray(0, MAX_BYTES).toString('utf8').replace(/^\uFEFF/, ''), truncated: raw.length > MAX_BYTES }
}

/**
 * 看內容。只認清單裡有的，不收 renderer 給的路徑。
 * @param {string} home @param {string} kind @param {string} id
 */
async function read(home, kind, id) {
  const row = (await list(home, kind)).rows.find((item) => item.id === id)
  if (!row || (!row.path && !row.content)) throw fail('LOADED_NOT_FOUND', '找不到這一個，請重新整理')
  if (!row.path) return { dir: '', path: 'CLI 內建', content: str(row.content), truncated: false }
  return { dir: path.dirname(row.path), path: row.path, ...readText(row.path) }
}

module.exports = { list, read, forget }
