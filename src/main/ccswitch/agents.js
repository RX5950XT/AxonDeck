'use strict'

/**
 * 各家 AI 的自訂子代理（Main Process）。只管使用者自己放的檔，內建的寫死在各家 CLI 裡、列不出來。
 *
 * | 家 | 位置 | 格式 |
 * |---|---|---|
 * | claude | `~/.claude/agents` | `.md`（frontmatter＋提示詞） |
 * | codex | `~/.codex/agents` | `.toml`（name、description、developer_instructions） |
 * | grok | `~/.grok/agents`（另外也讀 `~/.claude/agents`） | `.md` |
 * | opencode | `~/.config/opencode/agents` | `.md`；沒寫 `mode: subagent` 會變成主代理 |
 * | agy | `~/.gemini/config/agents` | `.md` |
 *
 * 停用＝檔名後面加 `.disabled`。不能學 skills 搬進 `.disabled/`：Claude Code 會往下掃子資料夾，
 * 搬進去照樣載入（2026-12-24 用假家目錄實測；加副檔名則四家都不載入）。
 */

const fs = require('fs')
const path = require('path')
const toml = require('smol-toml')
const claudeSettings = require('./claude-settings')
const skills = require('./skills')
const { fail } = require('../user-error')

const MAX_AGENTS = 200
/** 子資料夾最多往下看幾層（Claude Code、OpenCode 可以分資料夾放） */
const MAX_DEPTH = 3
const MAX_BYTES = 256 * 1024
const OFF = '.disabled'
/** 新增時的名稱：各家都收的交集（小寫英數與 -） */
const NEW_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
/** 既有檔案路徑的每一段：不能以 . 開頭（擋掉 `..`），也不能有路徑或磁碟符號 */
const SEGMENT_RE = /^[^.\\/:*?"<>|][^\\/:*?"<>|]{0,99}$/

/** @type {((file: string) => Promise<void>) | null} main 注入的「丟進資源回收筒」 */
let trashItem = null

function configure(options = {}) {
  if (typeof options.trashItem === 'function') trashItem = options.trashItem
}

/**
 * @param {string} homeId
 * @returns {{ dir: string, ext: string } | null} 不支援子代理的家（.agents 共用資料夾）回 null
 */
function locate(homeId) {
  const home = skills.homes().find((row) => row.id === homeId)
  if (!home) throw fail('AGENT_HOME_UNKNOWN', '不支援這個 AI 家目錄')
  if (home.id === 'agents') return null
  return { dir: path.join(path.dirname(home.dir), 'agents'), ext: home.id === 'codex' ? '.toml' : '.md' }
}

/** @param {string} homeId */
function mustLocate(homeId) {
  const place = locate(homeId)
  if (!place) throw fail('AGENT_HOME_UNKNOWN', '這裡不支援子代理')
  return place
}

/**
 * @param {string} homeId
 * @param {unknown} id 相對路徑去掉副檔名（`reviewer`、`team/reviewer`）
 * @returns {{ live: string, parked: string, full: string, enabled: boolean }}
 */
function find(homeId, id) {
  const { dir, ext } = mustLocate(homeId)
  const parts = typeof id === 'string' ? id.split('/') : []
  if (!parts.length || parts.length > MAX_DEPTH || !parts.every((part) => SEGMENT_RE.test(part))) {
    throw fail('AGENT_BAD_NAME', '這個子代理名稱不能用')
  }
  const live = path.join(dir, ...parts) + ext
  const parked = live + OFF
  const enabled = fs.existsSync(live)
  if (!enabled && !fs.existsSync(parked)) throw fail('AGENT_NOT_FOUND', '找不到這個子代理')
  return { live, parked, full: enabled ? live : parked, enabled }
}

/**
 * @param {string} text
 * @param {string} ext
 * @returns {{ name: string, description: string }}
 */
function describe(text, ext) {
  if (ext !== '.toml') return skills.parseFrontmatter(text)
  try {
    const data = toml.parse(text)
    return { name: String(data.name || ''), description: String(data.description || '').slice(0, 200) }
  } catch {
    return { name: '', description: '（格式有誤，CLI 可能讀不到）' }
  }
}

