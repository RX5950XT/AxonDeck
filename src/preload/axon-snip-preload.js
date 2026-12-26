'use strict'

/**
 * 框選截圖專用 preload：只收底圖與送回框選座標或取消。
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('axonSnip', {
  onInit: (cb) => {
    const handler = (_event, payload) => cb(payload)
    ipcRenderer.on('axonSnip:init', handler)
    return () => ipcRenderer.removeListener('axonSnip:init', handler)
  },
  commit: (rect) => ipcRenderer.send('axonSnip:done', rect),
  cancel: () => ipcRenderer.send('axonSnip:cancel')
})
