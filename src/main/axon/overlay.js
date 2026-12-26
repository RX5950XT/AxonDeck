'use strict'

/**
 * Axon 懸浮視窗（固定綁定主對話）：
 * - 固定在螢幕底部中央（不可自由拖動），單螢幕穩穩不動，多螢幕跟隨滑鼠或扭頭切換到對應螢幕底部中央
 * - 固定尺寸透明視窗（不開 resizable，避開 Windows transparent × resizable 殘影地雷）
 * - 卡片靠底擺放，上方透明區域滑鼠穿透，移進卡片才接管滑鼠
 * - Windows 開啟 setContentProtection(true)，Axon 看螢幕時不會拍到懸浮視窗自己
 */

const { BrowserWindow, screen } = require('electron')
const path = require('path')

const SIZE = Object.freeze({ width: 540, height: 620 })
const MARGIN_BOTTOM = 24
const PAGE = path.join(__dirname, '../../renderer/pages/axon-overlay.html')
const PRELOAD = path.join(__dirname, '../../preload/axon-overlay-preload.js')

/**
 * @param {{ getTheme?: () => string, onVisibility?: (visible: boolean) => void }} [opts]
 */
function createOverlay(opts = {}) {
  /** @type {BrowserWindow | null} */
  let win = null
  let ready = false
  let pendingShow = null
  let currentDisplayId = null
  let pinnedDisplayId = null
  let dragTimer = null

  function resolveDisplay(display) {
    if (display) return display
    const all = screen.getAllDisplays()
    if (pinnedDisplayId != null) {
      const kept = all.find((d) => d.id === pinnedDisplayId)
      if (kept) return kept
      pinnedDisplayId = null
    }
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  }

  function boundsFor(display) {
    const target = resolveDisplay(display)
    const { workArea } = target
    return {
      displayId: target.id,
      bounds: {
        x: Math.round(workArea.x + (workArea.width - SIZE.width) / 2),
        y: Math.round(workArea.y + workArea.height - SIZE.height - MARGIN_BOTTOM),
        width: SIZE.width,
        height: SIZE.height
      }
    }
  }

  function placeOn(display) {
    if (!win || win.isDestroyed()) return
    const { displayId, bounds } = boundsFor(display)
    currentDisplayId = displayId
    const cur = win.getBounds()
    if (Math.abs(cur.x - bounds.x) <= 1 && Math.abs(cur.y - bounds.y) <= 1) return
    win.setBounds(bounds)
    // 跨不同 DPI 螢幕時補設一次，避免 Windows 縮放跳動
    win.setBounds(bounds)
  }

  function stopDragTimer() {
    if (!dragTimer) return
    clearInterval(dragTimer)
    dragTimer = null
  }

  /** 多螢幕拖曳標題列：位置仍固定在螢幕底部中央，滑鼠移進另一塊螢幕立刻磁吸過去並記住 */
  function dragDisplay(active) {
    if (!active) { stopDragTimer(); return }
    if (!win || win.isDestroyed() || screen.getAllDisplays().length <= 1) return
    stopDragTimer()
    dragTimer = setInterval(() => {
      if (!win || win.isDestroyed() || !win.isVisible()) { stopDragTimer(); return }
      const target = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      if (target && target.id !== currentDisplayId) {
        pinnedDisplayId = target.id
        placeOn(target)
      }
    }, 30)
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win
    ready = false
    const { displayId, bounds } = boundsFor(null)
    currentDisplayId = displayId
    win = new BrowserWindow({
      ...bounds,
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
      focusable: true,
      hasShadow: false,
      alwaysOnTop: true,
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        preload: PRELOAD
      }
    })
    if (process.platform !== 'darwin') win.setMenu(null)
    if (process.platform === 'win32') win.setContentProtection(true)
    if (process.platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    }
    win.setIgnoreMouseEvents(true, { forward: true })
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())

    win.on('hide', () => { stopDragTimer(); opts.onVisibility?.(false); opts.onHide?.() })
    win.on('show', () => opts.onVisibility?.(true))
    win.on('closed', () => {
      stopDragTimer()
      win = null
      ready = false
      currentDisplayId = null
      opts.onVisibility?.(false)
      opts.onHide?.()
    })
    win.webContents.once('did-finish-load', () => {
      ready = true
      if (pendingShow && win && !win.isDestroyed()) {
        const payload = pendingShow
        pendingShow = null
        win.webContents.send('axonOverlay:show', payload)
      }
    })
    win.loadFile(PAGE).catch(() => {})
    return win
  }

  function show(mode = 'type', display = null, extra = {}) {
    const w = ensureWindow()
    placeOn(display)
    const payload = { mode, theme: opts.getTheme?.() || 'dark', wake: Boolean(extra?.wake) }
    if (!w.isVisible()) {
      w.setIgnoreMouseEvents(false)
      w.show()
    }
    w.focus()
    if (ready) w.webContents.send('axonOverlay:show', payload)
    else pendingShow = payload
  }

  /** 多螢幕扭頭跟隨用：視窗開著時平滑換到目標螢幕的底部中央 */
  function moveToDisplay(display) {
    if (!display || !win || win.isDestroyed() || !win.isVisible()) return
    if (currentDisplayId === display.id) return
    pinnedDisplayId = display.id
    placeOn(display)
  }

  function hide() {
    if (!win || win.isDestroyed()) return
    win.hide()
  }

  function toggle(mode = 'type') {
    if (win && !win.isDestroyed() && win.isVisible()) hide()
    else show(mode)
  }

  function setInteractive(on) {
    if (!win || win.isDestroyed()) return
    win.setIgnoreMouseEvents(!on, { forward: true })
  }

  function setTheme(theme) {
    if (!win || win.isDestroyed() || !ready) return
    win.webContents.send('axonOverlay:theme', String(theme || 'dark'))
  }

  function sendEvent(payload) {
    if (!win || win.isDestroyed() || !ready) return
    win.webContents.send('axon:event', payload)
  }

  function sendVoice(payload) {
    if (!win || win.isDestroyed() || !ready) return
    win.webContents.send('axonOverlay:voice', payload)
  }

  function owns(event) {
    return Boolean(win && !win.isDestroyed() && event?.sender === win.webContents && event.senderFrame === event.sender.mainFrame)
  }

  function isVisible() {
    return Boolean(win && !win.isDestroyed() && win.isVisible())
  }

  function destroy() {
    stopDragTimer()
    if (win && !win.isDestroyed()) win.destroy()
    win = null
    ready = false
    currentDisplayId = null
  }

  return { show, hide, toggle, moveToDisplay, dragDisplay, setInteractive, setTheme, sendEvent, sendVoice, owns, isVisible, destroy }
}

module.exports = { createOverlay, SIZE }
