'use strict'

/** 擷取畫面時三平台不一樣的地方：來源對螢幕、macOS 權限、Wayland 只能由使用者挑、自家視窗。 */

const { BrowserWindow, desktopCapturer, screen, shell, systemPreferences } = require('electron')
const { detectDisplayServer } = require('../dictation/hotkey')
const { isDarwin, isLinux, isWindows } = require('../platform')
const { PRIVACY_PANES } = require('../platform/darwin')
const { fail } = require('../user-error')

const ID_RANGE = 2 ** 32
/** 螢幕編號超過 2^53 時 JS 存不準，尾數會差幾號 */
const ID_SLACK = 8

/** Wayland：不能指定拍哪裡（系統會跳視窗讓使用者選）、不能把視窗放到指定位置、也不能讓滑鼠穿透 */
const isWayland = () => isLinux && detectDisplayServer().display === 'wayland'

let paneOpened = false

/** @param {Electron.SourcesOptions} options */
async function getSources(options) {
  const denied = isDarwin && systemPreferences.getMediaAccessStatus('screen') !== 'granted'
  try {
    // macOS 還沒給權限也要叫一次，系統才會跳出詢問並把 AxonDeck 放進清單
    return await desktopCapturer.getSources({ fetchWindowIcons: false, ...options })
  } catch (error) {
    if (denied) {
      if (!paneOpened) void shell.openExternal(PRIVACY_PANES.screen)
      paneOpened = true
      throw fail('NO_SCREEN_PERMISSION', '看不到畫面：請到「系統設定 › 隱私權與安全性 › 螢幕與系統錄音」打開 AxonDeck，再重新開啟 App')
    }
    console.error('[axon] capture:', error?.message || error)
    throw fail('CAPTURE_FAILED', isWayland() ? '沒有拿到畫面：要在系統跳出的分享視窗選一個螢幕或視窗' : '拍不到畫面，再試一次')
  }
}

/**
 * 這塊螢幕是哪一個來源。Windows／macOS 編號會完全相同；
 * X11 的 Electron 只留編號的低 32 位，用最接近的那個；只有一塊螢幕就不用比。
 * @param {Electron.DesktopCapturerSource[]} sources @param {Electron.Display} display
 */
function pickSource(sources, display, displays = screen.getAllDisplays()) {
  const same = sources.find((item) => item.display_id === String(display.id))
  if (same || !isLinux) return same
  const gap = (item) => (item.display_id ? Math.abs((display.id % ID_RANGE) - Number(item.display_id)) : ID_RANGE)
  const near = [...sources].sort((a, b) => gap(a) - gap(b))[0]
  if (near && gap(near) < ID_SLACK) return near
  return sources.length === 1 && displays.length === 1 ? sources[0] : undefined
}

/** AxonDeck 自己的視窗編號（來源 id 的中段） */
const ownWindowIds = () => new Set(BrowserWindow.getAllWindows().map((win) => win.getMediaSourceId().split(':')[1]))

/** 實際像素 → Electron 的座標。macOS 本來就是同一套座標 */
function toDipRect(rect) {
  if (typeof screen.screenToDipRect === 'function') return screen.screenToDipRect(null, rect)
  if (typeof screen.screenToDipPoint !== 'function') return rect
  const from = screen.screenToDipPoint({ x: rect.x, y: rect.y })
  const to = screen.screenToDipPoint({ x: rect.x + rect.width, y: rect.y + rect.height })
  return { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y }
}

/** Electron 的座標 → 實際像素（Linux 只有「點」的換算） */
function toScreenRect(rect) {
  if (typeof screen.dipToScreenRect === 'function') return screen.dipToScreenRect(null, rect)
  if (typeof screen.dipToScreenPoint !== 'function') return rect
  const from = screen.dipToScreenPoint({ x: rect.x, y: rect.y })
  const to = screen.dipToScreenPoint({ x: rect.x + rect.width, y: rect.y + rect.height })
  return { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y }
}

/** 蓋滿整塊螢幕的浮動視窗：macOS 沒這幾項會被選單列往下推，還會把 App 叫到前面 */
const COVER_WINDOW = isDarwin ? { type: 'panel', enableLargerThanScreen: true, roundedCorners: false } : {}

/** 在每個桌面空間與別人的全螢幕上都看得到；不加 skipTransformProcessType 的話 Dock 圖示會消失 */
function showOnEverySpace(win) {
  if (isDarwin) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
}

/**
 * 拍畫面前先收起自己的提示視窗，回傳「恢復」；Windows 有內容保護，不用收。
 * @param {BrowserWindow | null} win @returns {(() => void) | null}
 */
function tuckAway(win) {
  if (isWindows || !win || win.isDestroyed() || !win.isVisible()) return null
  if (isDarwin) win.setOpacity(0)
  else win.hide()
  return () => {
    if (win.isDestroyed()) return
    if (isDarwin) win.setOpacity(1)
    else win.showInactive()
  }
}

module.exports = { isWayland, getSources, pickSource, ownWindowIds, toDipRect, toScreenRect, COVER_WINDOW, showOnEverySpace, tuckAway }
