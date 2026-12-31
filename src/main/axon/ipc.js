'use strict'

/** axon:* 與 axonOverlay:* IPC。主視窗與懸浮視窗各走自己的來源守衛。 */

const { makeInvoke } = require('../ipc-invoke')
const { isPhone } = require('../remote/registry')

/** @param {{ ipcMain: any, service: any, isMainSender: (event: any) => boolean }} deps */
function registerAxonIpc({ ipcMain, service, isMainSender }) {
  const invoke = makeInvoke({ isMainSender, forbidden: '僅主視窗可操作 Axon', code: 'AXON_ERROR', message: 'Axon 操作失敗' })
  const overlayInvoke = makeInvoke({
    isMainSender: (event) => service.overlayOwns(event),
    forbidden: '僅懸浮視窗可呼叫此操作',
    code: 'AXON_OVERLAY_ERROR',
    message: '懸浮視窗操作失敗'
  })
  let page = null

  function attach(sender) {
    if (page === sender) return
    page = sender
    service.setEmitter((payload) => { if (!sender.isDestroyed()) sender.send('axon:event', payload) })
    service.setVoiceEmitter((payload) => { if (!sender.isDestroyed()) sender.send('axon:voice', payload) })
    const release = () => {
      if (page !== sender) return
      page = null
      service.setEmitter(() => {})
      service.setVoiceEmitter(() => {})
      service.setViewing('')
      service.recordHotkey(false)
    }
    sender.once('destroyed', release)
    sender.once('render-process-gone', release)
  }

  ipcMain.handle('axon:state', (event) => invoke(event, () => { if (!isPhone(event)) attach(event.sender); return service.state() }))
  ipcMain.handle('axon:open', (event, id, before) => invoke(event, () => service.open(String(id), before)))
  ipcMain.handle('axon:send', (event, message) => invoke(event, () => service.send(message, false, isPhone(event) ? event.sender.phone.name : '')))
  ipcMain.handle('axon:stop', (event, id) => invoke(event, () => service.stop(String(id))))
  ipcMain.handle('axon:answer', (event, askId, value) => invoke(event, () => service.answer(String(askId), value)))
  ipcMain.handle('axon:createChannel', (event, input) => invoke(event, () => service.createChannel(input)))
  ipcMain.handle('axon:updateChannel', (event, id, patch) => invoke(event, () => service.updateChannel(String(id), patch)))
  ipcMain.handle('axon:removeChannel', (event, id) => invoke(event, () => service.removeChannel(String(id))))
  ipcMain.handle('axon:createCategory', (event, name) => invoke(event, () => service.createCategory(String(name))))
  ipcMain.handle('axon:renameCategory', (event, id, name) => invoke(event, () => service.renameCategory(String(id), String(name))))
  ipcMain.handle('axon:removeCategory', (event, id) => invoke(event, () => service.removeCategory(String(id))))
  ipcMain.handle('axon:toggleBookmark', (event, payload) => invoke(event, () => service.toggleBookmark(payload)))
  ipcMain.handle('axon:removeBookmark', (event, id) => invoke(event, () => service.removeBookmark(String(id))))
  ipcMain.handle('axon:openOverlay', (event, mode) => invoke(event, () => service.openOverlay(mode ? String(mode) : 'type')))
  ipcMain.handle('axon:testGlow', (event) => invoke(event, () => service.testGlow()))
  ipcMain.handle('axon:openFolder', (event, id) => invoke(event, () => service.openFolder(String(id))))
  ipcMain.handle('axon:openPlace', (event, which) => invoke(event, () => service.openPlace(which)))
  ipcMain.handle('axon:image', (event, id, name) => invoke(event, () => service.image(String(id), name)))
  ipcMain.handle('axon:cancelSchedule', (event, id) => invoke(event, () => service.cancelSchedule(String(id))))
  ipcMain.handle('axon:tuneSchedule', (event, id, action) => invoke(event, () => service.tuneSchedule(String(id), String(action))))
  ipcMain.handle('axon:configure', (event, patch) => invoke(event, () => service.configure(patch)))
  ipcMain.handle('axon:recordHotkey', (event, on) => invoke(event, () => service.recordHotkey(on === true)))
  ipcMain.handle('axon:resources', (event) => invoke(event, () => service.resources()))
  ipcMain.handle('axon:saveMemory', (event, text, base) => invoke(event, () => service.saveMemory(text, base)))
  ipcMain.handle('axon:viewing', (event, id) => invoke(event, () => service.setViewing(id)))
  ipcMain.handle('axon:voiceStart', (event, threadId) => invoke(event, () => service.voiceStart('main', threadId ? String(threadId) : 'daily')))
  ipcMain.handle('axon:voiceStop', (event) => invoke(event, () => service.voiceStop()))
  ipcMain.on('axon:voiceAudio', (event, b64) => { if (isMainSender(event)) service.voiceAudio('main', b64) })
  ipcMain.handle('axon:wakeInstall', (event) => invoke(event, () => service.wakeInstall()))
  ipcMain.handle('axon:wakeRemove', (event) => invoke(event, () => service.wakeRemove()))
  ipcMain.handle('axon:gazeCalibrate', (event) => invoke(event, () => service.gazeCalibrate()))
  ipcMain.handle('axon:gazeCancelCalibration', (event) => invoke(event, () => service.gazeCancelCalibration()))
  ipcMain.handle('axon:gazeClearCalibration', (event) => invoke(event, () => service.gazeClearCalibration()))

  /* ── 懸浮視窗專用（固定綁定主對話 daily） ── */
  ipcMain.handle('axonOverlay:init', (event) => overlayInvoke(event, () => service.overlayState()))
  ipcMain.handle('axonOverlay:loadEarlier', (event, before) => overlayInvoke(event, () => service.open('daily', before)))
  ipcMain.handle('axonOverlay:image', (event, name) => overlayInvoke(event, () => service.image('daily', String(name))))
  ipcMain.handle('axonOverlay:snip', (event) => overlayInvoke(event, () => service.overlaySnip()))
  ipcMain.handle('axonOverlay:openExternal', (event, url) => overlayInvoke(event, () => service.openExternalUrl(String(url))))
  ipcMain.handle('axonOverlay:send', (event, message) => overlayInvoke(event, () => service.send({ ...message, id: 'daily' }, true)))
  ipcMain.handle('axonOverlay:stop', (event) => overlayInvoke(event, () => service.stop('daily')))
  ipcMain.handle('axonOverlay:answer', (event, askId, value) => overlayInvoke(event, () => service.answer(String(askId), value)))
  ipcMain.handle('axonOverlay:voiceStart', (event) => overlayInvoke(event, () => service.voiceStart('overlay', 'daily')))
  ipcMain.handle('axonOverlay:voiceStop', (event) => overlayInvoke(event, () => service.voiceStop()))
  ipcMain.handle('axonOverlay:gazeToggle', (event) => overlayInvoke(event, () => service.toggleGaze()))
  ipcMain.on('axonOverlay:voiceAudio', (event, b64) => { if (service.overlayOwns(event)) service.voiceAudio('overlay', b64) })
  ipcMain.on('axonOverlay:hide', (event) => { if (service.overlayOwns(event)) service.closeOverlay() })
  ipcMain.on('axonOverlay:openMain', (event) => { if (service.overlayOwns(event)) service.openMainFromOverlay() })
  ipcMain.on('axonOverlay:openModelSettings', (event) => { if (service.overlayOwns(event)) service.openModelSettingsFromOverlay() })
  ipcMain.on('axonOverlay:interactive', (event, on) => { if (service.overlayOwns(event)) service.overlayInteractive(Boolean(on)) })
  ipcMain.on('axonOverlay:card', (event, rect) => { if (service.overlayOwns(event)) service.overlayCard(rect) })
  ipcMain.on('axonOverlay:dragDisplay', (event, on) => { if (service.overlayOwns(event)) service.overlayDragDisplay(Boolean(on)) })
}

module.exports = { registerAxonIpc }
