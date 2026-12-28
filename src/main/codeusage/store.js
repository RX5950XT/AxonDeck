'use strict'

/**
 * `code-usage.json` 的讀寫（只在用量統計的執行緒裡用，見 worker.js）。
 *
 * 不用 electron-store：它每次 `get` 都整份重讀重解析（這個檔 4MB 起跳），而且在執行緒裡載不起來。
 * 檔案格式一樣，舊檔直接接著用。
 */

const fs = require('fs')

/**
 * @param {string} file
 * @param {(backup: string) => void} [onCorrupt] 檔案壞掉、已另存成 `backup`
 */
function openJsonStore(file, onCorrupt) {
  let data = {}
  /** 上次讀寫時的檔案版本：預覽版會跟安裝版共用這份檔，被別人改過就重讀 */
  let version = ''

  const versionOf = () => {
    try {
      const stat = fs.statSync(file)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return ''
    }
  }

  /** 讀到最新一份；每個操作開頭叫一次，之後的 `get` 都是同一份 */
  function reload() {
    const now = versionOf()
    if (now && now === version) return
    if (!now) {
      data = {}
      version = ''
      return
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      version = now
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      const backup = `${file}.corrupt-${Date.now()}`
      // 備份不成就不往下走：之後會用空內容蓋掉它，那是使用者唯一的一份
      fs.renameSync(file, backup)
      data = {}
      version = ''
      onCorrupt?.(backup)
    }
  }

  return {
    reload,
    /** @param {string} key @param {unknown} [fallback] 回傳的物件不可就地修改（寫檔失敗時記憶體會跟檔案對不上） */
    get: (key, fallback) => (Object.hasOwn(data, key) ? data[key] : fallback),
    /** @param {Record<string, unknown>} patch */
    set(patch) {
      const next = { ...data, ...patch }
      const tmp = `${file}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(next), 'utf8')
      fs.renameSync(tmp, file)
      data = next
      version = versionOf()
    }
  }
}

module.exports = { openJsonStore }
