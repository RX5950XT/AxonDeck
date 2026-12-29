'use strict'

/** transfer:* IPC：設定頁的「匯出與匯入」。備份檔等於所有帳號的鑰匙，手機那邊不開放（remote/policy.js 沒有列）。 */

const { makeInvoke } = require('../ipc-invoke')

const idsOf = (ids) => (Array.isArray(ids) ? ids.map(String) : [])

/** @param {{ ipcMain: any, service: any, isMainSender: (event: any) => boolean }} deps */
function registerTransferIpc({ ipcMain, service, isMainSender }) {
  const invoke = makeInvoke({ isMainSender, forbidden: '僅主視窗可匯出匯入', code: 'TRANSFER_ERROR', message: '沒有完成，再試一次' })
  ipcMain.handle('transfer:status', (event) => invoke(event, () => service.status()))
  ipcMain.handle('transfer:scan', (event) => invoke(event, () => service.scan()))
  ipcMain.handle('transfer:export', (event, ids, password) => invoke(event, () => service.exportTo(idsOf(ids), String(password || ''))))
  ipcMain.handle('transfer:reveal', (event) => invoke(event, () => service.reveal()))
  ipcMain.handle('transfer:choose', (event) => invoke(event, () => service.choose()))
  ipcMain.handle('transfer:inspect', (event, password) => invoke(event, () => service.inspect(String(password || ''))))
  ipcMain.handle('transfer:import', (event, ids) => invoke(event, () => service.importFrom(idsOf(ids))))
  ipcMain.handle('transfer:cancel', (event) => invoke(event, () => service.cancel()))
  ipcMain.handle('transfer:restart', (event) => invoke(event, () => service.restart()))
  ipcMain.handle('transfer:openOld', (event) => invoke(event, () => service.openOld()))
  ipcMain.handle('transfer:clearOld', (event) => invoke(event, () => service.clearOld()))
}

module.exports = { registerTransferIpc }
