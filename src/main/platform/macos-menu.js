'use strict'

/**
 * macOS 原生頂部選單列（Menu Bar）。
 *
 * macOS 上 Electron 必須註冊 Edit 選單角色，否則所有輸入框、Monaco、webview 裡的
 * Cmd+C / Cmd+V / Cmd+X / Cmd+A / Cmd+Z 都會失效。
 * 刻意不綁定全域 `role: 'close'`（Cmd+W），讓主視窗的分頁／瀏覽器能自行接管 Cmd+W 關閉分頁。
 */

const { app, Menu } = require('electron')

/**
 * @param {{ onSettings?: () => void, onShowMain?: () => void }} [handlers]
 */
function installMacMenu(handlers = {}) {
  if (process.platform !== 'darwin') return
  const template = [
    {
      label: app.name || 'AxonDeck',
      submenu: [
        { role: 'about', label: '關於 AxonDeck' },
        { type: 'separator' },
        {
          label: '設定…',
          accelerator: 'Cmd+,',
          click: () => handlers.onSettings?.()
        },
        { type: 'separator' },
        { role: 'services', label: '服務' },
        { type: 'separator' },
        { role: 'hide', label: '隱藏 AxonDeck' },
        { role: 'hideOthers', label: '隱藏其他' },
        { role: 'unhide', label: '顯示全部' },
        { type: 'separator' },
        { role: 'quit', label: '結束 AxonDeck' }
      ]
    },
    {
      label: '編輯',
      submenu: [
        { role: 'undo', label: '還原' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪下' },
        { role: 'copy', label: '拷貝' },
        { role: 'paste', label: '貼上' },
        { role: 'pasteAndMatchStyle', label: '貼上並符合樣式' },
        { role: 'delete', label: '刪除' },
        { role: 'selectAll', label: '全選' }
      ]
    },
    {
      label: '顯示方式',
      submenu: [
        { role: 'togglefullscreen', label: '切換全螢幕' }
      ]
    },
    {
      label: '視窗',
      role: 'windowMenu',
      submenu: [
        {
          label: '顯示主視窗',
          click: () => handlers.onShowMain?.()
        },
        { type: 'separator' },
        { role: 'minimize', label: '縮到最小' },
        { role: 'zoom', label: '縮放' },
        { type: 'separator' },
        { role: 'front', label: '全部移到最前面' }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 獨立小視窗（編輯器、彈出的瀏覽器）按 ⌘W 就關：選單沒有綁 ⌘W（主視窗要留給分頁），得自己接。
 * @param {Electron.BrowserWindow} win @param {Electron.WebContents} [contents] 焦點不在視窗本身那頁時另外給
 */
function closeOnCommandW(win, contents = win.webContents) {
  if (process.platform !== 'darwin') return
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.meta || input.control || input.alt || input.shift || input.key.toLowerCase() !== 'w') return
    event.preventDefault()
    if (!win.isDestroyed()) win.close()
  })
}

module.exports = { installMacMenu, closeOnCommandW }
