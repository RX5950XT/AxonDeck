'use strict'

/**
 * Axon 懸浮視窗（固定綁定主對話）：
 * - 固定尺寸透明視窗（不開 resizable，避開 Windows transparent × resizable 殘影地雷）
 * - 卡片靠底擺放，上方透明區域滑鼠穿透，移進卡片才接管滑鼠
 * - Windows 開啟 setContentProtection(true)，Axon 看螢幕時不會拍到懸浮視窗自己
 */

const { BrowserWindow, screen } = require('electron')
const path = require('path')

const SIZE = Object.freeze({ width: 520, height: 540 })
const MARGIN_BOTTOM = 32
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
  /** 使用者手動拖過的位置；沒拖過就跟著滑鼠所在螢幕底部居中 */
  let customPos = null
  let placing = false

  function defaultBounds() {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    return {
      x: Math.round(workArea.x + (workArea.width - SIZE.width) / 2),
      y: Math.round(workArea.y + workArea.height - SIZE.height - MARGIN_BOTTOM),
      width: SIZE.width,
      height: SIZE.height
    }
  }

  function validCustomPos(pos) {
    if (!pos) return false
    return screen.getAllDisplays().some(({ workArea }) => (
      pos.x + SIZE.width > workArea.x + 60 &&
      pos.x < workArea.x + workArea.width - 60 &&
      pos.y + SIZE.height > workArea.y + 80 &&
      pos.y < workArea.y + workArea.height - 40
    ))
  }

  function place() {
    if (!win || win.isDestroyed()) return
    const bounds = validCustomPos(customPos)
      ? { x: customPos.x, y: customPos.y, width: SIZE.width, height: SIZE.height }
      : defaultBounds()
    placing = true
    win.setBounds(bounds)
    setTimeout(() => { placing = false }, 50)
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win
    ready = false
    const bounds = defaultBounds()
    win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: true,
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

    win.on('moved', () => {
      if (placing || !win || win.isDestroyed()) return
      const { x, y } = win.getBounds()
      customPos = { x, y }
    })
    win.on('hide', () => opts.onVisibility?.(false))
    win.on('show', () => opts.onVisibility?.(true))
    win.on('closed', () => {
      win = null
      ready = false
      opts.onVisibility?.(false)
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

  function show(mode = 'type') {
    const w = ensureWindow()
    place()
    const payload = { mode, theme: opts.getTheme?.() || 'dark' }
    if (!w.isVisible()) {
      w.setIgnoreMouseEvents(false)
      w.show()
    }
    w.focus()
    if (ready) w.webContents.send('axonOverlay:show', payload)
    else pendingShow = payload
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

  function sendEvent(payload) {
    if (!win || win.isDestroyed() || !ready) return
    win.webContents.send('axon:event', payload)
  }

  function owns(event) {
    return Boolean(win && !win.isDestroyed() && event?.sender === win.webContents && event.senderFrame === event.sender.mainFrame)
  }

  function isVisible() {
    return Boolean(win && !win.isDestroyed() && win.isVisible())
  }

  function destroy() {
    if (win && !win.isDestroyed()) win.destroy()
    win = null
    ready = false
  }

  return { show, hide, toggle, setInteractive, sendEvent, owns, isVisible, destroy }
}

module.exports = { createOverlay, SIZE }
