'use strict'

/**
 * 各家 AI 的 skills 與全域記憶檔（Main Process）。
 *
 * Skills 就是 `<home>/skills/<name>/SKILL.md`（名字與描述讀 frontmatter）。
 * `~/.claude/skills` 通常是指到 `~/.agents/skills` 的連結，兩邊看到同一份——
 * 讀的時候解開連結，UI 標「共用」才不會以為有兩份。
 *
 * 各家另外也讀 `~/.agents/skills`（2026-12-24 用假家目錄實測）：Codex（同名兩份都列）、
 * Grok／OpenCode／Antigravity（同名以自家資料夾為準）；Claude Code 不讀。
 *
 * 停用＝把目錄搬進 `skills/.disabled/<name>`（各家 CLI 認不到就等於關掉，
 * 要用再搬回來；直接刪掉的話設定就找不回來了）。搬移只允許在解開後的
 * skills 目錄裡發生，名字卡死字元集，跨出目錄一律拒絕。
 *
 * 記憶檔（讀＋改）：
 * | 家 | 檔案 |
 * |---|---|
 * | claude | `CLAUDE.md` |
 * | codex | `AGENTS.md` |
 * | grok | `AGENTS.md` |
 * | opencode | `AGENTS.md` |
 * | agy | `~/.gemini/AGENTS.md` |
 *
 * 同一個切換列也放各家的設定檔（claude `settings.json`、codex／grok `config.toml`、
 * opencode `opencode.json`）。存檔前先解析，格式壞了就不寫，免得 CLI 整個起不來。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const toml = require('smol-toml')
const claudeSettings = require('./claude-settings')
const { fail } = require('../user-error')

/** SKILL.md 只讀開頭這麼多（frontmatter 一定在最前面） */
const SKILL_HEAD_BYTES = 64 * 1024
/** 掃幾個 skill 就停（plugin 農場動輒上百個） */
const MAX_SKILLS = 200
/** 記憶檔上限 */
const MAX_MEMORY_BYTES = 256 * 1024
/** 規則檔與設定檔每個檔留最近幾份舊版（使用者指定） */
const MAX_BACKUPS = 3
/** 各家的全域規則檔（可以互相同步的那一種） */
const RULE_FILES = ['CLAUDE.md', 'AGENTS.md']
/** skill 目錄名／記憶檔名允許的字元 */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/

/** @type {string} */
let homeOverride = ''
/** Electron 的 `shell.trashItem`，由 main 傳進來 @type {((file: string) => Promise<void>) | null} */
let trashItem = null

function configure(options = {}) {
  if (options && typeof options.homeDir === 'string') homeOverride = options.homeDir
  if (options && typeof options.trashItem === 'function') trashItem = options.trashItem
}

/** @returns {string} */
function baseHome() {
  return homeOverride || os.homedir()
}

/**
 * @param {string | undefined} value
 * @param {string} fallback
 * @returns {string}
 */
function envHome(value, fallback) {
  const dir = typeof value === 'string' ? value.trim() : ''
  return dir || path.join(baseHome(), fallback)
}

/**
 * @returns {Array<{ id: string, label: string, dir: string, memory: string[] }>}
 */
function homes() {
  const claude = envHome(process.env.CLAUDE_CONFIG_DIR ? String(process.env.CLAUDE_CONFIG_DIR).split(',')[0] : '', '.claude')
  return [
    { id: 'claude', label: 'Claude Code', dir: path.join(claude, 'skills'), memory: ['CLAUDE.md', 'settings.json'] },
    { id: 'codex', label: 'Codex', dir: path.join(envHome(process.env.CODEX_HOME, '.codex'), 'skills'), memory: ['AGENTS.md', 'config.toml'] },
    { id: 'grok', label: 'Grok', dir: path.join(envHome(process.env.GROK_HOME, '.grok'), 'skills'), memory: ['AGENTS.md', 'config.toml'] },
    { id: 'opencode', label: 'OpenCode', dir: path.join(baseHome(), '.config', 'opencode', 'skills'), memory: ['AGENTS.md', 'opencode.json'] },
    // 記憶檔從 `~/.gemini` 算起（AGENTS.md 在根目錄，CLI 設定在 antigravity-cli/ 底下）
    { id: 'agy', label: 'Antigravity', dir: path.join(baseHome(), '.gemini', 'config', 'skills'), memory: ['AGENTS.md', 'antigravity-cli/settings.json', 'config/mcp_config.json'] },
    { id: 'agents', label: '.agents（共用）', dir: path.join(baseHome(), '.agents', 'skills'), memory: [] }
  ]
}

