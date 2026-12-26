/**
 * 螢幕亮邊專用 preload：只收顯示狀態，不暴露任何其他 API。
 */
/* global document */
const { ipcRenderer } = require('electron')

ipcRenderer.on('axonGlow:mode', (_event, mode) => {
  const next = String(mode || 'off')
  document.body.dataset.mode = 'off'
  // 強制 reflow，確保連續兩次 flash 都能完整重播亮光動畫
  void document.body.offsetWidth
  if (next !== 'off') document.body.dataset.mode = next
})
