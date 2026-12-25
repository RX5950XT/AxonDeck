/**
 * 游標旁那個圈專用 preload：只收「現在是什麼手勢」（不共用主視窗那份大 API）。
 */
/* global document */
const { ipcRenderer } = require('electron')

ipcRenderer.on('handsRing:state', (_event, state) => { document.body.dataset.state = state })
