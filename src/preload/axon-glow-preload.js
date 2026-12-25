/**
 * 螢幕亮邊專用 preload：只收顯示狀態，不暴露任何其他 API。
 */
/* global document */
const { ipcRenderer } = require('electron')

ipcRenderer.on('axonGlow:mode', (_event, mode) => {
  document.body.dataset.mode = String(mode || 'off')
})
