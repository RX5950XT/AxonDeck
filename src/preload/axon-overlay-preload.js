'use strict'

/**
 * Axon 懸浮視窗專用 preload：
 * 只開放「主對話」互動所需的最小介面，不共用主視窗那份完整的 electronAPI。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('axonOverlay', {
  init: () => ipcRenderer.invoke('axonOverlay:init'),
  loadEarlier: (before) => ipcRenderer.invoke('axonOverlay:loadEarlier', before),
  image: (name) => ipcRenderer.invoke('axonOverlay:image', name),
  snip: () => ipcRenderer.invoke('axonOverlay:snip'),
  openExternal: (url) => ipcRenderer.invoke('axonOverlay:openExternal', url),
  send: (payload) => ipcRenderer.invoke('axonOverlay:send', payload),
  stop: () => ipcRenderer.invoke('axonOverlay:stop'),
  answer: (askId, value) => ipcRenderer.invoke('axonOverlay:answer', askId, value),
  voiceStart: () => ipcRenderer.invoke('axonOverlay:voiceStart'),
  voiceStop: () => ipcRenderer.invoke('axonOverlay:voiceStop'),
  voiceAudio: (b64) => ipcRenderer.send('axonOverlay:voiceAudio', b64),
  gazeToggle: () => ipcRenderer.invoke('axonOverlay:gazeToggle'),
  hide: () => ipcRenderer.send('axonOverlay:hide'),
  openMain: () => ipcRenderer.send('axonOverlay:openMain'),
  openModelSettings: () => ipcRenderer.send('axonOverlay:openModelSettings'),
  setInteractive: (on) => ipcRenderer.send('axonOverlay:interactive', Boolean(on)),
  setCard: (rect) => ipcRenderer.send('axonOverlay:card', rect),
  dragDisplay: (on) => ipcRenderer.send('axonOverlay:dragDisplay', Boolean(on)),
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || '' } catch { return '' }
  },
  onEvent: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('axon:event', handler)
    return () => ipcRenderer.removeListener('axon:event', handler)
  },
  onVoice: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('axonOverlay:voice', handler)
    return () => ipcRenderer.removeListener('axonOverlay:voice', handler)
  },
  onGaze: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('axonOverlay:gaze', handler)
    return () => ipcRenderer.removeListener('axonOverlay:gaze', handler)
  },
  onShow: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('axonOverlay:show', handler)
    return () => ipcRenderer.removeListener('axonOverlay:show', handler)
  },
  onTheme: (callback) => {
    const handler = (_event, theme) => callback(theme)
    ipcRenderer.on('axonOverlay:theme', handler)
    return () => ipcRenderer.removeListener('axonOverlay:theme', handler)
  }
})
