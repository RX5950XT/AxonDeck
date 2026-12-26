'use strict'

/**
 * AI 看畫面時的螢幕四邊亮光：
 * - 透明、置頂、滑鼠全程穿透、永不搶焦點
 * - Windows 開啟 `setContentProtection(true)`，絕不進入 AI 截圖
 * - 支援「看一眼閃一下（flash）」與未來 Computer Use 用的「全程亮著（hold）」
 */

const { BrowserWindow, screen } = require('electron')
const path = require('path')

const PAGE = path.join(__dirname, '../../renderer/pages/axon-glow.html')
const PRELOAD = path.join(__dirname, '../../preload/axon-glow-preload.js')
const FLASH_MS = 2200

function createScreenGlow() {
  /** @type {BrowserWindow | null} */
  let win = null
  let ready = false
  let pendingMode = ''
  let currentKey = ''
  let hideTimer = null

  function clearTimer() {
    if (!hideTimer) return
    clearTimeout(hideTimer)
    hideTimer = null
  }

  function boundsKey(b) {
    return `${b.x},${b.y},${b.width},${b.height}`
  }

  function ensureWindow(bounds) {
    const key = boundsKey(bounds)
    // Windows 透明無框固定視窗跨螢幕／跨 DPI 時 setBounds 容易被系統卡住或偏移；位置或大小不同直接重建最穩
    if (win && !win.isDestroyed()) {
      if (currentKey === key) return win
      const old = win
      win = null
      ready = false
      currentKey = ''
      try { old.destroy() } catch { /* ignore */ }
    }
    ready = false
    currentKey = key
    win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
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
    if (process.platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    }
    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    win.webContents.once('did-finish-load', () => {
      ready = true
      if (pendingMode && win && !win.isDestroyed()) {
        win.webContents.send('axonGlow:mode', pendingMode)
      }
    })
    win.on('closed', () => {
      win = null
      ready = false
      currentKey = ''
      clearTimer()
    })
    win.loadFile(PAGE).catch(() => {})
    return win
  }

  function resolveBounds(target) {
    // 支援傳入精準矩形（視窗區域）或整塊螢幕 Display
    if (target && target.bounds && typeof target.bounds.width === 'number' && target.bounds.width > 20 && target.bounds.height > 20) {
      return {
        x: Math.round(target.bounds.x),
        y: Math.round(target.bounds.y),
        width: Math.round(target.bounds.width),
        height: Math.round(target.bounds.height)
      }
    }
    if (target && typeof target.x === 'number' && typeof target.y === 'number' && typeof target.width === 'number' && target.width > 20 && target.height > 20) {
      return {
        x: Math.round(target.x),
        y: Math.round(target.y),
        width: Math.round(target.width),
        height: Math.round(target.height)
      }
    }
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    return {
      x: Math.round(display.bounds.x),
      y: Math.round(display.bounds.y),
      width: Math.round(display.bounds.width),
      height: Math.round(display.bounds.height)
    }
  }

  function showMode(target, mode) {
    const bounds = resolveBounds(target)
    const w = ensureWindow(bounds)
    pendingMode = mode
    if (!w.isVisible()) w.showInactive()
    w.setBounds(bounds)
    if (ready) {
      w.webContents.send('axonGlow:mode', 'off')
      setTimeout(() => { if (win && !win.isDestroyed() && pendingMode === mode) win.webContents.send('axonGlow:mode', mode) }, 24)
    }
  }

  function flash(display, ms = FLASH_MS) {
    clearTimer()
    showMode(display, 'flash')
    hideTimer = setTimeout(() => stop(), ms)
  }

  function hold(display) {
    clearTimer()
    showMode(display, 'hold')
  }

  function stop() {
    clearTimer()
    pendingMode = ''
    if (!win || win.isDestroyed()) return
    if (ready) win.webContents.send('axonGlow:mode', 'off')
    win.hide()
  }

  function destroy() {
    clearTimer()
    pendingMode = ''
    currentKey = ''
    if (win && !win.isDestroyed()) win.destroy()
    win = null
    ready = false
  }

  return { flash, hold, stop, destroy }
}

module.exports = { createScreenGlow }
