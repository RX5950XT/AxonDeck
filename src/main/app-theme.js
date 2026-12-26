'use strict'

/**
 * App 主題的唯一出口：所有獨立視窗、原生選單、檔案對話框、標題列都從這裡拿主題。
 *
 * - `pages/*.html` 的小視窗：`preload/theme-preload.js` 開頁時同步問一次、之後聽 `appTheme:changed`。
 * - 原生的東西（右鍵選單、檔案對話框、系統標題列）只分深淺：`nativeTheme.themeSource`。
 * - 視窗底色與標題列顏色：開窗時用 `themeFrame()`，之後由 `follow()` 記著一起換。
 */

const path = require('path')
const { ipcMain, nativeTheme, session, webContents } = require('electron')
const { isWindows } = require('./platform')
const { isLightTheme, normalizeTheme, themeFrame } = require('../shared/app-themes.mjs')
const { isExtensionManagerUrl } = require('../shared/browser-url.mjs')

const PRELOAD = path.join(__dirname, '../preload/theme-preload.js')

let current = 'dark'
/** 換主題時要一起換底色與標題列的視窗 @type {Set<() => void>} */
const followers = new Set()

/** 標題列右上角三顆按鈕：底透明，直接透出頁面 @param {number} height */
const overlay = (height) => ({ color: '#00000000', symbolColor: themeFrame(current).text, height })

/** @param {Electron.BrowserWindow} win @param {number} overlayHeight */
function paintFrame(win, overlayHeight) {
  const { background, window } = themeFrame(current)
  win.setBackgroundColor(window)
  if (overlayHeight) win.setTitleBarOverlay(overlay(overlayHeight))
  // 有系統標題列的視窗，這個顏色就是標題列的顏色
  else if (isWindows) win.setAccentColor(background)
}

/**
 * 讓視窗的底色與標題列跟著主題走。透明的懸浮視窗不要用（底色會蓋掉透明）。
 * @param {Electron.BrowserWindow} win
 * @param {{ overlayHeight?: number }} [opts] 自己畫標題列、右上角留給系統按鈕的視窗給高度
 */
function follow(win, { overlayHeight = 0 } = {}) {
  const repaint = () => paintFrame(win, overlayHeight)
  followers.add(repaint)
  win.on('closed', () => followers.delete(repaint))
  repaint()
}

/** @param {unknown} theme */
function set(theme) {
  current = normalizeTheme(theme)
  nativeTheme.themeSource = isLightTheme(current) ? 'light' : 'dark'
  for (const repaint of followers) repaint()
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue
    // 網站不送：只有自己的頁面（預設 session）與擴充功能管理頁
    if (contents.session === session.defaultSession || isExtensionManagerUrl(contents.getURL())) contents.send('appTheme:changed', current)
  }
}

/** 建第一扇窗之前呼叫 @param {unknown} theme */
function install(theme) {
  ipcMain.on('appTheme:get', (event) => { event.returnValue = current })
  session.defaultSession.registerPreloadScript({ id: 'axondeck-theme', type: 'frame', filePath: PRELOAD })
  set(theme)
}

module.exports = { install, set, follow, overlay, current: () => current }