/**
 * @param {unknown} id
 * @returns {{ id: string, label: string, dir: string, memory: string[] }}
 */
function assertHome(id) {
  const home = homes().find((row) => row.id === id)
  if (!home) {
    const error = new Error('SKILL_HOME_UNKNOWN')
    error.code = 'SKILL_HOME_UNKNOWN'
    error.userMessage = '不支援這個 AI 家目錄'
    throw error
  }
  return home
}

/**
 * 記憶檔的家目錄（跟 skills 目錄不一定同一層：opencode 的記憶在 config 根目錄）。
 * @param {{ id: string, dir: string }} home
 * @returns {string}
 */
function memoryDir(home) {
  if (home.id === 'opencode') return path.dirname(home.dir)
  if (home.id === 'agents') return home.dir
  if (home.id === 'agy') return path.dirname(path.dirname(home.dir))
  return path.dirname(home.dir)
}

/**
 * @param {string} dir
 * @returns {string | null} 解開連結後的真實目錄；不存在回 null
 */
function realDir(dir) {
  try {
    const stat = fs.statSync(dir)
    if (!stat.isDirectory()) return null
    return fs.realpathSync.native(dir)
  } catch {
    return null
  }
}

/** @param {string} dir @returns {boolean} symlink 或 Windows 的 junction */
function isLink(dir) {
  try {
    return fs.lstatSync(dir).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 最小 frontmatter 解析：只要開頭 `---` 區塊裡的 `name:`／`description:`。
 * @param {string} text
 * @returns {{ name: string, description: string }}
 */
function parseFrontmatter(text) {
  const out = { name: '', description: '' }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
  if (!text.startsWith('---')) return out
  const end = text.indexOf('\n---', 3)
  if (end < 0) return out
  const lines = text.slice(3, end).split('\n')
  for (const [i, line] of lines.entries()) {
    const match = line.match(/^\s*(name|description)\s*:\s*(.*)\s*$/)
    if (!match) continue
    let value = match[2].trim()
    // `description: >-` 這種寫法，內容在下面縮排的那幾行
    if (/^[>|][+-]?$/.test(value)) {
      const rest = lines.slice(i + 1)
      const stop = rest.findIndex((row) => /^\S/.test(row))
      value = (stop < 0 ? rest : rest.slice(0, stop)).map((row) => row.trim()).filter(Boolean).join(' ')
    }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      const quoted = value
      value = value.slice(1, -1)
      try {
        if (quoted.startsWith('"')) value = String(JSON.parse(quoted)) // 還原 \" 這類跳脫
      } catch {
        // 不是 JSON 相容的寫法就照原樣去引號
      }
    }
    out[match[1]] = value.slice(0, 200)
  }
  return out
}

/**
 * @param {string} dir skills 目錄（已解開）
 * @param {string} name
 * @param {boolean} enabled
 * @returns {{ id: string, name: string, description: string, enabled: boolean, linked: boolean } | null} id＝資料夾名稱（開關認這個），name＝顯示名稱，linked＝只是連到別處的捷徑
 */
function readSkill(dir, name, enabled) {
  if (!SKILL_NAME_RE.test(name)) return null
  const file = path.join(dir, enabled ? name : '.disabled', enabled ? '' : name, 'SKILL.md')
  let head = ''
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(Math.min(SKILL_HEAD_BYTES, fs.fstatSync(fd).size))
      fs.readSync(fd, buf, 0, buf.length, 0)
      head = buf.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch (error) {
    // 沒有 SKILL.md 就不是 skill（例：Claude 放雲端同步的 `synced/`），列出來還能被「停用」整包搬走
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null
    return { id: name, name, description: '', enabled, linked: false }
  }
  const meta = parseFrontmatter(head)
  return { id: name, name: meta.name || name, description: meta.description || '', enabled, linked: isLink(path.dirname(file)) }
}

/**
 * @param {string} rawHome
 * @returns {{ dir: string, sharedWith: string[], skills: Array<{ id: string, name: string, description: string, enabled: boolean }> }}
 */
function list(rawHome) {
  const home = assertHome(rawHome)
  const dir = realDir(home.dir)
  const sharedWith = homes()
    .filter((row) => row.id !== home.id && realDir(row.dir) && realDir(row.dir) === dir)
    .map((row) => row.label)
  if (!dir) return { dir: home.dir, sharedWith, skills: [] }
  /** @type {Array<{ id: string, name: string, description: string, enabled: boolean }>} */
  const skills = []
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return { dir, sharedWith, skills }
  }
  for (const name of names) {
    if (skills.length >= MAX_SKILLS) break
    if (name.startsWith('.')) continue
    const row = readSkill(dir, name, true)
    if (row) skills.push(row)
  }
  const disabledDir = path.join(dir, '.disabled')
  if (realDir(disabledDir)) {
    let disabled = []
    try {
      disabled = fs.readdirSync(disabledDir)
    } catch {
      disabled = []
    }
    for (const name of disabled) {
      if (skills.length >= MAX_SKILLS) break
      if (name.startsWith('.')) continue
      const row = readSkill(dir, name, false)
      if (row) skills.push(row)
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name))
  return { dir, sharedWith, skills }
}

