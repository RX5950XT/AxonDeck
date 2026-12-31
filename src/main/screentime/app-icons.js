'use strict'

/**
 * 使用時長清單的應用圖示：執行檔還在就問系統要，移除掉的退回 Tai 留下的 PNG，都沒有就給空字串
 * （renderer 畫字母方塊）。結果記在記憶體，同一個應用只問一次。
 */

const fs = require('fs')
const path = require('path')

const TIMEOUT_MS = 2000
const MAX_PNG = 256 * 1024

/** @param {{ getFileIcon?: (file: string) => Promise<any> }} [options] */
function createAppIcons({ getFileIcon } = {}) {
  const read = getFileIcon || ((file) => require('electron').app.getFileIcon(file, { size: 'normal' }))
  /** @type {Map<number, Promise<string>>} */
  const cache = new Map()

  async function fromSystem(file) {
    if (!file || !path.isAbsolute(file)) return ''
    let timer
    try {
      // 不存在的檔案系統也會給一張通用圖示，那張沒有意義
      await fs.promises.access(file)
      const image = await Promise.race([
        read(file),
        new Promise((resolve) => { timer = setTimeout(resolve, TIMEOUT_MS, null) })
      ])
      return image && !image.isEmpty() ? image.toDataURL() : ''
    } catch {
      return ''
    } finally {
      clearTimeout(timer)
    }
  }

  /** 匯入的 Tai 圖示：只認資料夾裡 `AppIcons` 底下的檔名，不照資料庫的路徑亂開 */
  async function fromImport(icon, dir) {
    const name = path.win32.basename(String(icon || ''))
    if (!/\.png$/i.test(name)) return ''
    try {
      const file = path.join(dir, 'AppIcons', name)
      if ((await fs.promises.stat(file)).size > MAX_PNG) return ''
      return `data:image/png;base64,${(await fs.promises.readFile(file)).toString('base64')}`
    } catch {
      return ''
    }
  }

  return {
    /** @param {{ id: number, file: string, icon: string }} row @param {string} dir 使用時長的資料夾 @returns {Promise<string>} */
    read(row, dir) {
      if (!cache.has(row.id)) cache.set(row.id, fromSystem(row.file).then((icon) => icon || fromImport(row.icon, dir)))
      return cache.get(row.id)
    }
  }
}

module.exports = { createAppIcons }
