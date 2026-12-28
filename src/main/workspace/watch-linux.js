'use strict'

/**
 * Linux 的專案資料夾監看。Node 的 `fs.watch(…, { recursive: true })` 在 Linux 是自己走一遍整棵樹、
 * **每個檔案各掛一個 inotify**，還擋不掉 node_modules：開檔時主程序卡住，整台電腦共用的監看額度也被用光
 * （連帶別的編輯器收不到變動）。這裡只掛資料夾、跳過用不到的，走訪是非同步的。
 *
 * 介面同 `fs.FSWatcher`：`on('change', (event, 相對路徑))`、`on('error')`、`close()`。
 */

const { EventEmitter } = require('events')
const path = require('path')
const fs = require('../raw-fs')
const { SKIP_DIRS } = require('./files')

/** 最多掛幾個資料夾；再多的那幾層不即時更新 */
const MAX_DIRS = 8000

/** `.git` 要看（分支、暫存區變了要更新），但裡面的物件庫與紀錄不用 */
function skipped(rel) {
  const parts = rel.split(path.sep)
  if (parts[0] === '.git') return ['objects', 'logs', 'lfs', 'modules'].includes(parts[1])
  return SKIP_DIRS.has(parts[parts.length - 1].toLowerCase())
}

/** @param {string} root */
function watchTree(root) {
  const out = new EventEmitter()
  /** @type {Map<string, import('fs').FSWatcher>} 相對路徑（根是空字串）→ 監看 */
  const dirs = new Map()
  let closed = false

  function drop(rel) {
    for (const [key, watcher] of dirs) {
      if (key !== rel && !key.startsWith(rel + path.sep)) continue
      watcher.close()
      dirs.delete(key)
    }
  }

  function attach(rel) {
    const watcher = fs.watch(path.join(root, rel), { persistent: false })
    dirs.set(rel, watcher)
    watcher.on('error', () => {
      if (rel) drop(rel)
      else out.emit('error', new Error('WATCH_FAILED'))
    })
    watcher.on('change', (event, name) => {
      if (closed || !name) return
      const child = path.join(rel, String(name))
      out.emit('change', event, child)
      if (event !== 'rename') return
      // 出現、消失或換了一個：舊的先放掉，還在就重新掛
      drop(child)
      void walk(child, true)
    })
  }

  /** @param {string} rel @param {boolean} [report] 新出現的資料夾：掛好之前就寫進去的檔案要補報 */
  async function walk(rel, report = false) {
    if (closed || skipped(rel) || dirs.size >= MAX_DIRS) return
    const stat = await fs.promises.lstat(path.join(root, rel)).catch(() => null)
    if (closed || !stat?.isDirectory() || dirs.has(rel)) return
    try { attach(rel) } catch { return }
    await children(rel, report)
  }

  async function children(rel, report) {
    const entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (closed) return
      const child = path.join(rel, entry.name)
      if (report) out.emit('change', 'rename', child)
      if (entry.isDirectory()) await walk(child, report)
    }
  }

  attach('')
  void children('', false)
  return Object.assign(out, {
    close() {
      closed = true
      for (const watcher of dirs.values()) watcher.close()
      dirs.clear()
    }
  })
}

module.exports = { watchTree }