/**
 * 一份 SKILL.md 的內容（只讀）。停用的在 `.disabled/` 底下，兩邊都找。
 * @param {string} rawHome
 * @param {string} rawName 資料夾名稱
 * @returns {{ dir: string, path: string, content: string, truncated: boolean }}
 */
function read(rawHome, rawName) {
  const home = assertHome(rawHome)
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!SKILL_NAME_RE.test(name)) throw fail('SKILL_BAD_NAME', '這個 skill 名稱不能用')
  const root = realDir(home.dir)
  if (!root) throw fail('SKILL_HOME_MISSING', '找不到這個 skills 資料夾')
  const dir = [path.join(root, name), path.join(root, '.disabled', name)].find((item) => realDir(item))
  if (!dir) throw fail('SKILL_NOT_FOUND', '找不到這個 skill')
  const full = path.join(dir, 'SKILL.md')
  let raw = null
  try {
    raw = fs.readFileSync(full)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw fail('SKILL_FILE_MISSING', '這個資料夾裡沒有 SKILL.md')
    throw fail('SKILL_READ_FAILED', '讀取 SKILL.md 失敗')
  }
  return {
    dir,
    path: full,
    content: raw.subarray(0, MAX_MEMORY_BYTES).toString('utf8').replace(/^\uFEFF/, ''),
    truncated: raw.length > MAX_MEMORY_BYTES
  }
}

/**
 * 停用／啟用＝目錄在 `skills/<name>` 與 `skills/.disabled/<name>` 之間搬移。
 * @param {string} rawHome
 * @param {string} rawName
 * @param {boolean} enabled
 * @returns {{ name: string, enabled: boolean }}
 */
function setEnabled(rawHome, rawName, enabled) {
  const home = assertHome(rawHome)
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!SKILL_NAME_RE.test(name)) throw fail('SKILL_BAD_NAME', '這個 skill 名稱不能用')
  const dir = realDir(home.dir)
  if (!dir) throw fail('SKILL_HOME_MISSING', '找不到這個 skills 資料夾')
  const live = path.join(dir, name)
  const parked = path.join(dir, '.disabled', name)
  const from = enabled ? parked : live
  const to = enabled ? live : parked
  let stat = null
  try {
    stat = fs.statSync(from)
  } catch {
    stat = null
  }
  if (!stat || !stat.isDirectory()) throw fail('SKILL_NOT_FOUND', '找不到這個 skill')
  if (fs.existsSync(to)) throw fail('SKILL_CONFLICT', '目標位置已經有同名 skill')
  if (!enabled) fs.mkdirSync(path.join(dir, '.disabled'), { recursive: true })
  fs.renameSync(from, to)
  return { name, enabled }
}

