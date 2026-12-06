'use strict'

/**
 * 替還沒設狀態列的 CLI 裝上 AxonDeck 的狀態列（`axondeck-claude-hook.exe statusline`，見 probe 的 statusline.rs）。
 *
 * - 只補沒有的：使用者自己設過的一律不動。
 * - 每家只決定一次（記在 `<userData>/claude-hook/statusline.json`）：之後使用者自己拿掉，下次啟動不會再塞回去。
 * - CLI 沒裝（設定檔不存在）就跳過、不記，等裝了下次啟動再補。
 *
 * | CLI | 設定檔 | 鍵 |
 * |---|---|---|
 * | Claude Code | `~/.claude/settings.json` | `statusLine` |
 * | Antigravity | `$AGY_HOME`／`~/.gemini/antigravity-cli/settings.json` | `statusLine` |
 * | Grok | `$GROK_HOME`／`~/.grok/config.toml` | `[ui.status_line]` |
 */

const fs = require('node:fs')
const path = require('node:path')
const toml = require('smol-toml')
const claudeSettings = require('../ccswitch/claude-settings')

const CLIS = Object.freeze(['claude', 'agy', 'grok'])

/**
 * 不加引號才能在 bash／cmd／PowerShell 都跑（PowerShell 不認 `"x.exe" arg`）；路徑有空白才加。
 * @param {string} exe
 * @returns {string} 空字串＝路徑不能用
 */
function statusCommand(exe) {
  const file = String(exe || '').replace(/\\/g, '/')
  if (!file || /["\r\n]/.test(file)) return ''
  return /\s/.test(file) ? `"${file}" statusline` : `${file} statusline`
}

function envDir(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @returns {Record<'claude'|'agy'|'grok', string>} */
function configFiles() {
  const home = claudeSettings.homeDir()
  return {
    claude: claudeSettings.settingsPath(),
    agy: path.join(envDir(process.env.AGY_HOME) || path.join(home, '.gemini', 'antigravity-cli'), 'settings.json'),
    grok: path.join(envDir(process.env.GROK_HOME) || path.join(home, '.grok'), 'config.toml')
  }
}

function backup(file, tag, ext) {
  const dir = claudeSettings.backupDir()
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  fs.copyFileSync(file, path.join(dir, `${tag}-${stamp}${ext}`))
}

/**
 * @param {string} file
 * @param {string} command
 * @param {string} tag
 * @returns {'installed'|'kept'}
 */
function applyJson(file, command, tag) {
  const settings = claudeSettings.readJsonFile(file)
  if (settings.statusLine != null) return 'kept'
  backup(file, tag, '.json')
  claudeSettings.writeJsonFile(file, { ...settings, statusLine: { type: 'command', command } })
  return 'installed'
}

/**
 * 純函式：回加好的 TOML 文字；已經有 status_line 回 null。接上去解析不過（例如 `ui` 是行內表格）就拋。
 * @param {string} raw
 * @param {string} command
 * @returns {string | null}
 */
function appendGrokStatusLine(raw, command) {
  const text = String(raw).replace(/^﻿/, '')
  const ui = text.trim() ? toml.parse(text).ui : undefined
  if (ui && typeof ui === 'object' && ui.status_line != null) return null
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const sep = !text || text.endsWith('\n') ? '' : eol
  const next = `${text}${sep}${eol}[ui.status_line]${eol}type = "command"${eol}command = ${JSON.stringify(command)}${eol}`
  const check = toml.parse(next)
  if (check.ui?.status_line?.command !== command) throw new Error('GROK_TOML_CHECK')
  return next
}

/**
 * @param {string} file
 * @param {string} command
 * @returns {'installed'|'kept'}
 */
function applyGrok(file, command) {
  const next = appendGrokStatusLine(fs.readFileSync(file, 'utf8'), command)
  if (next == null) return 'kept'
  backup(file, 'grok-config', '.toml')
  const tmp = `${file}.axondeck-tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, next, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
  return 'installed'
}

function readMarker(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

/**
 * @param {string} exe 複製到 userData 的 `axondeck-claude-hook.exe`
 * @param {string} markerFile
 * @returns {Record<string, string>} 每家的結果（installed／kept／missing／done／錯誤碼），給 log 用
 */
function install(exe, markerFile) {
  const command = statusCommand(exe)
  if (!command) return { all: 'BAD_COMMAND' }
  const marker = readMarker(markerFile)
  const files = configFiles()
  const results = {}
  for (const cli of CLIS) {
    if (marker[cli]) { results[cli] = 'done'; continue }
    // Claude 的 settings.json 由 hooks 那步建好；另外兩家沒裝就不替人新建
    if (!fs.existsSync(files[cli])) { results[cli] = 'missing'; continue }
    try {
      results[cli] = cli === 'grok' ? applyGrok(files[cli], command) : applyJson(files[cli], command, `${cli}-settings`)
      marker[cli] = results[cli]
    } catch (error) {
      results[cli] = error.code || error.message || 'FAILED'
    }
  }
  try {
    fs.writeFileSync(markerFile, `${JSON.stringify(marker)}\n`, 'utf8')
  } catch (error) {
    results.marker = error.code || 'MARKER_WRITE'
  }
  return results
}

module.exports = { statusCommand, appendGrokStatusLine, install }
