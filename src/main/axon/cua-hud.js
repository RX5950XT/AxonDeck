'use strict'

/**
 * Computer Use 螢幕頂部即時狀態膠囊（HUD）：
 * - 顯示 AI 目前正在做什麼（例如「正在點擊『YouTube』」「背景瀏覽器 ×2 運行中」）
 * - 提供一鍵紅色「停止（Esc）」鈕與背景任務「觀看畫面（PiP）」切換鈕
 * - 零常駐開銷：沒開 Computer Use 時不建窗，結束立即關閉釋放記憶體
 * - Windows 開啟 `setContentProtection(true)`，絕不進 AI 截圖
 */

const { BrowserWindow, ipcMain, screen } = require('electron')
const path = require('path')

const PAGE = path.join(__dirname, '../../renderer/pages/axon-cua-hud.html')
const PRELOAD = path.join(__dirname, '../../preload/axon-cua-hud-preload.js')
const WIDTH = 520
const HEIGHT = 60

/** @param {{ getTheme?: () => string, onStop: () => void, onTogglePip?: () => void }} deps */
function createCuaHud({ getTheme, onStop, onTogglePip } = {}) {
  /** @type {BrowserWindow | null} */
  let win = null
  let ready = false
  let lastState = null
  let currentDisplayId = null
  let currentTheme = ''

  const handleStop = (event) => {
    if (win && !win.isDestroyed() && event.sender === win.webContents) onStop?.()
  }
  const handlePip = (event) => {
    if (win && !win.isDestroyed() && event.sender === win.webContents) onTogglePip?.()
  }
  ipcMain.on('axonCuaHud:stop', handleStop)
  ipcMain.on('axonCuaHud:pip', handlePip)

  function boundsFor(display) {
    const d = display || screen.getPrimaryDisplay()
    const area = d.workArea || d.bounds
    return {
      x: Math.round(area.x + (area.width - WIDTH) / 2),
      y: Math.round(area.y + 8),
      width: WIDTH,
      height: HEIGHT
    }
  }

  function ensureWindow(display) {
    const d = display || screen.getPrimaryDisplay()
    const b = boundsFor(d)
    if (win && !win.isDestroyed()) {
      if (currentDisplayId !== d.id) {
        currentDisplayId = d.id
        win.setBounds(b)
      }
      return win
    }
    ready = false
    currentDisplayId = d.id
    win = new BrowserWindow({
      ...b,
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
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        preload: PRELOAD
      }
    })
    if (process.platform !== 'darwin') win.setMenu(null)
    if (process.platform === 'win32') win.setContentProtection(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    win.webContents.once('did-finish-load', () => {
      ready = true
      if (!win || win.isDestroyed()) return
      const theme = currentTheme || getTheme?.() || 'dark'
      win.webContents.send('axonCuaHud:theme', theme)
      if (lastState) win.webContents.send('axonCuaHud:state', { ...lastState, theme })
    })
    win.on('closed', () => {
      win = null
      ready = false
      currentDisplayId = null
    })
    win.loadFile(PAGE).catch(() => {})
    return win
  }

  function update(state, display = null) {
    const theme = currentTheme || getTheme?.() || 'dark'
    lastState = { ...state, theme }
    const w = ensureWindow(display)
    if (!w.isVisible()) w.showInactive()
    if (ready) w.webContents.send('axonCuaHud:state', lastState)
  }

  function setTheme(theme) {
    currentTheme = String(theme || 'dark')
    if (lastState) lastState = { ...lastState, theme: currentTheme }
    if (win && !win.isDestroyed() && ready) win.webContents.send('axonCuaHud:theme', currentTheme)
  }

  function hide() {
    lastState = null
    if (win && !win.isDestroyed()) {
      try { win.destroy() } catch { /* ignore */ }
    }
    win = null
    ready = false
    currentDisplayId = null
  }

  function destroy() {
    ipcMain.removeListener('axonCuaHud:stop', handleStop)
    ipcMain.removeListener('axonCuaHud:pip', handlePip)
    hide()
  }

  return { update, setTheme, hide, destroy }
}

module.exports = { createCuaHud }
