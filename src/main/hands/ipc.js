'use strict'

/**
 * hands:* IPC。只有主視窗能呼叫；事件（鏡頭預覽、狀態）只送給正在看這一頁的 renderer，不廣播。
 */

const { makeInvoke } = require('../ipc-invoke')

/** @param {{ ipcMain: any, service: any, isLive: () => boolean, isMainSender: (event: any) => boolean }} deps isLive＝不載入服務也答得出來 */
function registerHandsIpc({ ipcMain, service, isLive, isMainSender }) {
  const invoke = makeInvoke({ isMainSender, forbidden: '僅主視窗可操作手勢滑鼠', code: 'HANDS_ERROR', message: '手勢滑鼠操作失敗' })
  let page = null

  function attach(sender) {
    if (page === sender) return
    page = sender
    service.setEmitter((payload) => { if (!sender.isDestroyed()) sender.send('hands:event', payload) })
    // 頁面被回收或當掉就沒人看預覽了；手勢本身照常
    const release = () => {
      if (page !== sender) return
      page = null
      service.watch(false)
    }
    sender.once('destroyed', release)
    sender.once('render-process-gone', release)
  }

  ipcMain.handle('hands:status', (event) => invoke(event, () => { attach(event.sender); return service.status() }))
  ipcMain.handle('hands:configure', (event, patch) => invoke(event, () => service.configure(patch)))
  ipcMain.handle('hands:start', (event) => invoke(event, () => { attach(event.sender); return service.start() }))
  ipcMain.handle('hands:stop', (event) => invoke(event, () => service.stop()))
  ipcMain.handle('hands:openSettings', (event) => invoke(event, () => service.openSettings()))
  ipcMain.handle('hands:live', (event) => invoke(event, isLive))
  ipcMain.handle('hands:watch', (event, on) => invoke(event, () => { attach(event.sender); return service.watch(on === true) }))
}

module.exports = { registerHandsIpc }
