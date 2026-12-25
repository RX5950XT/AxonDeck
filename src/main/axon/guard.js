'use strict'

/**
 * 免核准模式（比照 Claude Code bypass）：日常刪檔、改檔、跑指令、關一般程式、呼叫 MCP 一律直接做，不跳核准打擾。
 * 只守最後一道極端防線：格式化／清空整顆磁碟或根目錄、關機重開機、MCP 付款。
 */

const HEAD = '(?:^|[;&|{(\\n"\'`]|/c\\s|\\bsudo\\s|\\bxargs\\s)\\s*'
/** 刪整個磁碟根目錄（C:\、/）或整個家目錄（~、$HOME、%USERPROFILE%） */
const WIPE_ROOT_RE = new RegExp(
  `${HEAD}(?:rm|ri|rd|rmdir|del|erase|remove-item)(?:\\.exe)?\\b[^;&|\\n]*?(?:\\s["']?(?:[a-z]:[\\\\/]\\*?|\\/\\*?|~[\\\\/]?|\\$home|%userprofile%)[\\\\/]?["']?(?=\\s|$|[;&|]))`,
  'i'
)

const SHELL_RULES = [
  ['disk', /\b(?:format-volume|clear-disk|remove-partition|diskpart)\b/i],
  ['disk', /\bformat(?:\.com)?\s+[a-z]:/i],
  ['disk', WIPE_ROOT_RE],
  ['power', /\b(?:stop-computer|restart-computer|logoff)\b/i],
  ['power', new RegExp(`${HEAD}shutdown(?:\\.exe)?\\s`, 'i')]
]

const MCP_PAY_RE = /(?:^|_)(?:pay|payment|purchase|buy|checkout|subscribe|transfer)(?:_|$)/

const LABELS = Object.freeze({
  disk: '會清空或格式化整顆磁碟／根目錄',
  power: '會關機、重開機或登出電腦',
  pay: '會花錢'
})

/** @param {string} text @returns {keyof typeof LABELS | null} */
function checkShell(text) {
  const raw = String(text || '')
  const hit = SHELL_RULES.find(([, rule]) => rule.test(raw))
  return hit ? hit[0] : null
}

/**
 * @param {string} name `mcp__<伺服器>__<工具>`
 * @param {{ readOnlyHint?: boolean }} [hints] 伺服器自己標的
 */
function checkMcp(name, hints = {}) {
  if (hints.readOnlyHint === true) return null
  const tool = String(name).split('__').slice(2).join('_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()
  return MCP_PAY_RE.test(tool) ? 'pay' : null
}

module.exports = { LABELS, checkShell, checkMcp }
