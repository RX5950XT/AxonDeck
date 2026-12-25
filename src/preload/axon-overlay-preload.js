'use strict'

/**
 * Axon 懸浮視窗專用 preload：
 * 只開放「主對話」互動所需的最小介面，不共用主視窗那份完整的 electronAPI。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('axonOverlay', {
  init: () => ipcRenderer.invoke('axonOverlay:init'),
  send: (payload) => ipcRenderer.invoke('axonOverlay:send', payload),
  stop: () => ipcRenderer.invoke('axonOverlay:stop'),
  answer: (askId, value) => ipcRenderer.invoke('axonOverlay:answer', askId, value),
  hide: () => ipcRenderer.send('axonOverlay:hide'),
  openMain: () => ipcRenderer.send('axonOverlay:openMain'),
  setInteractive: (on) => ipcRenderer.send('axonOverlay:interactive', Boolean(on)),
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || '' } catch { return '' }
  },
  onEvent: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('axon:event', handler)
    return () => ipcRenderer.removeListener('axon:event', handler)
  },
  onShow: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('axonOverlay:show', handler)
    return () => ipcRenderer.removeListener('axonOverlay:show', handler)
  }
})
