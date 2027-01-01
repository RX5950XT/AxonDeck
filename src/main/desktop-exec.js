'use strict'

/**
 * `.desktop` 的 Exec 引號（桌面項目規格）：引號內跳脫 " ` $ \，`%` 要寫兩次，
 * 最後整個字串的反斜線再跳脫一次（規格把它當一般字串值又讀一遍）。
 * 讀回來的那一側在 explorer/open-with-linux.js。
 * @param {string} file 執行檔的絕對路徑
 */
function quoteExec(file) {
  const text = String(file)
  if (/^[\w@+=:,./-]+$/.test(text)) return text
  return `"${text.replace(/["`$\\]/g, '\\$&').replace(/%/g, '%%')}"`.replace(/\\/g, '\\\\')
}

module.exports = { quoteExec }
