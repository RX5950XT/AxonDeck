'use strict'

/**
 * screentime:* IPC。只有主視窗能呼叫。
 * renderer 只送 kind 與日期（YYYY-MM-DD），路徑與 SQL 不出 main。
 */

const { makeInvoke } = require('../ipc-invoke')
const { fail } = require('../user-error')
const { cleanRange } = require('./insight')

const KINDS = new Set(['app', 'web'])
const MAX_ICONS = 100

/** @param {any} q */
function cleanQuery(q) {
  const range = cleanRange(q)
  if (!range) throw fail('SCREENTIME_BAD_RANGE', '日期範圍不對')
  return { kind: KINDS.has(q?.kind) ? q.kind : 'app', ...range }
}

function registerScreentimeIpc({ ipcMain, service, isMainSender }) {
  const invoke = makeInvoke({
    isMainSender,
    forbidden: '僅主視窗可操作使用時長',
    code: 'SCREENTIME_ERROR',
    message: '使用時長操作失敗'
  })

  ipcMain.handle('screentime:status', (event) => invoke(event, () => service.status()))
  ipcMain.handle('screentime:insight', (event, q) => invoke(event, () => service.insight(cleanQuery(q))))
  ipcMain.handle('screentime:icons', (event, ids) => invoke(event, () => (
    service.icons((Array.isArray(ids) ? ids : []).filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, MAX_ICONS))
  )))
  ipcMain.handle('screentime:drill', (event, q) => invoke(event, () => {
    const kind = KINDS.has(q?.kind) ? q.kind : 'app'
    const stamp = typeof q?.stamp === 'string' ? q.stamp : ''
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:00:00$/.test(stamp)) return []
    return service.drill({ kind, stamp })
  }))
  ipcMain.handle('screentime:export', (event, q) => invoke(event, () => service.exportCsv(cleanQuery(q))))
  ipcMain.handle('screentime:openFolder', (event) => invoke(event, () => service.openFolder()))
}

module.exports = { registerScreentimeIpc }
