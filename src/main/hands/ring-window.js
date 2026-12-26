'use strict'

/**
 * 游標旁邊那個「按下了」的圈：透明、置頂、滑鼠可穿透、永遠拿不到焦點（規矩同 `dictation/hud.js`）。
 * 只負責畫；鏡頭與辨識在 `axondeck-studio hands`，手勢判斷在 `gesture.js`。
 */

const { BrowserWindow, screen } = require('electron')
const path = require('path')
const { COVER_WINDOW, keepClickThrough, showOnEverySpace } = require('../axon/capture')
const { isDarwin, isLinux } = require('../platform')

const SIZE = 96
const PAGE = path.join(__dirname, '../../renderer/pages/hands-ring.html')
const PRELOAD = path.join(__dirname, '../../preload/hands-ring-preload.js')

function openRingWindow() {
  const win = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    alwaysOnTop: true,
    ...COVER_WINDOW,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: PRELOAD }
  })
  // macOS 的選單是整個 App 共用的，不是視窗的
  if (!isDarwin) win.setMenu(null)
  showOnEverySpace(win)
  win.setIgnoreMouseEvents(true)
  win.setAlwaysOnTop(true, 'screen-saver')
  const { webContents } = win
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  webContents.on('will-navigate', (event) => event.preventDefault())
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return
    win.showInactive()
    if (isLinux) keepClickThrough(win)
  })
  win.loadFile(PAGE)

  return {
    show: (state) => { if (!win.isDestroyed()) webContents.send('handsRing:state', state) },
    /** 把圈移到游標上。只在手勢剛開始時擺一次，那時游標不動 */
    place() {
      if (win.isDestroyed()) return
      const { x, y } = screen.getCursorScreenPoint()
      win.setBounds({ x: Math.round(x - SIZE / 2), y: Math.round(y - SIZE / 2), width: SIZE, height: SIZE })
      if (isLinux) keepClickThrough(win)
    },
    close: () => { if (!win.isDestroyed()) win.destroy() }
  }
}

module.exports = { openRingWindow }