/** 各家 skills 資料夾裡，解開後指向 target 的捷徑 @param {string} target @returns {string[]} */
function linksTo(target) {
  return homes().flatMap((home) => [home.dir, path.join(home.dir, '.disabled')]).flatMap((dir) => {
    try {
      return fs.readdirSync(dir).map((name) => path.join(dir, name)).filter((full) => isLink(full) && realDir(full) === target)
    } catch {
      return [] // 這家沒有這個資料夾
    }
  })
}

/**
 * 刪除。捷徑只拿掉捷徑，本尊不動；本尊丟資源回收筒，並清掉各家指向它的捷徑（留著會變成壞連結）。
 * @param {string} rawHome
 * @param {string} rawName 資料夾名稱
 * @param {boolean} enabled 啟用中與停用的可能同名，要講清楚刪哪一個
 * @returns {Promise<{ name: string, linked: boolean }>} linked＝只拿掉捷徑
 */
async function remove(rawHome, rawName, enabled) {
  const home = assertHome(rawHome)
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!SKILL_NAME_RE.test(name)) throw fail('SKILL_BAD_NAME', '這個 skill 名稱不能用')
  const root = realDir(home.dir)
  if (!root) throw fail('SKILL_HOME_MISSING', '找不到這個 skills 資料夾')
  const full = enabled ? path.join(root, name) : path.join(root, '.disabled', name)
  const target = realDir(full)
  if (!target || !readSkill(root, name, enabled)) throw fail('SKILL_NOT_FOUND', '找不到這個 skill')
  if (isLink(full)) {
    fs.unlinkSync(full)
    return { name, linked: true }
  }
  if (!trashItem) throw fail('SKILL_TRASH_FAILED', '現在不能刪除')
  const links = linksTo(target)
  try {
    await trashItem(full)
  } catch {
    throw fail('SKILL_TRASH_FAILED', '丟不進資源回收筒（可能有檔案正在使用），沒有刪除')
  }
  for (const link of links) fs.unlinkSync(link)
  return { name, linked: false }
}

/**
 * @param {string} rawHome
 * @returns {Array<{ file: string, path: string, exists: boolean }>}
 */
function memoryFiles(rawHome) {
  const home = assertHome(rawHome)
  const dir = memoryDir(home)
  return home.memory.map((file) => {
    const full = path.join(dir, file)
    let exists = false
    try {
      exists = fs.statSync(full).isFile()
    } catch {
      exists = false
    }
    return { file, path: full, exists }
  })
}

/**
 * @param {string} rawHome
 * @param {string} rawFile
 * @returns {{ path: string, exists: boolean, content: string }}
 */
function readMemory(rawHome, rawFile) {
  const home = assertHome(rawHome)
  if (!home.memory.includes(rawFile)) throw fail('MEMORY_FILE_UNKNOWN', '這個記憶檔不在管理清單裡')
  const full = path.join(memoryDir(home), rawFile)
  let stat = null
  try {
    stat = fs.statSync(full)
  } catch (error) {
    if (error && error.code === 'ENOENT') return { path: full, exists: false, content: '' }
    throw fail('MEMORY_READ_FAILED', `讀取 ${rawFile} 失敗`)
  }
  if (!stat.isFile()) throw fail('MEMORY_READ_FAILED', `讀取 ${rawFile} 失敗`)
  if (stat.size > MAX_MEMORY_BYTES) throw fail('MEMORY_TOO_LARGE', `${rawFile} 太大，請用編輯器開`)
  try {
    return { path: full, exists: true, content: fs.readFileSync(full, 'utf8') }
  } catch {
    throw fail('MEMORY_READ_FAILED', `讀取 ${rawFile} 失敗`)
  }
}

/**
 * 設定檔存之前先解析一次；記憶檔（.md）不檢查。
 * @param {string} file
 * @param {string} content
 */
function assertParses(file, content) {
  try {
    if (file.endsWith('.json')) JSON.parse(content)
    else if (file.endsWith('.toml')) toml.parse(content)
  } catch (error) {
    throw fail('CONFIG_PARSE_FAILED', `${file} 格式有誤，沒有存檔：${String(error?.message || error).split('\n')[0]}`)
  }
}

