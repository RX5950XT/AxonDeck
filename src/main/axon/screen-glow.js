'use strict'

/**
 * AI 看畫面時的螢幕四邊亮光：
 * - 透明、置頂、滑鼠全程穿透、永不搶焦點
 * - Windows 開啟 `setContentProtection(true)`，絕不進入 AI 截圖；Mac／Linux 做不到，改成拍完才亮
 * - Wayland 不開：那裡的視窗不能穿透也不能指定位置，蓋上去整個螢幕都點不到
 * - 支援「看一眼閃一下（flash）」與未來 Computer Use 用的「全程亮著（hold）」
 */

const { BrowserWindow, screen } = require('electron')
const path = require('path')
const { isDarwin, isLinux, isWindows } = require('../platform')
const { COVER_WINDOW, isWayland, keepClickThrough, showOnEverySpace, tuckAway } = require('./capture')

const PAGE = path.join(__dirname, '../../renderer/pages/axon-glow.html')
const PRELOAD = path.join(__dirname, '../../preload/axon-glow-preload.js')
const FLASH_MS = 2200
const MARK_MS = 8000

/** Linux：亮邊剛出現時還會擋滑鼠，過這麼久才確定穿透（前景操控要等它） */
const SETTLE_MS = 250

const none = () => {}
const NO_GLOW = Object.freeze({ available: false, flash: none, hold: none, mark: () => false, clearMarks: none, showCursor: none, clearCursor: none, setBanner: none, clearBanner: none, whenReady: () => Promise.resolve(), hideForCapture: () => null, stop: none, destroy: none })

