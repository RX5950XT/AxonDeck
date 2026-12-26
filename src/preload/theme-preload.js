'use strict'

/**
 * 獨立小視窗（`pages/*.html`）共用：把 App 主題寫到 `<html data-theme>`，換主題時即時跟著換；
 * 平台寫到 `data-platform`（themes.css 的 Mac 字體靠它）。
 * 由 `main/app-theme.js` 掛在預設 session，新加的視窗只要引用 `styles/themes.css` 就會跟著主題走。
 * 主視窗與功能頁自己管主題（`scripts/app.js`），這裡不碰。
 */
/* global document, location, MutationObserver */
const { ipcRenderer } = require('electron')

function paint(theme) {
  if (document.documentElement) {
    Object.assign(document.documentElement.dataset, { theme, platform: process.platform })
    return
  }
  // preload 比 HTML 早跑，等 <html> 一出現就寫（在第一次畫之前，不會先閃深色）
  new MutationObserver((_records, observer) => {
    if (!document.documentElement) return
    observer.disconnect()
    paint(current)
  }).observe(document, { childList: true })
}

let current = 'dark'
if (location.pathname.includes('/pages/')) {
  current = ipcRenderer.sendSync('appTheme:get')
  paint(current)
  ipcRenderer.on('appTheme:changed', (_event, theme) => {
    current = theme
    paint(theme)
  })
}
