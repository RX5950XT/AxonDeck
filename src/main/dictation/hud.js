'use strict'

/**
 * AxonDeck - 語音輸入的桌面指示器（Main Process）
 *
 * 一扇很小的懸浮視窗，貼在「滑鼠所在那一面螢幕」的底部中央，告訴使用者
 * 「現在正在聽你講話」。錄音中顯示波形、處理中顯示脈動、失敗顯示錯誤。
 *
 * 三個不可以改的地方：
 *
 * 1. **`focusable: false` ＋ `showInactive()`**：語音輸入最後是模擬 Ctrl+V 貼進
 *    「當下的前景視窗」。指示器只要搶到一次焦點，使用者的文字就會貼進這扇
 *    指示器而不是他正在打字的程式。所以它從頭到尾不准被啟用。
 * 2. **`resizable: false`**：字幕視窗那條「Windows 上透明視窗會白條殘留＋
 *    resizable 失效」的教訓，坑在 transparent × resizable 的組合。這扇是固定
 *    尺寸、由 main 用 `setBounds` 改，不走使用者拖拉，所以可以透明（要透明才
 *    有圓角藥丸外型）。
 * 3. **位置在 show 之前算好**：先 show 再移動會看到它在錯的螢幕上閃一下。
 */

const { BrowserWindow, screen } = require('electron')
const { DEV_URL } = require('../dev-url')
const { isLinux } = require('../platform')
const path = require('path')

/**
 * 視窗固定這麼大，**不隨狀態改尺寸**：藥丸本身在裡面置中、寬度由內容決定，
 * 藥丸以外的區域是透明且 `pointer-events: none`，不會擋到底下的程式。
 * 這樣就不必為了「錯誤訊息比較長」去 resize——`resizable: false` 會讓 setBounds
 * 的寬高被忽略（實測過），高度已含往上展開的翻譯選單，而為了改寬臨時開 resizable 又正好踩到
 * 「Windows 上 transparent × resizable 會出事」那條教訓。
 */
const SIZE = Object.freeze({ width: 540, height: 250 })
/** 離工作區底部的距離（避開工作列，也不要壓在最下緣） */
const MARGIN_BOTTOM = 44
/** 錯誤訊息停留多久。使用者多半正在別的程式裡，Toast 看不到，這裡是唯一會看到的地方 */
const ERROR_MS = 5000
/** 錯誤字數上限：這是要塞進一顆藥丸的，太長就截斷（頁面那邊是三行的容器） */
const MAX_ERROR_CHARS = 90

/** @type {BrowserWindow | null} */
let win = null
/** @type {NodeJS.Timeout | null} */
let hideTimer = null
let devMode = false
let preloadPath = ''
/** @type {() => object | null} 翻譯選單（語言、選項、有沒有整理模型） */
let getTranslate = () => null
/** @type {object | null} */
let translate = null
/** 頁面載好之前先把最後一次狀態存著，載好再補送（不然開窗那一瞬間的事件會掉） */
let pending = null
let ready = false

/**
 * @param {{ isDev: boolean, preload: string, getTranslate?: () => object }} opts
 */
function configure(opts) {
  devMode = opts.isDev === true
  preloadPath = String(opts.preload || '')
  if (typeof opts.getTranslate === 'function') getTranslate = opts.getTranslate
}

function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

/**
 * 底部中央的座標。純算術，才好測——`workArea` 的 x／y 在多螢幕時不是 0
 * （副螢幕在左邊時甚至是負的），直接用 width/height 算會把視窗放到主螢幕上。
 * @param {{ x: number, y: number, width: number, height: number }} workArea
 * @param {{ width: number, height: number }} size
 * @returns {{ x: number, y: number, width: number, height: number }}
 */
function hudBounds(workArea, size) {
  return {
    x: Math.round(workArea.x + (workArea.width - size.width) / 2),
    y: Math.round(workArea.y + workArea.height - size.height - MARGIN_BOTTOM),
    width: size.width,
    height: size.height
  }
}

/**
 * 把視窗擺到「滑鼠所在那一面螢幕」的底部中央。
 * 這就是「跟著滑鼠換螢幕」的全部實作：每次狀態更新都問一次游標在哪面螢幕，
 * 位置變了才動視窗；同一螢幕改解析度或工作區也要重新定位。
 */
function place() {
  if (!win || win.isDestroyed()) return
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const bounds = hudBounds(display.workArea, SIZE)
  const current = win.getBounds()
  // DPI 轉換會差一個 DIP，避免每個音訊 frame 都重移一次。
  if (Math.abs(current.x - bounds.x) <= 1 && Math.abs(current.y - bounds.y) <= 1) return
  win.setBounds(bounds)
}

