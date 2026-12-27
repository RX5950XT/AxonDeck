'use strict'

/** 手機傳來的附件（落成暫存檔、回一條路徑）與手機要看的專案檔案，都一段一段搬。 */

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { fail } = require('../user-error')
const { removeTreeSync } = require('../safe-rm')

const MAX_UPLOAD = 200 * 1024 * 1024
const MAX_FETCH = 100 * 1024 * 1024
const CHUNK = 192 * 1024
const KEEP_MS = 14 * 24 * 60 * 60 * 1000

/** 檔名只留最後一段，去掉 Windows 不收的字 */
const safeName = (name) => path.basename(String(name || '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').slice(-120) || '檔案'

/** @param {string} root 附件資料夾 */
function createFiles(root) {
  /** @type {Map<string, { file: string, size: number }>} */
  const open = new Map()

  /** 兩週前的附件清掉（一個附件一個資料夾，檔名才不用改） */
  function sweep() {
    if (!fs.existsSync(root)) return
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name)
      if (Date.now() - fs.statSync(dir).mtimeMs > KEEP_MS) removeTreeSync(dir)
    }
  }

  return {
    begin(name) {
      const id = crypto.randomUUID()
      const dir = path.join(root, id.slice(0, 8))
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, safeName(name))
      fs.writeFileSync(file, '')
      open.set(id, { file, size: 0 })
      try { sweep() } catch (error) { console.warn('[remote] 舊附件清不掉：', error?.code) }
      return { id }
    },
    async append(id, b64) {
      const row = open.get(String(id))
      if (!row || typeof b64 !== 'string') throw fail('NO_UPLOAD', '這個檔案沒有傳完整，再傳一次')
      const bytes = Buffer.from(b64, 'base64')
      if (row.size + bytes.length > MAX_UPLOAD) throw fail('TOO_BIG', '檔案超過 200 MB')
      row.size += bytes.length
      await fs.promises.appendFile(row.file, bytes)
      return { size: row.size }
    },
    finish(id) {
      const row = open.get(String(id))
      open.delete(String(id))
      if (!row) throw fail('NO_UPLOAD', '這個檔案沒有傳完整，再傳一次')
      return { path: row.file, name: path.basename(row.file), size: row.size }
    },
    /** 專案裡的檔案；`full` 已經由工作區驗過在專案資料夾裡 */
    async fetch(full, offset) {
      const at = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
      const handle = await fs.promises.open(full, 'r')
      try {
        const { size } = await handle.stat()
        if (size > MAX_FETCH) throw fail('TOO_BIG', '檔案超過 100 MB，請在電腦上看')
        const bytes = Buffer.alloc(Math.min(CHUNK, Math.max(0, size - at)))
        await handle.read(bytes, 0, bytes.length, at)
        return { size, name: path.basename(full), data: bytes.toString('base64') }
      } finally { await handle.close() }
    }
  }
}

module.exports = { createFiles }
