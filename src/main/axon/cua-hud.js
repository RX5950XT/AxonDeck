'use strict'

/**
 * Computer Use 螢幕頂部即時狀態膠囊（HUD）：
 * - 顯示 AI 目前正在做什麼（例如「正在點擊『YouTube』」「背景瀏覽器 ×2 運行中」）
 * - 提供一鍵紅色「停止（Esc）」鈕與背景任務「觀看畫面（PiP）」切換鈕
 * - 零常駐開銷：沒開 Computer Use 時不建窗，結束立即關閉釋放記憶體
 * - Windows 開啟 `setContentProtection(true)`，絕不進 AI 截圖（macOS 舊版也有效）；Mac／Linux 拍之前先收起來
 */

const { BrowserWindow, ipcMain, screen } = require('electron')
const path = require('path')
const { isDarwin, isWindows } = require('../platform')
const { COVER_WINDOW, isWayland, showOnEverySpace, tuckAway } = require('./capture')

const PAGE = path.join(__dirname, '../../renderer/pages/axon-cua-hud.html')
const PRELOAD = path.join(__dirname, '../../preload/axon-cua-hud-preload.js')
const WIDTH = 520
const HEIGHT = 56

/** @param {{ onStop: () => void, onTogglePip?: () => void, getTheme?: () => string }} deps */
function createCuaHud({ onStop, onTogglePip, getTheme } = {}) {
  /** @type {BrowserWindow | null} */
  let win = null
  let ready = false
  let readyWaiters = []
  let currentTheme = getTheme?.() || 'dark'
  let lastState = null
  let currentDisplayId = null

  function flushReadyWaiters() {
    const list = readyWaiters.splice(0)
    for (const fn of list) fn()
  }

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
    // Windows 透明無框固定視窗跨螢幕／混合 DPI 時直接重建最穩，避免位移或縮放偏移
    if (win && !win.isDestroyed()) {
      if (currentDisplayId === d.id) return win
      const old = win
      win = null
      ready = false
      currentDisplayId = null
      try { old.destroy() } catch { /* ignore */ }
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
      movable: isWayland(),
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      alwaysOnTop: true,
      // macOS：不加的話第一下只會叫醒視窗，「停止」要按兩次
      acceptFirstMouse: true,
      ...COVER_WINDOW,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        preload: PRELOAD
      }
    })
    const created = win
    if (!isDarwin) created.setMenu(null)
    if (isWindows || isDarwin) created.setContentProtection(true)
    showOnEverySpace(created)
    created.setAlwaysOnTop(true, 'screen-saver')
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    created.webContents.on('will-navigate', (event) => event.preventDefault())
    created.webContents.once('did-finish-load', () => {
      if (win !== created || created.isDestroyed()) return
      ready = true
      // Wayland 不能指定位置，桌面多半放在正中間，要讓使用者拖得走
      if (isWayland()) void created.webContents.insertCSS('.hud { -webkit-app-region: drag } .btn { -webkit-app-region: no-drag }')
      if (lastState) {
        created.webContents.send('axonCuaHud:state', { ...lastState, theme: getTheme?.() || currentTheme })
        if (!created.isVisible()) created.showInactive()
      }
      flushReadyWaiters()
    })
    created.on('closed', () => {
      if (win !== created) return
      win = null
      ready = false
      currentDisplayId = null
      flushReadyWaiters()
    })
    created.loadFile(PAGE).catch(() => {})
    return created
  }

  function update(state, display = null) {
    lastState = state
    const w = ensureWindow(display)
    if (ready) {
      w.webContents.send('axonCuaHud:state', { ...state, theme: getTheme?.() || currentTheme })
      if (!w.isVisible()) w.showInactive()
    }
  }

  function setTheme(theme) {
    currentTheme = String(theme || 'dark')
    if (win && !win.isDestroyed() && ready && lastState) {
      win.webContents.send('axonCuaHud:state', { ...lastState, theme: currentTheme })
    }
  }

  function whenReady(timeoutMs = 700) {
    if (ready || !win || win.isDestroyed()) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      readyWaiters.push(finish)
    })
  }

  function hide() {
    lastState = null
    if (win && !win.isDestroyed()) {
      try { win.destroy() } catch { /* ignore */ }
    }
    win = null
    ready = false
    currentDisplayId = null
    flushReadyWaiters()
  }

  function destroy() {
    ipcMain.removeListener('axonCuaHud:stop', handleStop)
    ipcMain.removeListener('axonCuaHud:pip', handlePip)
    hide()
  }

  return { update, setTheme, whenReady, hide, hideForCapture: () => tuckAway(win), destroy }
}

module.exports = { createCuaHud }