function createScreenGlow() {
  if (isWayland()) return NO_GLOW
  /** @type {BrowserWindow | null} */
  let win = null
  let ready = false
  let readyWaiters = []
  let pendingMode = 'off'
  let pendingMarks = []
  let pendingCursor = null
  let pendingBanner = null
  let currentKey = ''
  /** 誰要哪一塊一直亮著（持續看畫面、前景操控）；最後加的先顯示，它收掉就亮回前一個 */
  const holds = new Map()
  let hideTimer = null
  let marksTimer = null
  let tucked = false

  function flushReadyWaiters() {
    const list = readyWaiters.splice(0)
    for (const fn of list) fn()
  }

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
    if (pendingMode !== 'off' || pendingMarks.length || pendingCursor || pendingBanner) return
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
    if (process.platform !== 'darwin') created.setMenu(null)
    if (isWindows || isDarwin) created.setContentProtection(true)
    showOnEverySpace(created)
    created.setIgnoreMouseEvents(true)
    created.setAlwaysOnTop(true, 'screen-saver')
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    created.webContents.on('will-navigate', (event) => event.preventDefault())
    created.webContents.once('did-finish-load', () => {
      if (win !== created || created.isDestroyed()) return
      ready = true
      // 會被自己的截圖拍到的平台，一直亮著時不要呼吸，免得被當成畫面有變而一直送圖
      if (!isWindows) void created.webContents.insertCSS('body[data-mode="hold"] .glow { animation: none !important }')
      if (pendingMode !== 'off') created.webContents.send('axonGlow:mode', pendingMode)
      if (pendingMarks.length) created.webContents.send('axonGlow:marks', pendingMarks)
      if (pendingCursor) created.webContents.send('axonGlow:cursor', pendingCursor)
      if (pendingBanner) created.webContents.send('axonGlow:banner', pendingBanner)
      flushReadyWaiters()
    })
    created.on('closed', () => {
      if (win !== created) return
      win = null
      ready = false
      currentKey = ''
      flushReadyWaiters()
      clearTimer()
      clearMarksTimer()
    })
    created.loadFile(PAGE).catch(() => {})
    return created
  }

  /** 顯示後要再設一次位置：剛開的視窗會被系統壓進工作區（少掉頂欄那一截） */
  function reveal(w, bounds) {
    const shown = w.isVisible()
    if (!shown) w.showInactive()
    if (isLinux && shown) return
    w.setBounds(bounds)
    if (isLinux) keepClickThrough(w)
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
    const wasMode = pendingMode
    const sameKey = win && !win.isDestroyed() && currentKey === boundsKey(bounds)
    const w = ensureWindow(bounds)
    pendingMode = mode
    reveal(w, bounds)
    if (ready) {
      if (mode === 'hold' && wasMode === 'hold' && sameKey) return
      w.webContents.send('axonGlow:mode', 'off')
      setTimeout(() => { if (win && !win.isDestroyed() && pendingMode === mode) win.webContents.send('axonGlow:mode', mode) }, 24)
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

  function flash(display, ms = FLASH_MS) {
    if (pendingMode === 'hold' && currentKey === boundsKey(resolveBounds(display))) return
    clearTimer()
    showMode(display, 'flash')
    hideTimer = setTimeout(rest, ms)
  }

  /** 一直亮著，直到同一個 `who` 叫 stop */
  function hold(display, who = 'watch') {
    holds.delete(who)
    holds.set(who, display)
    clearTimer()
    showMode(display, 'hold')
  }

  /** 閃完、畫完框、有人收掉之後：還有人要一直亮就亮回那一塊，不然使用者會以為已經沒在看了 */
  function rest() {
    clearTimer()
    const held = [...holds.values()].at(-1)
    if (held) return showMode(held, 'hold')
    pendingMode = 'off'
    if (win && !win.isDestroyed() && ready) win.webContents.send('axonGlow:mode', 'off')
    hideIfIdle()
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
    const w = ensureWindow(bounds)
    reveal(w, bounds)
    // macOS 可能把視窗往選單列下面推，要用實際的位置換算
    const at = isDarwin ? w.getBounds() : bounds
    const localMarks = abs.map((m) => ({
      left: Math.max(0, Math.round(m.left - at.x - pad)),
      top: Math.max(0, Math.round(m.top - at.y - pad)),
      width: Math.min(bounds.width, Math.round(m.width + pad * 2)),
      height: Math.min(bounds.height, Math.round(m.height + pad * 2)),
      label: m.label
    }))
    clearMarksTimer()
    pendingMarks = localMarks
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
    // Linux 換螢幕要重開亮邊視窗，剛開的那一瞬間會吃掉 AI 自己的點擊
    if (isLinux && pendingMode === 'hold' && currentKey !== boundsKey(bounds)) return
    const local = { visible: true, x: Math.round(dip.x - bounds.x), y: Math.round(dip.y - bounds.y), action }
    pendingCursor = local
    const w = ensureWindow(bounds)
    if (isLinux) reveal(w, bounds)
    else if (!w.isVisible()) w.showInactive()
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
    goHome()
  }

  /** 框畫在別塊螢幕時，亮邊視窗跟著搬過去了：框收掉要搬回來。正在拍畫面就等拍完，免得入鏡 */
  function goHome() {
    if (pendingMode === 'hold' && !tucked) rest()
    else hideIfIdle()
  }

  function stop(who = 'watch') {
    holds.delete(who)
    rest()
  }

  /** 操控到一半再看畫面時，亮邊與游標光環會蓋在目標上 */
  function hideForCapture() {
    const show = tuckAway(win)
    if (show) tucked = true
    return show && (() => {
      tucked = false
      show()
      if (isLinux && win) keepClickThrough(win)
      goHome()
    })
  }

  function setBanner(payload) {
    pendingBanner = payload ? {
      title: String(payload.title || '').slice(0, 80),
      detail: String(payload.detail || '').slice(0, 140),
      progress: Math.max(0, Math.min(100, Math.round(Number(payload.progress) || 0)))
    } : null
    if (win && !win.isDestroyed() && ready) win.webContents.send('axonGlow:banner', pendingBanner)
    if (!pendingBanner) hideIfIdle()
  }

  function clearBanner() {
    setBanner(null)
  }

  function destroy() {
    clearTimer()
    clearMarksTimer()
    holds.clear()
    pendingMode = 'off'
    pendingMarks = []
    pendingCursor = null
    pendingBanner = null
    currentKey = ''
    if (win && !win.isDestroyed()) win.destroy()
    win = null
    ready = false
  }

  return { available: true, flash, hold, mark, clearMarks, showCursor, clearCursor, setBanner, clearBanner, whenReady, hideForCapture, stop, destroy }
}

module.exports = { createScreenGlow, SETTLE_MS }