/** @param {string} dir @param {string} ext @returns {string[]} 相對路徑（用 `/`），含停用的 */
function scan(dir, ext) {
  const found = []
  const walk = (sub, depth) => {
    let entries = []
    try {
      entries = fs.readdirSync(path.join(dir, sub), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= MAX_AGENTS) return
      if (!SEGMENT_RE.test(entry.name)) continue
      const rel = sub ? `${sub}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) walk(rel, depth + 1)
      } else if (rel.endsWith(ext) || rel.endsWith(ext + OFF)) {
        found.push(rel)
      }
    }
  }
  walk('', 1)
  return found
}

/**
 * @param {string} homeId
 * @returns {{ supported: boolean, dir: string, exists: boolean, agents: Array<{ id: string, name: string, description: string, enabled: boolean }> }}
 */
function list(homeId) {
  const place = locate(homeId)
  if (!place) return { supported: false, dir: '', exists: false, agents: [] }
  const { dir, ext } = place
  const agents = scan(dir, ext).map((rel) => {
    const enabled = rel.endsWith(ext)
    const id = rel.slice(0, -(enabled ? ext : ext + OFF).length)
    let meta = { name: '', description: '' }
    try {
      meta = describe(fs.readFileSync(path.join(dir, rel), 'utf8').slice(0, MAX_BYTES), ext)
    } catch {
      meta = { name: '', description: '（讀不到這個檔案）' }
    }
    return { id, name: meta.name || id, description: meta.description, enabled }
  })
  agents.sort((a, b) => a.name.localeCompare(b.name))
  return { supported: true, dir, exists: fs.existsSync(dir), agents }
}

/**
 * @param {string} homeId
 * @param {string} id
 * @returns {{ dir: string, path: string, content: string, truncated: boolean }}
 */
function read(homeId, id) {
  const { full } = find(homeId, id)
  const raw = fs.readFileSync(full)
  return {
    dir: path.dirname(full),
    path: full,
    content: raw.subarray(0, MAX_BYTES).toString('utf8').replace(/^\uFEFF/, ''),
    truncated: raw.length > MAX_BYTES
  }
}

/** @param {unknown} value @returns {string} */
function asText(value) {
  const text = typeof value === 'string' ? value : ''
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw fail('AGENT_TOO_LARGE', '內容太長，存不下')
  return text
}

/**
 * 依各家格式組出一個新的子代理檔。
 * @param {string} homeId
 * @param {{ name?: unknown, description?: unknown, prompt?: unknown }} req
 * @returns {{ id: string }}
 */
function create(homeId, req) {
  const { dir, ext } = mustLocate(homeId)
  const name = typeof req?.name === 'string' ? req.name.trim() : ''
  if (!NEW_NAME_RE.test(name)) throw fail('AGENT_BAD_NAME', '名稱只能用小寫英文、數字和 -')
  const description = asText(req.description).replace(/\s+/g, ' ').trim()
  const prompt = asText(req.prompt).trim()
  if (!description) throw fail('AGENT_NO_DESCRIPTION', '要寫「什麼時候用它」，AI 靠這句決定要不要找它')
  if (!prompt) throw fail('AGENT_NO_PROMPT', '要寫它該怎麼做事')
  if (list(homeId).agents.some((row) => row.id === name || row.name === name)) {
    throw fail('AGENT_CONFLICT', `已經有「${name}」了，換個名稱`)
  }
  const mode = homeId === 'opencode' ? 'mode: subagent\n' : ''
  // JSON 字串就是合法的 YAML 雙引號字串，冒號、引號、# 都不用另外處理
  const content = ext === '.toml'
    ? toml.stringify({ name, description, developer_instructions: prompt })
    : `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${mode}---\n\n${prompt}\n`
  claudeSettings.writeTextFile(path.join(dir, name + ext), content)
  return { id: name }
}

/**
 * 整份覆寫既有的檔（tools、model 等欄位由使用者自己改），舊版先備份。
 * @param {string} homeId
 * @param {string} id
 * @param {unknown} rawContent
 */
function update(homeId, id, rawContent) {
  const { full } = find(homeId, id)
  const content = asText(rawContent)
  if (!content.trim()) throw fail('AGENT_EMPTY', '內容是空的，沒有存檔')
  if (homeId === 'codex') {
    try {
      toml.parse(content)
    } catch (error) {
      throw fail('AGENT_PARSE_FAILED', `格式有誤，沒有存檔：${String(error?.message || error).split('\n')[0]}`)
    }
  } else if (!/^\uFEFF?---\r?\n[\s\S]*?\n---/.test(content)) {
    throw fail('AGENT_PARSE_FAILED', '開頭要有兩行 --- 包住的設定，沒有存檔')
  }
  claudeSettings.backupFile(full, `agent-${homeId}-${id.replace(/\//g, '_')}`)
  claudeSettings.writeTextFile(full, content)
  return { id }
}

/** @param {string} homeId @param {string} id @param {boolean} enabled */
function setEnabled(homeId, id, enabled) {
  const file = find(homeId, id)
  if (file.enabled === enabled) return { id, enabled }
  const to = enabled ? file.live : file.parked
  if (fs.existsSync(to)) throw fail('AGENT_CONFLICT', '已經有同名的檔案，沒有切換')
  fs.renameSync(file.full, to)
  return { id, enabled }
}

/** 丟進資源回收筒，不直接刪 @param {string} homeId @param {string} id */
async function remove(homeId, id) {
  const { full } = find(homeId, id)
  if (!trashItem) throw fail('AGENT_TRASH_UNAVAILABLE', '現在不能刪除')
  await trashItem(full)
  return { id }
}

module.exports = { configure, list, read, create, update, setEnabled, remove }
