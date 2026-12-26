'use strict'

/**
 * 多螢幕框選截圖：
 * 先為每塊螢幕拍下高清靜態底圖並鋪上全螢幕置頂框選疊層，
 * 拖曳放開後依實體像素比例精準裁切並回傳 JPEG data URL。
 */

const { BrowserWindow, ipcMain, screen } = require('electron')
const path = require('path')
const { isLinux } = require('../platform')
const { COVER_WINDOW, getSources, isWayland, pickSource, showOnEverySpace } = require('./capture')

const PAGE = path.join(__dirname, '../../renderer/pages/axon-snip.html')
const PRELOAD = path.join(__dirname, '../../preload/axon-snip-preload.js')
const MAX_EDGE = 1600
const JPEG_QUALITY = 86

let active = null

/** Wayland：要拍哪裡已經由使用者在系統視窗選好，直接帶進來 */
async function snipByChoice() {
  const [source] = await getSources({ types: ['screen', 'window'], thumbnailSize: { width: MAX_EDGE, height: MAX_EDGE } })
  if (!source || source.thumbnail.isEmpty()) return null
  const { width, height } = source.thumbnail.getSize()
  return { url: `data:image/jpeg;base64,${source.thumbnail.toJPEG(JPEG_QUALITY).toString('base64')}`, width, height }
}

async function snipScreen() {
  if (active) active.finish(null)
  if (isWayland()) return snipByChoice()
  const displays = screen.getAllDisplays()
  const maxW = Math.max(...displays.map((d) => Math.round(d.bounds.width * (d.scaleFactor || 1))))
  const maxH = Math.max(...displays.map((d) => Math.round(d.bounds.height * (d.scaleFactor || 1))))
  const sources = await getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.min(3840, maxW), height: Math.min(2160, maxH) }
  })

  const shots = new Map()
  for (const display of displays) {
    const src = pickSource(sources, display, displays)
    if (src && !src.thumbnail.isEmpty()) shots.set(String(display.id), { display, image: src.thumbnail })
  }
  if (!shots.size) return null

  return new Promise((resolve) => {
    const windows = []
    let settled = false

    const cleanup = () => {
      ipcMain.removeListener('axonSnip:done', onDone)
      ipcMain.removeListener('axonSnip:cancel', onCancel)
      for (const win of windows) {
        if (!win.isDestroyed()) win.destroy()
      }
      windows.length = 0
      if (active?.finish === finish) active = null
    }

    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    const owns = (event) => windows.some((w) => !w.isDestroyed() && w.webContents === event.sender)

    const onCancel = (event) => {
      if (owns(event)) finish(null)
    }

    const onDone = (event, rect) => {
      if (!owns(event) || !rect) return
      const entry = shots.get(String(rect.displayId || ''))
      if (!entry) { finish(null); return }
      const size = entry.image.getSize()
      const vw = Math.max(1, Number(rect.viewW) || entry.display.bounds.width)
      const vh = Math.max(1, Number(rect.viewH) || entry.display.bounds.height)
      const sx = size.width / vw
      const sy = size.height / vh
      const x = Math.max(0, Math.min(size.width - 1, Math.round(Number(rect.x) * sx)))
      const y = Math.max(0, Math.min(size.height - 1, Math.round(Number(rect.y) * sy)))
      const width = Math.max(1, Math.min(size.width - x, Math.round(Number(rect.width) * sx)))
      const height = Math.max(1, Math.min(size.height - y, Math.round(Number(rect.height) * sy)))
      let cropped = entry.image.crop({ x, y, width, height })
      const cSize = cropped.getSize()
      if (Math.max(cSize.width, cSize.height) > MAX_EDGE) {
        cropped = cropped.resize({
          [cSize.width >= cSize.height ? 'width' : 'height']: MAX_EDGE,
          quality: 'best'
        })
      }
      const url = `data:image/jpeg;base64,${cropped.toJPEG(JPEG_QUALITY).toString('base64')}`
      finish({ url, width: cSize.width, height: cSize.height })
    }

    active = { finish }
    ipcMain.on('axonSnip:done', onDone)
    ipcMain.on('axonSnip:cancel', onCancel)

    const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    for (const [id, { display, image }] of shots) {
      const win = new BrowserWindow({
        x: Math.round(display.bounds.x),
        y: Math.round(display.bounds.y),
        width: Math.round(display.bounds.width),
        height: Math.round(display.bounds.height),
        show: false,
        frame: false,
        transparent: false,
        backgroundColor: '#000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: isLinux,
        skipTaskbar: true,
        hasShadow: false,
        alwaysOnTop: true,
        // macOS：不加的話，在別塊螢幕開始拖的第一下會被吃掉
        acceptFirstMouse: true,
        ...COVER_WINDOW,
        // 桌面有頂欄時一般視窗會被擠開，只有全螢幕蓋得滿；不透明的無框視窗又會多出幾點隱形邊框
        ...(isLinux ? { fullscreen: true, transparent: true } : {}),
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          preload: PRELOAD
        }
      })
      if (process.platform !== 'darwin') win.setMenu(null)
      showOnEverySpace(win)
      win.setAlwaysOnTop(true, 'screen-saver')
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (event) => event.preventDefault())
      win.webContents.once('did-finish-load', () => {
        if (settled || win.isDestroyed()) return
        win.webContents.send('axonSnip:init', {
          displayId: id,
          image: `data:image/jpeg;base64,${image.toJPEG(90).toString('base64')}`
        })
        if (display.id === cursorDisplay.id) {
          win.show()
          win.focus()
        } else {
          win.showInactive()
        }
      })
      win.on('closed', () => { if (!settled) finish(null) })
      win.loadFile(PAGE).catch(() => finish(null))
      windows.push(win)
    }
  })
}

module.exports = { snipScreen }
