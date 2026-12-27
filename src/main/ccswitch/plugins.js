'use strict'

/**
 * 各家 AI 的外掛（Main Process）。外掛＝一包 Skills／子代理／MCP／自動動作。
 * 裝、移除、開關盡量叫各家自己的 CLI 做（市集、快取、信任記錄都是它在管），這裡只負責列出來。
 *
 * | 家 | 清單來源 | 開關 | 移除 |
 * |---|---|---|---|
 * | claude | `claude plugin list --json`（含內建） | CLI | CLI |
 * | codex | `config.toml` 的 `[plugins]`（`codex plugin list` 會連線卡住） | 改 `enabled` | 不給：市集下架的版本裝不回來 |
 * | grok | `grok inspect --json`；借用 Claude Code 的那些只能看 | CLI | CLI |
 * | opencode | `opencode.json` 的 `plugins`＋`plugins/` 資料夾 | 沒有單一開關 | CLI |
 * | agy | `agy plugin list --json` | CLI | CLI |
 *
 * 手動驗證要另外設 `CODEX_HOME`：Codex 在 Windows 不理 `USERPROFILE`，會動到真的家目錄。
 */

const fs = require('fs')
const path = require('path')
const { isDeepStrictEqual } = require('util')
const toml = require('smol-toml')
const claudeSettings = require('./claude-settings')
const skills = require('./skills')
const { runner } = require('./cli-install')
const { fail } = require('../user-error')