function create() {
  win = new BrowserWindow({
    width: SIZE.width,
    height: SIZE.height,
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
    acceptFirstMouse: true,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: preloadPath
    }
  })
  if (process.platform !== 'darwin') win.setMenu(null)
  if (process.platform === 'darwin' && typeof win.setVisibleOnAllWorkspaces === 'function') {
    // 不加 skipTransformProcessType 的話，整個 App 的 Dock 圖示會消失
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  }
  // 整扇預設讓滑鼠穿透：CSS 的 `pointer-events: none` 擋不住 OS 層的點擊（實測透明的
  // 角落點下去還是落在這扇），錄音中就點不到底下的輸入框。游標進到藥丸才收回來（`setPointerOver`）。
  // Linux 收不到穿透時的滑鼠移動，改用 `setArea` 把視窗剪成只剩藥丸。
  if (!isLinux) win.setIgnoreMouseEvents(true, { forward: true })
  // 'screen-saver' 這一層才蓋得過全螢幕的程式；指示器沒蓋住東西就沒有用
  win.setAlwaysOnTop(true, 'screen-saver')
  // 這扇視窗沒有任何連結或導覽，一律擋掉
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  ready = false
  win.webContents.on('did-start-loading', () => { ready = false })
  win.webContents.on('did-finish-load', () => {
    ready = true
    if (pending) send(pending)
  })
  win.on('closed', () => {
    win = null
    ready = false
  })

  if (devMode) {
    win.loadURL(`${DEV_URL}/pages/dictation-hud.html`)
  } else {
    win.loadFile(path.join(__dirname, '../../renderer/pages/dictation-hud.html'))
  }
}

/**
 * 先把視窗建好（維持隱藏），第一次按右 Alt 時才不會看著一扇空白視窗等頁面載完。
 * 語音輸入一啟用就叫一次；重複呼叫是 no-op。
 */
function warm() {
  if (!win || win.isDestroyed()) create()
}

/**
 * @param {{ state: string, level?: number, message?: string }} payload
 */
function send(payload) {
  if (!win || win.isDestroyed() || !ready) return
  win.webContents.send('dictation:hud', payload)
}

/**
 * 狀態進來就更新畫面／位置／顯示與否。
 * @param {{ state?: unknown, level?: unknown, message?: unknown }} raw
 * @returns {boolean}
 */
function update(raw) {
  const state = String(raw?.state || 'idle')
  const visible = state === 'recording' || state === 'processing' || state === 'error'
  if (!visible) {
    clearHideTimer()
    pending = null
    if (win && !win.isDestroyed()) win.hide()
    return true
  }

  // 音量一秒來好幾次，選單內容只在剛出現時讀一次
  if (!win || win.isDestroyed() || !win.isVisible()) translate = getTranslate()
  const levelRaw = Number(raw?.level)
  const payload = {
    state,
    level: Number.isFinite(levelRaw) ? Math.min(1, Math.max(0, levelRaw)) : 0,
    message: state === 'error' ? String(raw?.message || '語音輸入失敗').slice(0, MAX_ERROR_CHARS) : '',
    translate
  }

  if (!win || win.isDestroyed()) create()
  pending = payload

  place()
  if (!win.isVisible()) {
    // 上次藏起來時游標可能還在藥丸上（收不到 mouseleave），重新出現一律先穿透
    setPointerOver(false)
    win.showInactive()
  }
  send(payload)

  clearHideTimer()
  if (state === 'error') hideTimer = setTimeout(() => update({ state: 'idle' }), ERROR_MS)
  return true
}

/** 使用者在膠囊上換了語言：重讀一次，膠囊上的字立刻跟著變 */
function refreshTranslate() {
  translate = getTranslate()
  if (!pending) return
  pending = { ...pending, translate }
  send(pending)
}

/**
 * `dictation:hudAction` 只准指示器自己送（它按了 ✕／✓）。
 * @param {{ sender: unknown }} event
 * @returns {boolean}
 */
function isSender(event) {
  if (!win || win.isDestroyed()) return false
  return event?.sender === win.webContents
}

/**
 * 游標在藥丸上才吃滑鼠（按得到 ✕／✓），其餘時間整扇穿透。
 * @param {boolean} over
 * @returns {boolean}
 */
function setPointerOver(over) {
  if (isLinux || !win || win.isDestroyed()) return false
  win.setIgnoreMouseEvents(!over, { forward: true })
  return true
}

/**
 * Linux：視窗只留藥丸與選單那塊，其他地方點得到底下的程式（Wayland 沒有作用）。
 * @param {string} text `x,y,寬,高`
 * @returns {boolean}
 */
function setArea(text) {
  const [x, y, width, height] = String(text).split(',').map(Number)
  const valid = [x, y, width, height].every(Number.isInteger) && width > 0 && height > 0 && width <= SIZE.width && height <= SIZE.height
  if (!isLinux || !valid || !win || win.isDestroyed()) return false
  win.setShape([{ x, y, width, height }])
  return true
}

function close() {
  clearHideTimer()
  pending = null
  if (win && !win.isDestroyed()) win.destroy()
  win = null
}

module.exports = {
  configure, warm, update, refreshTranslate, isSender, setPointerOver, setArea, close, hudBounds,
  SIZE, MARGIN_BOTTOM, MAX_ERROR_CHARS
}
