'use strict'

/**
 * studio:* IPC。只有主視窗能呼叫；網址、路徑、安裝參數都在 main，renderer 只送代號與設定值。
 * 事件（音量、預覽、狀態）只送給正在看這一頁的 renderer，不廣播——預覽一秒十幾張，別頁用不到。
 */

const { makeInvoke } = require('../ipc-invoke')
const { fail } = require('../user-error')

const KINDS = ['mic', 'camera']

/** @param {{ ipcMain: any, service: any, isMainSender: (event: any) => boolean }} deps */
function registerStudioIpc({ ipcMain, service, isMainSender }) {
  const invoke = makeInvoke({ isMainSender, forbidden: '僅主視窗可操作收音與鏡頭', code: 'STUDIO_ERROR', message: '收音與鏡頭操作失敗' })
  const kindOf = (kind) => {
    if (!KINDS.includes(kind)) throw fail('STUDIO_BAD_KIND', '沒有這個項目')
    return kind
  }
  let page = null

  function attach(sender) {
    if (page === sender) return
    page = sender
    service.setEmitter((payload) => { if (!sender.isDestroyed()) sender.send('studio:event', payload) })
    // 頁面被回收或當掉就沒人看預覽了，鏡頭不能還亮著
    const release = () => {
      if (page !== sender) return
      page = null
      for (const kind of KINDS) service.watch(kind, false).catch((error) => console.error('[studio] release failed:', error?.code || error))
    }
    sender.once('destroyed', release)
    sender.once('render-process-gone', release)
  }

  ipcMain.handle('studio:status', (event) => invoke(event, () => { attach(event.sender); return service.status() }))
  ipcMain.handle('studio:configure', (event, kind, patch) => invoke(event, () => service.configure(kindOf(kind), patch)))
  ipcMain.handle('studio:watch', (event, kind, on) => invoke(event, () => { attach(event.sender); return service.watch(kindOf(kind), on === true) }))
  ipcMain.handle('studio:download', (event, kind) => invoke(event, () => service.download(kindOf(kind))))
  ipcMain.handle('studio:cancelDownload', (event) => invoke(event, () => service.cancelDownload()))
  ipcMain.handle('studio:installCable', (event) => invoke(event, () => service.installCable()))
  ipcMain.handle('studio:openCablePage', (event) => invoke(event, () => service.openCablePage()))
  ipcMain.handle('studio:openCameraSettings', (event) => invoke(event, () => service.openCameraSettings()))
  ipcMain.handle('studio:installCamera', (event) => invoke(event, () => service.installCamera()))
  ipcMain.handle('studio:uninstallCamera', (event) => invoke(event, () => service.uninstallCamera()))
  ipcMain.handle('studio:sample', (event) => invoke(event, () => service.sample()))
  ipcMain.handle('studio:pickImage', (event) => invoke(event, () => service.pickImage()))
}

module.exports = { registerStudioIpc }
