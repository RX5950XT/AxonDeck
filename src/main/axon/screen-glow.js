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
const MARK_MS = 8000

function createScreenGlow() {
  /** @type {BrowserWindow | null} */
  let win = null
  let ready = false
  let pendingMode = 'off'
  let pendingMarks = []
  let pendingCursor = null
  let currentKey = ''
  let hideTimer = null
  let marksTimer = null

  function clearTimer() {
    if (!hideTimer) return
    clearTimeout(hideTimer)
    hideTimer = null
  }

  function clearMarksTimer() {
    if (!marksTimer) return
    clearTimeout(marksTimer)
    marksTimer = null
  }

  function hideIfIdle() {
    if (pendingMode !== 'off' || pendingMarks.length || pendingCursor) return
    if (win && !win.isDestroyed()) win.hide()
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
      if (!win || win.isDestroyed()) return
      if (pendingMode !== 'off') win.webContents.send('axonGlow:mode', pendingMode)
      if (pendingMarks.length) win.webContents.send('axonGlow:marks', pendingMarks)
      if (pendingCursor) win.webContents.send('axonGlow:cursor', pendingCursor)
    })
    win.on('closed', () => {
      win = null
      ready = false
      currentKey = ''
      clearTimer()
      clearMarksTimer()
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
    if (pendingMode === 'hold' && currentKey === boundsKey(resolveBounds(display))) return
    clearTimer()
    showMode(display, 'flash')
    hideTimer = setTimeout(() => stop(), ms)
  }

  function hold(display) {
    clearTimer()
    showMode(display, 'hold')
  }

  /** 直接在使用者實體螢幕上畫出發光框與標籤（滑鼠穿透、不干擾點擊、時間到自動淡出） */
  function mark(rect, items, ms = MARK_MS) {
    if (!rect || !(rect.width > 10) || !(rect.height > 10) || !Array.isArray(items) || !items.length) return false
    const abs = items
      .filter((it) => Array.isArray(it?.box) && it.box.length === 4)
      .map((it) => {
        const [x1, y1, x2, y2] = it.box.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)))
        const left = rect.x + (x1 / 1000) * rect.width
        const top = rect.y + (y1 / 1000) * rect.height
        const right = rect.x + (x2 / 1000) * rect.width
        const bottom = rect.y + (y2 / 1000) * rect.height
        return { left, top, width: Math.max(18, right - left), height: Math.max(18, bottom - top), label: String(it.label || '').slice(0, 40) }
      })
    if (!abs.length) return false
    const center = { x: Math.round(abs[0].left + abs[0].width / 2), y: Math.round(abs[0].top + abs[0].height / 2) }
    const display = screen.getDisplayNearestPoint(center)
    const bounds = resolveBounds(display)
    const pad = 4
    const localMarks = abs.map((m) => ({
      left: Math.max(0, Math.round(m.left - bounds.x - pad)),
      top: Math.max(0, Math.round(m.top - bounds.y - pad)),
      width: Math.min(bounds.width, Math.round(m.width + pad * 2)),
      height: Math.min(bounds.height, Math.round(m.height + pad * 2)),
      label: m.label
    }))
    clearMarksTimer()
    pendingMarks = localMarks
    const w = ensureWindow(bounds)
    if (!w.isVisible()) w.showInactive()
    w.setBounds(bounds)
    if (ready) w.webContents.send('axonGlow:marks', localMarks)
    marksTimer = setTimeout(() => clearMarks(), Math.max(2000, Math.min(25000, Number(ms) || MARK_MS)))
    return true
  }

  /** 顯示跟隨 AI 滑鼠游標的發光光環與點擊波紋（輸入為實體像素座標，自動跨螢幕跟隨並換算 DPI） */
  function showCursor(physX, physY, action = 'move') {
    const dip = typeof screen.screenToDipPoint === 'function'
      ? screen.screenToDipPoint({ x: Math.round(physX), y: Math.round(physY) })
      : { x: Math.round(physX), y: Math.round(physY) }
    const display = screen.getDisplayNearestPoint(dip)
    const bounds = resolveBounds(display)
    const local = { visible: true, x: Math.round(dip.x - bounds.x), y: Math.round(dip.y - bounds.y), action }
    pendingCursor = local
    const w = ensureWindow(bounds)
    if (!w.isVisible()) w.showInactive()
    if (ready) w.webContents.send('axonGlow:cursor', local)
  }

  function clearCursor() {
    pendingCursor = null
    if (win && !win.isDestroyed() && ready) win.webContents.send('axonGlow:cursor', { visible: false })
    hideIfIdle()
  }

  function clearMarks() {
    clearMarksTimer()
    pendingMarks = []
    if (win && !win.isDestroyed() && ready) win.webContents.send('axonGlow:marks', [])
    hideIfIdle()
  }

  function stop() {
    clearTimer()
    pendingMode = 'off'
    if (win && !win.isDestroyed() && ready) win.webContents.send('axonGlow:mode', 'off')
    hideIfIdle()
  }

  function destroy() {
    clearTimer()
    clearMarksTimer()
    pendingMode = 'off'
    pendingMarks = []
    pendingCursor = null
    currentKey = ''
    if (win && !win.isDestroyed()) win.destroy()
    win = null
    ready = false
  }

  return { flash, hold, mark, clearMarks, showCursor, clearCursor, stop, destroy }
}

module.exports = { createScreenGlow }
