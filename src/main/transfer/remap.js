'use strict'

/** 換了電腦，使用者名稱與資料夾位置常常不同：把設定裡寫死的舊路徑換成這台的。 */

const path = require('path')
const fs = require('../raw-fs')
const fsp = fs.promises

/** 裡面會寫到路徑的設定檔 */
const WITH_PATHS = {
  userData: /^(?:[^/]+\.(?:json|ini)|browser-extensions\/extension-state\.json)$/,
  home: /^(?:\.claude\.json|\.claude\/(?:settings|mcp-servers-config|plugins\/[^/]+)\.json|\.codex\/(?:config\.toml|hooks\.json)|\.gemini\/(?:settings|config\/[^/]+|antigravity-cli\/settings)\.json|\.grok\/(?:config|trusted_folders)\.toml|\.config\/opencode\/[^/]+\.json)$/
}
/** 只適合原本那台：風扇曲線、視窗位置、模型放哪一顆硬碟、要另外裝服務的感測器 */
const THIS_PC_ONLY = ['fanControl', 'subtitleWindowBounds', 'hfModelsDir', 'sysmonSensors']

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const isWin = (dir) => /^[a-z]:[\\/]/i.test(dir)

/** 同一個資料夾在設定檔裡的幾種寫法：原樣、斜線、反斜線跳脫過、Git Bash */
function spellings(dir) {
  if (!isWin(dir)) return { native: dir }
  const slash = dir.replace(/\\/g, '/')
  return { native: dir, slash, escaped: dir.replace(/\\/g, '\\\\'), bash: `/${slash[0].toLowerCase()}${slash.slice(2)}` }
}

/**
 * @param {{ home: string, userData: string, documents: string }} from
 * @param {{ home: string, userData: string, documents: string }} to
 * @returns {((text: string) => string) | null} 路徑都一樣就不用換，回 null
 */
function createMapper(from, to) {
  // userData、文件夾都在家目錄裡面：先換長的
  const rules = ['userData', 'documents', 'home']
    .filter((name) => from[name] && to[name] && from[name] !== to[name])
    .sort((a, b) => from[b].length - from[a].length)
    .flatMap((name) => {
      const next = spellings(to[name])
      const crossing = isWin(from[name]) !== isWin(to[name])
      return Object.entries(spellings(from[name])).map(([style, old]) => ({
        // 後面要剛好是分隔：`C:\Users\amy` 不能換到 `C:\Users\amy2`
        find: new RegExp(`${escapeRe(old)}(?![\\w.-])${crossing ? '([^"\'\\s;,]*)' : '()'}`, isWin(from[name]) ? 'gi' : 'g'),
        next: next[style] || next.native,
        // 換了作業系統，後面那段的斜線方向也要換
        tail: (rest) => (crossing ? rest.replace(isWin(to[name]) ? /\//g : /\\+/g, isWin(to[name]) ? '\\' : '/') : rest)
      }))
    })
  if (!rules.length) return null
  return (text) => rules.reduce((value, rule) => value.replace(rule.find, (_all, rest) => rule.next + rule.tail(rest)), text)
}

/** JSON 的字串與欄位名稱都換（`.claude.json` 的專案清單用路徑當欄位名） */
function mapDeep(value, map) {
  if (typeof value === 'string') return map(value)
  if (Array.isArray(value)) return value.map((row) => mapDeep(row, map))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, row]) => [map(key), mapDeep(row, map)]))
  return value
}

const wanted = (root, rel) => Boolean(WITH_PATHS[root]?.test(rel))

/** 看不懂的檔案（格式壞掉）原樣留著 */
async function remapFile(file, rel, root, map) {
  const text = await fsp.readFile(file, 'utf8')
  let next
  if (!file.endsWith('.json')) next = map ? map(text) : text
  else {
    let data
    try { data = JSON.parse(text) } catch { return }
    if (map) data = mapDeep(data, map)
    if (root === 'userData' && rel === 'config.json') for (const key of THIS_PC_ONLY) delete data[key]
    next = JSON.stringify(data, null, 2)
  }
  if (next !== text) await fsp.writeFile(file, next, { mode: 0o600 })
}

const projectName = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-')

/** Claude Code 用「路徑換成橫線」當對話資料夾的名字：家目錄換了，資料夾也要跟著改名才接得回來 */
async function renameClaudeProjects(stage, from, to) {
  const dir = path.join(stage, 'home', '.claude', 'projects')
  const [old, next] = [projectName(from.home), projectName(to.home)]
  if (old === next) return
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    if (name !== old && !name.startsWith(`${old}-`)) continue
    const target = path.join(dir, next + name.slice(old.length))
    if (!fs.existsSync(target)) await fsp.rename(path.join(dir, name), target)
  }
}

module.exports = { createMapper, remapFile, renameClaudeProjects, wanted }