/**
 * @param {string} rawHome
 * @param {string} rawFile
 * @param {unknown} rawContent
 * @returns {{ path: string }}
 */
function writeMemory(rawHome, rawFile, rawContent) {
  const home = assertHome(rawHome)
  if (!home.memory.includes(rawFile)) throw fail('MEMORY_FILE_UNKNOWN', '這個記憶檔不在管理清單裡')
  if (typeof rawContent !== 'string') throw fail('MEMORY_BAD_CONTENT', '記憶檔內容必須是文字')
  if (Buffer.byteLength(rawContent, 'utf8') > MAX_MEMORY_BYTES) {
    throw fail('MEMORY_TOO_LARGE', `${rawFile} 太大，請用編輯器存`)
  }
  assertParses(rawFile, rawContent)
  const dir = memoryDir(home)
  const full = path.join(dir, rawFile)
  if (fs.existsSync(full)) {
    const backupRoot = claudeSettings.backupDir()
    fs.mkdirSync(backupRoot, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    // agy 的檔名帶子資料夾，備份檔名要攤平
    const tag = `memory-${home.id}-${rawFile.replace(/\//g, '_')}-`
    fs.copyFileSync(full, path.join(backupRoot, `${tag}${stamp}${path.extname(rawFile)}`))
    try {
      const names = fs.readdirSync(backupRoot)
        .filter((name) => name.startsWith(tag)).sort()
      for (const name of names.slice(0, Math.max(0, names.length - MAX_BACKUPS))) {
        try {
          fs.unlinkSync(path.join(backupRoot, name))
        } catch {
          // 刪不掉就算了
        }
      }
    } catch {
      // 備份目錄讀不到不擋寫入
    }
  }
  writeText(full, rawContent)
  return { path: full }
}

/**
 * 存這一家的規則檔，再整份寫到其他家（檔名各家自己的：Claude 是 CLAUDE.md，其餘 AGENTS.md）。
 * 每一份舊的都由 writeMemory 先備份；一家寫失敗不影響其他家。
 * @param {string} rawHome @param {string} rawFile @param {unknown} content
 * @returns {{ synced: string[], same: string[], missing: string[], failed: string[] }} 各家的顯示名稱
 */
function syncRules(rawHome, rawFile, content) {
  const source = assertHome(rawHome)
  if (!RULE_FILES.includes(rawFile)) throw fail('MEMORY_FILE_UNKNOWN', '只有規則檔可以同步')
  if (typeof content !== 'string' || !content.trim()) throw fail('MEMORY_EMPTY', '內容是空的，沒有同步')
  if (!hasContent(source, rawFile, content)) writeMemory(source.id, rawFile, content)
  const result = { synced: [], same: [], missing: [], failed: [] }
  for (const home of homes()) {
    const file = home.memory.find((name) => RULE_FILES.includes(name))
    if (!file || home.id === source.id) continue
    try {
      if (!realDir(memoryDir(home))) result.missing.push(home.label)
      else if (hasContent(home, file, content)) result.same.push(home.label)
      else {
        writeMemory(home.id, file, content)
        result.synced.push(home.label)
      }
    } catch {
      result.failed.push(home.label)
    }
  }
  return result
}

/** 舊版放哪裡；還沒備份過也先建好，按鈕才打得開 @returns {string} */
function memoryBackupDir() {
  const dir = claudeSettings.backupDir()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** @param {{ id: string, dir: string }} home @param {string} file @param {string} content @returns {boolean} 檔案內容已經一樣 */
function hasContent(home, file, content) {
  try {
    return fs.readFileSync(path.join(memoryDir(home), file), 'utf8') === content
  } catch {
    return false
  }
}

/** 先寫暫存檔再換名，中途失敗不會留下半份 @param {string} full @param {string} content */
function writeText(full, content) {
  fs.mkdirSync(path.dirname(full), { recursive: true })
  const tmp = `${full}.axondeck-tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, content, 'utf8')
  try {
    fs.renameSync(tmp, full)
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}

module.exports = {
  configure,
  homes,
  parseFrontmatter,
  list,
  read,
  setEnabled,
  remove,
  memoryFiles,
  readMemory,
  writeMemory,
  syncRules,
  memoryBackupDir,
  writeText
}
