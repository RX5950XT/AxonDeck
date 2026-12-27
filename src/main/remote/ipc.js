'use strict'

/** remote:* IPC：設定頁的「手機連線」，與終端機頁把寬度從手機拿回來。 */

const { makeInvoke } = require('../ipc-invoke')

/** @param {{ ipcMain: any, service: any, isMainSender: (event: any) => boolean }} deps */
function registerRemoteIpc({ ipcMain, service, isMainSender }) {
  const invoke = makeInvoke({ isMainSender, forbidden: '僅主視窗可管理手機連線', code: 'REMOTE_ERROR', message: '手機連線操作失敗' })
  ipcMain.handle('remote:status', (event) => invoke(event, () => service.status()))
  ipcMain.handle('remote:configure', (event, patch) => invoke(event, () => service.configure(patch)))
  ipcMain.handle('remote:pair', (event) => invoke(event, () => service.pair()))
  ipcMain.handle('remote:cancelPair', (event) => invoke(event, () => service.cancelPair()))
  ipcMain.handle('remote:renameDevice', (event, id, name) => invoke(event, () => service.renameDevice(String(id), String(name))))
  ipcMain.handle('remote:removeDevice', (event, id) => invoke(event, () => service.removeDevice(String(id))))
  ipcMain.handle('remote:ringDevice', (event, id) => invoke(event, () => service.ringDevice(String(id))))
  ipcMain.handle('remote:heldSizes', (event) => invoke(event, () => service.heldSizes()))
  ipcMain.handle('remote:takeBack', (event, id) => invoke(event, () => service.takeBack(String(id))))
}

module.exports = { registerRemoteIpc }
