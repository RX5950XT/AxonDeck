'use strict'

/**
 * Axon 懸浮視窗（固定綁定主對話）：
 * - 固定在螢幕底部中央（不可自由拖動），單螢幕穩穩不動，多螢幕跟隨滑鼠或扭頭切換到對應螢幕底部中央
 * - 固定尺寸透明視窗（不開 resizable，避開 Windows transparent × resizable 殘影地雷）
 * - 卡片靠底擺放，上方透明區域滑鼠穿透，移進卡片才接管滑鼠
 * - Windows 開啟 setContentProtection(true)，Axon 看螢幕時不會拍到懸浮視窗自己；Mac／Linux 拍之前先收起來（hideForCapture）
 * - Linux 沒有「穿透但仍收得到滑鼠移動」，X11 改用 setShape 只留卡片那塊；Wayland 位置由桌面決定，標題列可自己拖
 */

const { BrowserWindow, screen } = require('electron')
const path = require('path')
const { isDarwin, isLinux, isWindows } = require('../platform')
const { isWayland, showOnEverySpace } = require('./capture')

const SIZE = Object.freeze({ width: 540, height: 620 })
const MARGIN_BOTTOM = 24
const PAGE = path.join(__dirname, '../../renderer/pages/axon-overlay.html')
const PRELOAD = path.join(__dirname, '../../preload/axon-overlay-preload.js')

/**
 * @param {{ onVisibility?: (visible: boolean) => void }} [opts]
 */
function createOverlay(opts = {}) {
  /** @type {BrowserWindow | null} */
  let win = null
  let ready = false
  let pendingShow = null
  let currentDisplayId = null
  let pinnedDisplayId = null
  /** 扭頭跟隨最後移到哪塊；功能關掉就忘記，使用者手動拖的才一直記著 */
  let followedDisplayId = null
  let dragTimer = null
  /** 正在為了截圖暫時收起來，不算使用者關掉 */
  let capturing = false

  function resolveDisplay(display) {
    if (display) return display
    const all = screen.getAllDisplays()
    if (pinnedDisplayId != null) {
      const kept = all.find((d) => d.id === pinnedDisplayId)
      if (kept) return kept
      pinnedDisplayId = null
    }
    const followed = followedDisplayId != null && all.find((d) => d.id === followedDisplayId)
    if (followed) return followed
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

  function placeOn(display, force = false) {
    if (!win || win.isDestroyed()) return
    const { displayId, bounds } = boundsFor(display)
    currentDisplayId = displayId
    const cur = win.getBounds()
    if (!force && Math.abs(cur.x - bounds.x) <= 1 && Math.abs(cur.y - bounds.y) <= 1) return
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
    if (isWayland() || !win || win.isDestroyed() || screen.getAllDisplays().length <= 1) return
    stopDragTimer()
    dragTimer = setInterval(() => {
      if (!win || win.isDestroyed() || !win.isVisible()) { stopDragTimer(); return }
      const target = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      if (target && target.id !== currentDisplayId) {
        pinnedDisplayId = target.id
        placeOn(target)
        opts.onManualMove?.(target.id)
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
      movable: isWayland(),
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
    if (isWindows || isDarwin) win.setContentProtection(true)
    showOnEverySpace(win)
    if (!isLinux) win.setIgnoreMouseEvents(true, { forward: true })
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())

    win.on('hide', () => {
      stopDragTimer()
      if (capturing) return
      opts.onVisibility?.(false)
      opts.onHide?.()
    })
    win.on('show', () => { if (!capturing) opts.onVisibility?.(true) })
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
    const payload = { mode, wake: Boolean(extra?.wake) }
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
    pinnedDisplayId = null
    followedDisplayId = display.id
    placeOn(display)
  }

  const forgetFollowed = () => { followedDisplayId = null }

  /** 螢幕拔掉、改解析度或縮放後重新擺好；原本那塊不在了就換到釘住的或滑鼠所在的那塊。Wayland 位置由桌面決定 */
  function relocate() {
    if (isWayland() || !isVisible()) return
    placeOn(screen.getAllDisplays().find((d) => d.id === currentDisplayId) || null, true)
  }

  function hide() {
    if (!win || win.isDestroyed()) return
    win.hide()
  }

  function toggle(mode = 'type') {
    if (win && !win.isDestroyed() && win.isVisible()) hide()
    else show(mode)
  }

  /**
   * 截圖前先收起來，回傳「恢復」；Windows 有內容保護、Wayland 拍什麼由使用者選，都不用收。
   * @returns {(() => void) | null}
   */
  function hideForCapture() {
    if (isWindows || isWayland() || !win || win.isDestroyed() || !win.isVisible()) return null
    const w = win
    if (isDarwin) {
      w.setOpacity(0)
      return () => { if (!w.isDestroyed()) w.setOpacity(1) }
    }
    const focused = w.isFocused()
    const bounds = w.getBounds()
    capturing = true
    w.hide()
    return () => {
      if (!w.isDestroyed()) {
        if (focused) w.show()
        else w.showInactive()
        w.setBounds(bounds)
      }
      capturing = false
    }
  }

  /** Linux：只有卡片那塊收得到滑鼠，其他地方點到底下的程式（Wayland 沒有作用） */
  function setCard(rect) {
    if (!isLinux || !win || win.isDestroyed()) return
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((key) => Math.round(Number(rect?.[key]) || 0))
    if (width > 20 && height > 20) win.setShape([{ x, y, width, height }])
  }

  function setInteractive(on) {
    if (isLinux || !win || win.isDestroyed()) return
    win.setIgnoreMouseEvents(!on, { forward: true })
  }

  function sendEvent(payload) {
    if (!win || win.isDestroyed() || !ready) return
    win.webContents.send('axon:event', payload)
  }

  function sendVoice(payload) {
    if (!win || win.isDestroyed() || !ready) return
    win.webContents.send('axonOverlay:voice', payload)
  }

  function sendGaze(payload) {
    if (!win || win.isDestroyed() || !ready) return
    win.webContents.send('axonOverlay:gaze', payload)
  }

  function getCurrentDisplayId() {
    return currentDisplayId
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

  return { show, hide, toggle, moveToDisplay, forgetFollowed, relocate, dragDisplay, getCurrentDisplayId, hideForCapture, setCard, setInteractive, sendEvent, sendVoice, sendGaze, owns, isVisible, destroy }
}

module.exports = { createOverlay, SIZE }