const LIST_MS = 20_000
const CHANGE_MS = 60_000
const INSTALL_MS = 5 * 60_000
/** 會放進命令列：不收引號、空白與任何 shell 符號，也不能以 - 開頭（會變成參數） */
const SPEC_RE = /^[A-Za-z0-9@][A-Za-z0-9@._/:#+-]{0,299}$/
const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.grok-plugin/plugin.json', 'plugin.json', 'package.json']
const CODEX_BUILTIN = ['openai-bundled', 'openai-primary-runtime']

/**
 * @typedef {{ id: string, name: string, description: string, version: string, enabled: boolean, dir: string,
 *   origin: string, canToggle: boolean, canRemove: boolean }} Plugin
 */

/** 最近一次列出的結果；查看時用它找資料夾，不收 renderer 給的路徑 @type {Map<string, Plugin[]>} */
const lastList = new Map()

/** @param {string} id @returns {string} 這家的設定根目錄 */
function rootOf(id) {
  const home = skills.homes().find((row) => row.id === id)
  if (!home) throw fail('PLUGIN_HOME_UNKNOWN', '不支援這個 AI 家目錄')
  return path.dirname(home.dir)
}

/** @param {string} file @returns {any} 讀不到或壞掉回 null */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/** @param {string} dir @returns {any} */
function manifestOf(dir) {
  if (!dir) return {}
  for (const file of MANIFESTS) {
    const data = readJson(path.join(dir, file))
    if (data && typeof data === 'object') return data
  }
  return {}
}

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 跑一次 CLI；失敗轉成固定訊息（輸出可能夾帶網址與路徑，不往外送）。
 * @param {string} tool @param {string[]} args @param {number} timeoutMs
 * @returns {Promise<string>}
 */
async function cli(tool, args, timeoutMs) {
  const script = [tool, ...args.map((arg) => `'${arg}'`)].join(' ')
  const result = await runner.command(script, timeoutMs)
  if (result.code === 'OK') return result.output
  const output = String(result.output || '')
  if (result.code === 'TIMEOUT') throw fail('PLUGIN_TIMEOUT', `${tool} 等太久沒有回應，已停止`)
  // 127＝Mac／Linux 的 shell 找不到這個指令；訊息會跟著系統語言變，不能只看字
  if (result.exitCode === 127 || /not recognized|CommandNotFound|command not found|無法辨識/i.test(output)) throw fail('PLUGIN_NO_CLI', `找不到 ${tool}，先到設定頁安裝`)
  if (/not found|could not find|404/i.test(output)) throw fail('PLUGIN_NOT_FOUND', '找不到這個外掛，檢查名稱或市集有沒有打錯')
  if (/ENOTFOUND|ETIMEDOUT|ECONN|network|resolve host/i.test(output)) throw fail('PLUGIN_NETWORK', '連線失敗，沒有完成')
  throw fail('PLUGIN_CLI_FAILED', `${tool} 沒有完成這個動作`)
}

/** CLI 可能在 JSON 前後夾雜警告 @param {string} output @param {string} open @param {string} close */
function pickJson(output, open, close) {
  const start = output.search(open === '[' ? /^\[/m : /^\{/m)
  try {
    return JSON.parse(output.slice(start, output.lastIndexOf(close) + 1))
  } catch {
    throw fail('PLUGIN_LIST_FAILED', '讀不懂 CLI 回傳的外掛清單')
  }
}

/** @param {Partial<Plugin> & { id: string }} row @returns {Plugin} */
function plugin(row) {
  const manifest = manifestOf(row.dir || '')
  const face = manifest.interface || {}
  return {
    id: row.id,
    name: row.name || text(face.displayName) || text(manifest.name) || row.id,
    description: (row.description || text(face.shortDescription) || text(manifest.description)).slice(0, 300),
    version: row.version || text(manifest.version),
    enabled: row.enabled !== false,
    dir: row.dir || '',
    origin: row.origin || '',
    canToggle: row.canToggle !== false,
    canRemove: row.canRemove !== false
  }
}

async function listClaude() {
  const rows = pickJson(await cli('claude', ['plugin', 'list', '--json'], LIST_MS), '[', ']')
  return rows.map((row) => {
    const builtin = row.id.endsWith('@builtin')
    return plugin({
      id: row.id,
      name: text(row.displayName) || row.id.split('@')[0],
      description: text(row.summary),
      version: row.version === 'unknown' ? '' : text(row.version),
      enabled: row.enabled === true,
      dir: text(row.installPath),
      origin: builtin ? '內建' : '',
      canRemove: !builtin
    })
  })
}

/** @param {string} dir @returns {string} 快取裡最新的那個版本資料夾 */
function newestDir(dir) {
  try {
    const rows = fs.readdirSync(dir).map((name) => path.join(dir, name)).filter((full) => fs.statSync(full).isDirectory())
    return rows.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || ''
  } catch {
    return ''
  }
}

function listCodex() {
  const root = rootOf('codex')
  let table = {}
  try {
    table = toml.parse(fs.readFileSync(path.join(root, 'config.toml'), 'utf8').replace(/^\uFEFF/, '')).plugins || {}
  } catch (error) {
    if (error?.code !== 'ENOENT') throw fail('PLUGIN_LIST_FAILED', '讀不懂 Codex 的 config.toml')
  }
  return Object.entries(table).map(([id, value]) => {
    const [name, market = ''] = id.split('@')
    return plugin({
      id,
      enabled: value?.enabled !== false,
      // id 來自設定檔：帶路徑符號的不拿去組資料夾
      dir: SPEC_RE.test(id) && !/[/:]|\.\./.test(id) ? newestDir(path.join(root, 'plugins', 'cache', market, name)) : '',
      origin: CODEX_BUILTIN.includes(market) ? '內建' : '',
      canRemove: false
    })
  })
}

async function listGrok() {
  const own = path.join(rootOf('grok'), 'installed-plugins').toLowerCase()
  const rows = pickJson(await cli('grok', ['inspect', '--json'], LIST_MS), '{', '}').plugins || []
  return rows.map((row) => {
    const mine = text(row.path).toLowerCase().startsWith(own)
    return plugin({
      id: row.name, name: row.name, enabled: row.enabled === true, dir: text(row.path),
      origin: mine ? '' : '借用 Claude Code', canToggle: mine, canRemove: mine
    })
  })
}

function listOpencode() {
  const root = rootOf('opencode')
  const config = readJson(path.join(root, 'opencode.json')) || {}
  const entries = [config.plugins, config.plugin].filter(Array.isArray).flat()
    .map((entry) => text(entry?.package || (Array.isArray(entry) ? entry[0] : entry)))
    // `-id` 是關掉、`*` 是萬用字元，都不是裝了什麼
    .filter((entry) => entry && !entry.startsWith('-') && !entry.includes('*'))
  const rows = [...new Set(entries)].map((id) => plugin({ id, name: id, canToggle: false, canRemove: SPEC_RE.test(id) }))
  const folder = path.join(root, 'plugins')
  let names = []
  try {
    names = fs.readdirSync(folder, { withFileTypes: true })
  } catch {
    names = []
  }
  for (const entry of names) {
    if (!entry.isDirectory() && !/\.[jt]s$/.test(entry.name)) continue
    rows.push(plugin({
      id: `plugins/${entry.name}`, name: entry.name, dir: entry.isDirectory() ? path.join(folder, entry.name) : folder,
      origin: '本機檔案', canToggle: false, canRemove: false
    }))
  }
  return rows
}

async function listAgy() {
  const output = await cli('agy', ['plugin', 'list', '--json'], LIST_MS)
  if (!output.includes('[')) return [] // 一個都沒有時只印一句話
  return pickJson(output, '[', ']').map((row) => plugin({
    id: row.name, name: row.name, version: text(row.version), enabled: row.enabled === true, dir: text(row.path)
  }))
}

const LISTERS = { claude: listClaude, codex: listCodex, grok: listGrok, opencode: listOpencode, agy: listAgy }
const INSTALL_ARGS = {
  claude: (spec) => ['plugin', 'install', spec],
  codex: (spec) => ['plugin', 'add', spec],
  // 不帶 --trust 會停在確認；畫面上已經提醒過只裝信得過的
  grok: (spec) => ['plugin', 'install', spec, '--trust'],
  opencode: (spec) => ['plugin', 'add', spec],
  agy: (spec) => ['plugin', 'install', spec]
}
const REMOVE_ARGS = {
  claude: (id) => ['plugin', 'uninstall', id],
  grok: (id) => ['plugin', 'uninstall', id, '--confirm'],
  opencode: (id) => ['plugin', 'remove', id],
  agy: (id) => ['plugin', 'uninstall', id]
}

/**
 * 看外掛資料夾裡有什麼。
 * @param {string} dir
 * @returns {{ skills: Array<{ name: string, description: string, path: string }>, agents: string[], commands: string[], mcp: string[], hookTable: any }}
 */
function inspect(dir) {
  const names = (sub) => {
    try {
      return fs.readdirSync(path.join(dir, sub))
    } catch {
      return []
    }
  }
  const markdown = (sub) => names(sub).filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -3))
  const manifest = manifestOf(dir)
  const inline = manifest.mcpServers && typeof manifest.mcpServers === 'object' ? manifest.mcpServers : null
  // 只有一個 skill 的外掛會直接放 skills/SKILL.md，不再分資料夾
  const skillFiles = ['', ...names('skills')].map((name) => path.join(dir, 'skills', name, 'SKILL.md')).filter((file) => fs.existsSync(file))
  const hookFile = readJson(path.join(dir, 'hooks', 'hooks.json'))
  const file = readJson(path.join(dir, '.mcp.json')) || readJson(path.join(dir, 'mcp_config.json')) || {}
  return {
    skills: skillFiles.map((full) => {
      const meta = skills.parseFrontmatter(fs.readFileSync(full, 'utf8').slice(0, 64 * 1024))
      return { name: meta.name || path.basename(path.dirname(full)), description: meta.description, path: full }
    }),
    agents: markdown('agents'),
    commands: markdown('commands'),
    mcp: Object.keys(inline || file.mcpServers || file),
    hookTable: hookFile?.hooks || manifest.hooks?.hooks || manifest.hooks || null
  }
}

/** @param {string} home @returns {Promise<{ supported: boolean, plugins: Array<Omit<Plugin, 'dir'>> }>} */
async function list(home) {
  rootOf(home) // 不認得的家先擋掉
  if (!Object.hasOwn(LISTERS, home)) return { supported: false, plugins: [] }
  const rows = (await LISTERS[home]()).sort((a, b) => a.name.localeCompare(b.name))
  lastList.set(home, rows)
  return { supported: true, plugins: rows.map(({ dir: _dir, ...row }) => row) }
}

/** 啟用中、有自己資料夾的外掛各帶了什麼 @param {string} home */
async function enabledParts(home) {
  await list(home)
  return (lastList.get(home) || [])
    .filter((row) => row.enabled && row.dir && !row.id.startsWith('plugins/'))
    .map((row) => ({ name: row.name, dir: row.dir, parts: inspect(row.dir) }))
}

/** @param {string} home @param {unknown} id @returns {Promise<Plugin>} */
async function find(home, id) {
  if (!lastList.has(home)) await list(home)
  const row = (lastList.get(home) || []).find((item) => item.id === id)
  if (!row) throw fail('PLUGIN_NOT_FOUND', '找不到這個外掛，請重新整理')
  return row
}

/** @param {string} home @param {string} id */
async function read(home, id) {
  const row = await find(home, id)
  const lines = [row.description || '（沒有說明）']
  if (row.version) lines.push(`版本：${row.version}`)
  if (row.dir && !row.id.startsWith('plugins/')) {
    const parts = inspect(row.dir)
    const section = (title, items) => { if (items.length) lines.push(`## ${title}（${items.length}）`, items.map((item) => `- ${item}`).join('\n')) }
    section('Skills', parts.skills.map((item) => (item.description ? `**${item.name}**：${item.description}` : `**${item.name}**`)))
    section('子代理', parts.agents)
    section('指令', parts.commands.map((name) => `/${name}`))
    section('MCP', parts.mcp)
    if (parts.hookTable) lines.push('## 自動動作（hooks）', '有。會在特定時機自動執行程式。')
  } else if (!row.dir) {
    lines.push(row.origin === '內建' ? '這是 CLI 內建的，沒有另外的資料夾。' : '找不到它的資料夾，看不到裡面有什麼。')
  }
  return { dir: row.dir, path: row.dir || row.id, content: lines.join('\n\n'), truncated: false }
}

/**
 * 只改 `[plugins."<id>"]` 底下的 enabled，其他字（含註解）原封不動；改完重新解析核對。
 * @param {string} raw @param {string} id @param {boolean} enabled
 */
function patchCodex(raw, id, enabled) {
  const lines = raw.split('\n')
  const head = lines.findIndex((line) => line.trim() === `[plugins."${id}"]`)
  if (head < 0) throw fail('PLUGIN_CONFIG_SHAPE', '設定檔的寫法比較特別，沒有改動')
  const next = lines.findIndex((line, i) => i > head && /^\s*\[/.test(line))
  const at = lines.findIndex((line, i) => i > head && (next < 0 || i < next) && /^\s*enabled\s*=/.test(line))
  const eol = lines[head].endsWith('\r') ? '\r' : ''
  const patched = at < 0
    ? lines.toSpliced(head + 1, 0, `enabled = ${enabled}${eol}`)
    : lines.with(at, lines[at].replace(/=\s*(true|false)/, `= ${enabled}`))
  const result = patched.join('\n')
  const expected = toml.parse(raw.replace(/^\uFEFF/, ''))
  expected.plugins[id].enabled = enabled
  if (!isDeepStrictEqual(toml.parse(result.replace(/^\uFEFF/, '')), expected)) {
    throw fail('PLUGIN_CONFIG_SHAPE', '設定檔的寫法比較特別，沒有改動')
  }
  return result
}

/** @param {string} home @param {string} id @param {boolean} enabled */
async function setEnabled(home, id, enabled) {
  const row = await find(home, id)
  if (!row.canToggle || !SPEC_RE.test(id)) throw fail('PLUGIN_READONLY', '這個外掛不能在這裡開關')
  if (home === 'codex') {
    const file = path.join(rootOf('codex'), 'config.toml')
    const patched = patchCodex(fs.readFileSync(file, 'utf8'), id, enabled)
    claudeSettings.backupFile(file, 'codex-plugins')
    claudeSettings.writeTextFile(file, patched)
  } else {
    await cli(home, ['plugin', enabled ? 'enable' : 'disable', id], CHANGE_MS)
  }
  return { id, enabled }
}

/** @param {string} home @param {unknown} rawSpec */
async function install(home, rawSpec) {
  const spec = typeof rawSpec === 'string' ? rawSpec.trim() : ''
  if (!Object.hasOwn(INSTALL_ARGS, home)) throw fail('PLUGIN_HOME_UNKNOWN', '這裡不支援外掛')
  if (!SPEC_RE.test(spec)) throw fail('PLUGIN_BAD_NAME', '名稱格式不對，不能有空白或特殊符號')
  await cli(home, INSTALL_ARGS[home](spec), INSTALL_MS)
  return { spec }
}

/** @param {string} home @param {string} id */
async function remove(home, id) {
  const row = await find(home, id)
  if (!row.canRemove || !REMOVE_ARGS[home] || !SPEC_RE.test(id)) throw fail('PLUGIN_READONLY', '這個外掛不能在這裡移除')
  await cli(home, REMOVE_ARGS[home](id), CHANGE_MS)
  return { id }
}

module.exports = { list, read, setEnabled, install, remove, enabledParts, cli, pickJson }
