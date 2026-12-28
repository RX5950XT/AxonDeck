'use strict'

/**
 * Axon Computer Use 統一協調引擎：
 * 1. 前景跨螢幕接管（透過自家 Rust `axondeck-probe cua`）：
 *    - 支援多螢幕負座標＋混合 DPI、批次連招（點擊／雙擊／右鍵／拖曳／滾輪／中英文輸入／熱鍵）
 *    - 啟動期間自動點亮操作中螢幕邊框＋發光滑鼠游標光環＋點擊波紋＋頂部即時動作 HUD 膠囊
 *    - 使用者一動真滑鼠、按鍵、打字或點 HUD 紅鈕，毫秒級立刻中止並歸還控制權；使用者再開口之前，那個對話不能再動前景
 *    - macOS 要「輔助使用」權限；Linux 只有 X11 桌面做得到（Wayland 不讓程式送滑鼠鍵盤）
 * 2. 背景非侵入桌面視窗直控（可多視窗並行、不移動實體滑鼠、不搶焦點）：
 *    - Windows：`PrintWindow` 截圖＋UIA 元素樹＋UIA `Invoke`/`SetValue`／`PostMessage`
 *    - macOS：desktopCapturer 截圖＋輔助使用（AX）；Linux：Composite 截圖＋AT-SPI
 *    - 看不見的獨立桌面：Windows `CreateDesktop`、Linux `Xvfb`，macOS 沒有
 * 3. 背景瀏覽器多開並行槽（`cua-browser.js`，附 PiP 偷看）
 * 4. 零常駐開銷：沒用時不啟動 probe 也不建 HUD 視窗，閒置 90 秒自動回收；對話收工後隱藏桌面五分鐘沒人用就關
 */

const { BrowserWindow, nativeImage, powerMonitor, screen, shell, systemPreferences } = require('electron')
const { spawn } = require('child_process')
const { resolveProbeExe } = require('../native-probe')
const { isDarwin, isLinux, isWindows } = require('../platform')
const { fail } = require('../user-error')
const { getSources, isWayland, pickSource, toDipRect, toScreenRect, waitStill } = require('./capture')
const { sortDisplays } = require('./displays')
const { currentDisplay, displayByName, pressables } = require('./screen')
const { SETTLE_MS } = require('./screen-glow')
const { createCuaHud } = require('./cua-hud')
const { createCuaBrowserPool } = require('./cua-browser')

const IDLE_STOP_MS = 90_000
const DESKTOP_IDLE_MS = 5 * 60_000
const CALL_TIMEOUT_MS = 20_000
/** 喊停不排在連招後面，原生端馬上會回；等不到就別讓使用者一直等 */
const DISARM_TIMEOUT_MS = 3000
const MAC_SHOT_SIDE = 1280
/** 跟 Windows 原生端（cua_look.rs）一樣多 */
const MAX_ITEMS = 200
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 操作完要看畫面時：`minMs` 內不下定論（按下去要一下才有反應），最多等到 `maxMs`；載入好就提早回來 */
const PEEK = { minMs: 0, maxMs: 2000 }
const AFTER_ACT = { minMs: 450, maxMs: 2500 }
const AFTER_LOAD = { minMs: 900, maxMs: 5000 }
/** 背景視窗按下去之後，等它反應一下再讀 */
const BACKGROUND_SETTLE_MS = 250
const LAUNCH_WAIT_MS = 5000
/** 網頁一個東西都沒有：可能還沒好，也可能本來就是空的，最多多等這麼久（跟 cua_look.rs 一樣） */
const EMPTY_PAGE_MS = 1500
/** 使用者正在用要操作的那個視窗：最多等他停手這麼久 */
const USER_BUSY_MS = 3000
/** 背景動作做完後，狀態膠囊再留多久 */
const HUD_LINGER_MS = 4000
/** 還給使用者之後滑鼠跑了這麼遠，就是他自己在用了 */
const TAKEN_PX = 14

/** 使用者怎麼插手的 */
const ABORT_WHY = Object.freeze({
  mouse: '動了滑鼠', click: '按了滑鼠鍵或滾輪', key: '按了鍵盤', esc: '按了 Esc', hud: '按了停止鈕', lost: '的滑鼠鍵盤盯不到了'
})

/** 被使用者打斷：講清楚停在哪、接下來該怎麼做，模型才不會重試或換個方法繼續搶 */
const tookOver = (reason, where) => fail('USER_ABORTED',
  `使用者${ABORT_WHY[reason] || '喊停'}，已經停手，滑鼠鍵盤還給他了（${where}）。不要再動前景，也不要換別的方法接著做；用一兩句話說做到哪、還剩什麼，等他說繼續。`)

/**
 * 最後的 wait 多半是「等它載入」：換成邊等邊看，好了就走。
 * type 的 clear／submit 拆成按鍵，跟背景瀏覽器同一套寫法。
 */
function planForeground(actions) {
  // `step`＝模型寫的第幾步；拆開之後失敗了，才說得出是它的哪一步
  const steps = actions.map((act, i) => ({ ...act, step: i + 1 }))
  let waited = 0
  while (steps.at(-1)?.op === 'wait') waited += Number(steps.pop().ms) || 200
  const list = steps.flatMap(({ clear, submit, ...act }) => (act.op !== 'type' ? [act] : [
    ...(clear ? [{ op: 'key', combo: isDarwin ? 'Cmd+A' : 'Ctrl+A', step: act.step }] : []),
    act,
    ...(submit ? [{ op: 'key', combo: 'Enter', step: act.step }] : [])
  ]))
  const last = list.at(-1)
  const opens = last?.op === 'key' && /^(enter|return|f5)$/i.test(String(last.combo || '').trim())
  const base = opens || waited ? AFTER_LOAD : AFTER_ACT
  // 只是再等一下：Windows 看得出網頁還在不在載入，好了就能走；其他平台只看畫面有沒有在動，要多給一點時間
  const justWait = isWindows && waited && !list.length
  return { list, waited, settle: { minMs: justWait ? 0 : base.minMs, maxMs: Math.max(base.maxMs, Math.min(waited, 8000)) } }
}

/** 連招要多久：等待與打字的時間要另外加上去，不然做到一半就會被當成沒反應 */
const batchTimeout = (actions) => actions.reduce((sum, { op, ms, text }) => sum + (op === 'wait' ? Math.min(5000, Number(ms) || 200) : 0) + String(text || '').length * 30, CALL_TIMEOUT_MS)

/** 一步一步送；中途失敗要講前面做到哪，不然模型整串重來，字會打兩次 */
async function runEach(acts, send) {
  const results = []
  for (const act of acts) {
    try {
      results.push(await send(act))
    } catch (error) {
      const why = error?.userMessage || error?.message || String(error)
      throw results.length ? fail(error?.code || 'CUA_ERR', `第 ${results.length + 1} 步失敗（前面 ${results.length} 步已經做了，不要重做）：${why}`) : error
    }
  }
  return results
}

/** 原生端給的像素 → JPEG */
function toJpeg(shot, quality) {
  if (!shot?.bgraBase64 || !(shot.width > 0 && shot.height > 0)) return ''
  const image = nativeImage.createFromBitmap(Buffer.from(shot.bgraBase64, 'base64'), { width: shot.width, height: shot.height })
  return image.isEmpty() ? '' : image.toJPEG(quality).toString('base64')
}

/** macOS 的原生小程式不拍視窗，由 Electron 拍；其他平台拿回來的是像素 */
async function shootMacWindow(hwnd) {
  const found = (await getSources({ types: ['window'], thumbnailSize: { width: MAC_SHOT_SIDE, height: MAC_SHOT_SIDE } }))
    .find((item) => item.id.split(':')[1] === String(hwnd))
  return found && !found.thumbnail.isEmpty() ? { title: found.name, jpegBase64: found.thumbnail.toJPEG(78).toString('base64') } : null
}

/** 模型常把 fg_act 的寫法（op、id）用在背景動作上；直接攤開會蓋掉指令自己的名稱與編號 */
function toWindowAct({ id, op, ...rest }) {
  const act = { ...rest, index: rest.index ?? id, action: rest.action ?? op }
  // 沒給位置的點擊，原生端會點在視窗正中央
  if (!['click', 'rclick'].includes(act.action) || (Number.isFinite(act.x) && Number.isFinite(act.y))) return act
  if (act.action === 'click' && act.index) return { ...act, action: 'invoke' }
  throw fail('NO_TARGET', act.action === 'click' ? 'click 要給 x、y，或改用 invoke 指定元件編號' : 'rclick 要給 x、y')
}
/** 先全部檢查過再送，不會做到一半才發現後面的寫錯 */
const toWindowActs = (actions) => (Array.isArray(actions) ? actions.slice(0, 12) : []).map(toWindowAct)

/**
 * @param {{ getGlow: () => any, getPreferredDisplay?: () => any, onAbort?: (reason: string, owner: string) => void,
 *   aroundCapture?: <T>(fn: () => Promise<T>) => Promise<T> }} deps
 *   `aroundCapture`＝Mac／Linux 拍螢幕前先收起自家視窗、拍完放回（Windows 有內容保護，直接拍）；`owner`＝發起前景操控的對話，可能是空的
 */
function createCua({ getGlow, getPreferredDisplay, onAbort, aroundCapture = (fn) => fn() } = {}) {
  let child = null
  let readyPromise = null
  let nextId = 1
  let idleTimer = null
  let fgActive = false
  let fgDisplay = null
  let fgText = ''
  let fgOwner = ''
  /** 正在送動作，還是停在兩步之間等模型想 */
  let fgRunning = false
  /** 被使用者打斷的對話 → 原因：使用者再開口之前不准動前景 @type {Map<string, string>} */
  const halted = new Map()
  /** 最後一次還給使用者時滑鼠在哪；同一輪又要動手時，用來看他是不是已經在用了 */
  let rested = null
  let deskTimer = null
  /** 對話都收工了，只剩背景的東西還開著 */
  let resting = false
  let bgWinCount = 0
  let bgWinText = ''
  let hiddenDesktops = 0
  let lastAbortReason = ''
  let askedAccess = false
  /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
  const pending = new Map()

  const browsers = createCuaBrowserPool({
    onChange: (active) => {
      if (active) resting = false
      syncHud()
    }
  })
  const hud = createCuaHud({
    // 已經沒有人在操控，按下去只是收東西，不要跟對話說「使用者中止了」
    onStop: () => void (resting && !fgActive ? closeBackground() : abortAll('hud')),
    onTogglePip: () => { browsers.togglePip(); syncHud() }
  })

  /** 背景看一眼、按一下各不到一秒：膠囊晚幾秒再收，不然會一直閃，也按不到停止 */
  let lingerTimer = null
  const stopLinger = () => { clearTimeout(lingerTimer); lingerTimer = null }

  function syncHud({ linger = false } = {}) {
    const brCount = browsers.count()
    const totalBg = brCount + bgWinCount + hiddenDesktops
    if (fgActive || totalBg > 0) stopLinger()
    else if (linger || (lingerTimer && !resting)) {
      lingerTimer ||= setTimeout(() => { stopLinger(); syncHud() }, HUD_LINGER_MS)
      return
    }
    if (fgActive) {
      hud.update({
        mode: 'foreground',
        badge: totalBg > 0 ? `前景操控 · 背景×${totalBg}` : 'AI 操控中',
        text: fgText || '正在操作桌面…',
        hasPip: brCount > 0,
        pipOpen: browsers.isPipOpen()
      }, fgDisplay)
      return
    }
    if (totalBg > 0) {
      const brList = browsers.list()
      const label = brList[0]?.status || bgWinText || (hiddenDesktops > 0 ? `隱藏桌面運行中（${hiddenDesktops} 張）` : '背景任務運行中…')
      hud.update(resting ? {
        mode: 'background',
        done: true,
        badge: '已完成',
        text: `${totalBg} 個背景視窗還開著，五分鐘沒用會自動關`,
        hasPip: brCount > 0,
        pipOpen: browsers.isPipOpen()
      } : {
        mode: 'background',
        badge: totalBg > 1 ? `背景並行 ×${totalBg}` : '背景運行中',
        text: label,
        hasPip: brCount > 0,
        pipOpen: browsers.isPipOpen()
      }, getPreferredDisplay?.() || screen.getPrimaryDisplay())
      return
    }
    stopLinger()
    hud.hide()
  }

  function clearIdle() {
    if (!idleTimer) return
    clearTimeout(idleTimer)
    idleTimer = null
  }

  function scheduleIdle() {
    clearIdle()
    if (fgActive || bgWinCount > 0 || hiddenDesktops > 0) return
    idleTimer = setTimeout(() => stopProbe(), IDLE_STOP_MS)
  }

  function stopProbe() {
    clearIdle()
    const proc = child
    child = null
    readyPromise = null
    // 隱藏桌面由那支程式開的，它結束就跟著收掉了
    hiddenDesktops = 0
    clearTimeout(deskTimer)
    deskTimer = null
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.reject(fail('CUA_STOPPED', 'Computer Use 引擎已停止'))
    }
    pending.clear()
    if (proc) {
      try { proc.stdin?.write('{"op":"quit"}\n') } catch { /* ignore */ }
      try { proc.stdin?.end() } catch { /* ignore */ }
      setTimeout(() => { try { if (!proc.killed) proc.kill() } catch { /* ignore */ } }, 300)
    }
  }

  /** 這台電腦准不准操控別的程式：先問清楚再亮邊框，不要閃一下才說不行 */
  function checkAccess({ foreground = false } = {}) {
    if (foreground && isWayland()) {
      throw fail('WAYLAND', 'Wayland 桌面不讓程式控制滑鼠鍵盤，不能前景操控。請改用隱藏桌面（desktop_*）、背景視窗（bg_*）或背景瀏覽器 cua_browser。')
    }
    if (!isDarwin) return
    // 第一次由系統跳出詢問，並把 AxonDeck 放進清單
    const trusted = systemPreferences.isTrustedAccessibilityClient(!askedAccess)
    askedAccess = true
    if (!trusted) throw fail('NO_ACCESSIBILITY', '還不能操控別的程式：請使用者到「系統設定 › 隱私權與安全性 › 輔助使用」打開 AxonDeck，再試一次。')
  }

  function ensureProbe() {
    if (child && readyPromise) {
      clearIdle()
      return readyPromise
    }
    const exe = resolveProbeExe()
    if (!exe) return Promise.reject(fail('NO_PROBE', '缺少原生執行元件 axondeck-probe'))

    readyPromise = new Promise((resolve, reject) => {
      const proc = spawn(exe, ['cua'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      child = proc
      let buf = ''
      let settled = false
      // 引擎剛好結束時寫進去會 EPIPE；沒接的話整個 App 會跳錯，原因由 close 回報
      proc.stdin.on('error', () => {})
      // 一筆可能好幾 MB，中文字會剛好被切在兩段中間
      proc.stdout.setEncoding('utf8')
      const bootTimer = setTimeout(() => {
        if (!settled) { settled = true; stopProbe(); reject(fail('CUA_TIMEOUT', 'Computer Use 引擎啟動逾時')) }
      }, 5000)

      proc.stdout.on('data', (chunk) => {
        buf += chunk
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          let msg
          try { msg = JSON.parse(line) } catch { continue }
          if (msg.type === 'ready') {
            if (!settled) { settled = true; clearTimeout(bootTimer); resolve(proc) }
          } else if (msg.type === 'cursor') {
            if (fgActive) getGlow().showCursor(msg.x, msg.y, msg.action || 'move')
          } else if (msg.type === 'abort') {
            // 剛好在收尾時動了滑鼠：已經不是操控中了
            if (!fgActive) continue
            handleAbort(msg.reason || 'user')
            // Windows 自己已經停止監看；再送一次會把使用者正按著的滑鼠鍵放開
            if (isWindows) scheduleIdle()
            else void disarm()
          } else if (msg.id && pending.has(msg.id)) {
            const entry = pending.get(msg.id)
            pending.delete(msg.id)
            clearTimeout(entry.timer)
            if (msg.ok) entry.resolve(msg.data)
            else {
              const stopped = /^ABORTED(?::(\d+))?$/.exec(msg.error)
              entry.reject(stopped
                ? tookOver(lastAbortReason, stopped[1] ? `停在這一串的第 ${stopped[1]} 步，它前面的都做完了` : '動作做完了，還沒看結果')
                : fail('CUA_ERR', String(msg.error || '操作失敗')))
            }
          }
        }
      })

      proc.once('error', (err) => {
        if (!settled) { settled = true; clearTimeout(bootTimer); reject(err) }
        if (child === proc) { stopProbe(); syncHud() }
      })
      proc.once('close', () => {
        if (!settled) { settled = true; clearTimeout(bootTimer); reject(fail('CUA_EXIT', 'Computer Use 引擎意外結束')) }
        if (child === proc) { stopProbe(); syncHud() }
      })
    })
    return readyPromise
  }

  async function callProbe(op, payload = {}, timeoutMs = CALL_TIMEOUT_MS) {
    const proc = await ensureProbe()
    return new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(fail('CUA_TIMEOUT', `Computer Use 指令逾時（${op}）`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        proc.stdin.write(`${JSON.stringify({ ...payload, id, op })}\n`)
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        reject(err)
      }
    })
  }

  /** 停手、放開所有按鍵、不再盯著使用者的滑鼠 */
  async function disarm() {
    if (child) await callProbe('disarm', {}, DISARM_TIMEOUT_MS).catch((error) => console.error('[axon] cua disarm:', error?.userMessage || error))
    scheduleIdle()
  }

  function endForeground() {
    if (fgActive) rested = { owner: fgOwner, at: screen.getCursorScreenPoint() }
    fgActive = false
    fgText = ''
    fgOwner = ''
    fgDisplay = null
    const glow = getGlow()
    glow.clearCursor()
    glow.stop('cua')
    syncHud()
  }

  function handleAbort(reason) {
    const owner = fgOwner
    if (fgActive) halted.set(owner, reason)
    lastAbortReason = reason
    endForeground()
    onAbort?.(reason, owner)
  }

  /** 使用者又開口了：這個對話可以再動前景 */
  function allow(owner) {
    // 使用者接著說「繼續」：這一輪還會用到隱藏桌面，收工時再重新起算
    clearTimeout(deskTimer)
    deskTimer = null
    halted.delete(owner)
    if (rested?.owner === owner) rested = null
  }

  /** 沒給 `owner` 就是不管誰在操控 */
  const isForegroundActive = (owner) => fgActive && (!owner || owner === fgOwner)

  /** 前景操控收掉；給了 `owner` 而現在是別的對話在操控，就不動它 */
  async function releaseForeground(owner) {
    if (!isForegroundActive(owner)) return
    endForeground()
    await disarm()
  }

  /**
   * 對話收工：歸還滑鼠，隱藏桌面沒人再用就五分鐘後關（背景瀏覽器自己會計時）
   * @param {boolean} othersBusy 別的對話還在用電腦：背景的東西是它的，不算收工
   */
  function releaseThread(threadId, othersBusy) {
    void releaseForeground(threadId)
    allow(threadId)
    if (othersBusy) return
    if (hiddenDesktops > 0) deskTimer ||= setTimeout(() => void closeDesktops(), DESKTOP_IDLE_MS)
    resting = !fgActive && bgWinCount === 0
    syncHud()
  }

  async function closeDesktops() {
    clearTimeout(deskTimer)
    deskTimer = null
    if (!child) return
    for (const { desktop } of await refreshDesktopCount()) {
      await callProbe('desktop_close', { desktop }).catch((error) => console.error('[axon] cua desktop_close:', error?.userMessage || error))
    }
    await refreshDesktopCount()
  }

  async function closeBackground() {
    stopLinger()
    browsers.closeAll()
    await closeDesktops()
    bgWinCount = 0
    bgWinText = ''
    syncHud()
    scheduleIdle()
  }

  async function abortAll(reason = 'user') {
    handleAbort(reason)
    await disarm()
    await closeBackground()
    return true
  }

  /** 把 DIP 座標或 0..1000 螢幕相對座標換算成實體像素（跨螢幕＋不同 DPI 精準對位） */
  function toPhysicalPoint(dipX, dipY) {
    if (typeof screen.dipToScreenPoint === 'function') {
      const pt = screen.dipToScreenPoint({ x: Math.round(dipX), y: Math.round(dipY) })
      return { x: Math.round(pt.x), y: Math.round(pt.y) }
    }
    return { x: Math.round(dipX), y: Math.round(dipY) }
  }

  /** 實體像素的這一點在哪一塊螢幕（macOS 本來就是同一套座標） */
  function displayAt({ x, y }) {
    const at = { x: Math.round(x), y: Math.round(y) }
    return screen.getDisplayNearestPoint(typeof screen.screenToDipPoint === 'function' ? screen.screenToDipPoint(at) : at)
  }

  /** 「螢幕2」「左邊螢幕」，只寫「2」「左邊」也認。看不懂就講清楚，不要默默換一塊去點 */
  function resolveDisplay(name, preferredDisplayId = null) {
    const said = String(name || '').trim().replace(/^(?:monitor|display)\s*/i, '螢幕')
    if (!said) return currentDisplay(preferredDisplayId)
    const display = displayByName(said, preferredDisplayId) || displayByName(`${said}螢幕`, preferredDisplayId)
    if (!display) throw fail('NO_SCREEN', `看不懂「${name}」是哪塊螢幕，請用「螢幕1」「螢幕2」、「主螢幕」或「左邊螢幕」這種說法。`)
    return display
  }

  /**
   * 前景取圖＋按鈕清單（不需先叫 look_at_screen）。Windows 由原生端等畫面穩定後一次交出；
   * Mac／Linux 自己連拍比對，再走 Electron 截圖。`follow`＝改看最前面的視窗所在的螢幕。
   */
  async function observeForeground({ glow = true, settle = PEEK, follow = false, displayName = '', preferredDisplayId = null, withElements = true } = {}) {
    checkAccess({ foreground: true })
    const display = resolveDisplay(displayName, preferredDisplayId)
    const flash = (target) => { if (glow) getGlow().flash(target, 1400) }
    if (!isWindows) {
      const seen = await observeStill(display, { settle, follow, withElements })
      // 這兩個平台的截圖會拍到亮邊，拍完才亮
      flash(seen.display)
      return seen
    }
    flash(display)
    const { bounds } = display
    const at = toPhysicalPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    const seen = await callProbe('look', { ...at, follow, ...settle })
    scheduleIdle()
    const shown = displayAt({ x: seen.x + 40, y: seen.y + 40 })
    // 獨佔全螢幕的遊戲用這個方法拍會是全黑，換 Electron 的拍法
    if (seen.blank) return observeByElectron(shown, withElements, { front: seen.front, settled: seen.settled })
    return describeShot(shown, { items: seen.items, settled: seen.settled, waitedMs: seen.waitedMs, front: seen.front, jpegBase64: toJpeg(seen, 74) })
  }

  /** 截圖附上它是哪一塊螢幕、最前面的視窗在哪 */
  function describeShot(display, { front, ...shot }) {
    const displays = sortDisplays(screen.getAllDisplays())
    const numberOf = ({ id }) => displays.findIndex((d) => d.id === id) + 1
    const { x, y, width, height } = display.bounds
    return {
      screen: numberOf(display) || 1,
      totalScreens: displays.length,
      display,
      rect: { x, y, width, height },
      ...(front ? { front: { title: front.title, screen: numberOf(displayAt(front)) } } : {}),
      ...shot
    }
  }

  const frontWindow = () => callProbe('front').catch((error) => { console.error('[axon] cua front:', error?.userMessage || error); return null })

  /** Mac／Linux：等畫面不動了再拍；開網址、切視窗之後要跟到新視窗所在的那塊螢幕 */
  async function observeStill(display, { settle, follow, withElements }) {
    const watched = fgActive && fgRunning
    const locate = async () => {
      if (watched && !fgActive) throw tookOver(lastAbortReason, '動作做完了，還沒看結果')
      const front = follow && await frontWindow()
      return front ? displayAt(front) : display
    }
    const isLoading = async (waitedMs) => {
      const page = await callProbe('page').catch((error) => { console.error('[axon] cua page:', error?.userMessage || error); return null })
      return Boolean(page && (page.busy || (page.empty && waitedMs < EMPTY_PAGE_MS)))
    }
    const still = await waitStill(locate, settle, isLoading)
    const seen = await observeByElectron(still.display, withElements, { front: await frontWindow(), settled: still.settled })
    scheduleIdle()
    return seen
  }

  /** 截圖跟按鈕清單同時開始，才是同一個畫面 */
  async function observeByElectron(display, withElements, extra) {
    const { x, y, width, height } = toScreenRect(display.bounds)
    const [sources, { items }] = await Promise.all([
      aroundCapture(() => getSources({ types: ['screen'], thumbnailSize: { width: 1280, height: 1280 } })),
      withElements ? pressables(['screen', x, y, x + width, y + height].map(String)) : { items: [] }
    ])
    const source = pickSource(sources, display)
    if (!source || source.thumbnail.isEmpty()) throw fail('CAPTURE_FAILED', '拍不到前景螢幕畫面')
    return describeShot(display, {
      ...extra,
      items: items.slice(0, MAX_ITEMS).map((item, i) => ({ id: i + 1, ...item })),
      jpegBase64: source.thumbnail.toJPEG(74).toString('base64')
    })
  }

  function describeBatch(actions) {
    const first = actions[0]
    if (!first) return '執行桌面操作…'
    const map = {
      click: '點擊目標',
      double_click: '雙擊目標',
      right_click: '右鍵點擊',
      drag: '拖曳操作',
      scroll: '捲動畫面',
      type: `輸入「${String(first.text || '').slice(0, 14)}」`,
      key: `按下 ${first.combo || ''}`,
      move: '移動游標',
      focus: '切換視窗',
      wait: '等待畫面回應'
    }
    const base = first.label ? `${map[first.op] || first.op}「${String(first.label).slice(0, 16)}」` : (map[first.op] || first.op)
    return actions.length > 1 ? `${base}（共 ${actions.length} 步連招）` : base
  }

  /** 滑鼠鍵盤只有一份：使用者插手了、別的對話正在用、上一串還沒做完，都不能動手 */
  function claimForeground(owner) {
    if (!fgActive && rested?.owner === owner) {
      const now = screen.getCursorScreenPoint()
      if (Math.abs(now.x - rested.at.x) + Math.abs(now.y - rested.at.y) > TAKEN_PX) halted.set(owner, 'mouse')
    }
    if (halted.has(owner)) throw tookOver(halted.get(owner), '這一串沒有做')
    if (fgActive && fgOwner !== owner) throw fail('FG_BUSY', '另一個對話正在操控滑鼠鍵盤，等它做完再來。')
    if (fgRunning) throw fail('FG_BUSY', '上一串動作還沒做完，等它回報再送下一串。')
  }

  /** 動作裡 0..1000 的相對位置換成 `base` 這塊的實體像素 */
  function toPixels(act, base) {
    const at = (x, y) => (Number.isFinite(Number(x)) && Number.isFinite(Number(y))
      ? toPhysicalPoint(base.x + (Number(x) / 1000) * base.width, base.y + (Number(y) / 1000) * base.height)
      : null)
    const [from, to] = act.op === 'drag' ? [at(act.x1, act.y1), at(act.x2, act.y2)] : []
    if (from && to) return { ...act, x1: from.x, y1: from.y, x2: to.x, y2: to.y }
    return { ...act, ...at(act.x, act.y) }
  }

  async function sendBatch(actions) {
    hud.setClickThrough(true)
    try {
      return await callProbe('batch', { actions }, batchTimeout(actions))
    } finally {
      hud.setClickThrough(false)
    }
  }

  /**
   * 執行前景跨螢幕批次動作：
   * 每個動作可用 { x, y }（0..1000 相對 rect 或指定螢幕）或直接給已換算好的實體座標；
   * `url` 用使用者平常的瀏覽器開網址（已登入的那個），不用找工作列、分頁、網址列
   */
  async function runForeground({ actions, rect, displayName, preferredDisplayId = null, summary, url = '', keepArmed = false, observeAfter = true, owner = '' } = {}) {
    const asked = Array.isArray(actions) ? actions : []
    if (!asked.length && !url) throw fail('EMPTY_ACTIONS', '請至少提供一個動作，或給 url')
    if (url && asked.length) throw fail('BAD_ACTION', 'url 與 actions 分兩次送：先開網址，看到畫面再操作')
    if (url && !/^https?:\/\//i.test(url)) throw fail('BAD_URL', '網址必須以 http:// 或 https:// 開頭')
    checkAccess({ foreground: true })
    claimForeground(owner)
    lastAbortReason = ''
    const baseRect = rect && rect.width > 10 && rect.height > 10 ? rect : resolveDisplay(displayName, preferredDisplayId).bounds
    const centerDisplay = screen.getDisplayNearestPoint({
      x: Math.round(baseRect.x + baseRect.width / 2),
      y: Math.round(baseRect.y + baseRect.height / 2)
    })

    const plan = planForeground(asked.slice(0, 16))
    // 不回傳畫面時沒有人幫忙看，等待就照字面等
    const steps = !observeAfter && plan.waited ? [...plan.list, { op: 'wait', ms: plan.waited }] : plan.list
    const mapped = steps.map((act) => toPixels(act, baseRect))

    const wasActive = fgActive
    const glowIsNew = !wasActive || fgDisplay?.id !== centerDisplay.id
    fgActive = true
    fgRunning = true
    fgOwner = owner
    resting = false
    fgDisplay = centerDisplay
    fgText = String(summary || '').trim() || (url ? '開啟網頁…' : describeBatch(asked))
    const glowInst = getGlow()
    glowInst.hold(centerDisplay, 'cua')
    syncHud()

    try {
      // 一定要等亮邊與頂部 HUD 視窗載入並繪製出畫面再動滑鼠，避免視窗還沒亮就開始搶控制權
      await Promise.all([glowInst.whenReady(700), hud.whenReady(700)])
      const settle = isLinux ? (glowIsNew ? SETTLE_MS : 0) : (glowIsNew ? 220 : 0)
      if (settle) await new Promise((resolve) => setTimeout(resolve, settle))
      if (fgActive) await callProbe('arm')
      // 等的時候使用者可能已經按了停止
      if (!fgActive) throw tookOver(lastAbortReason, '這一串沒有做')
      if (url) await shell.openExternal(url)
      const res = mapped.length ? await sendBatch(mapped) : { done: url ? 1 : 0 }
      let after = null
      if (observeAfter && fgActive && !lastAbortReason) {
        const follow = Boolean(url) || mapped.some(({ op }) => op === 'focus')
        const settle = url ? AFTER_LOAD : plan.settle
        after = await observeForeground({ preferredDisplayId: centerDisplay.id, glow: false, settle, follow }).catch((error) => {
          if (error?.code !== 'USER_ABORTED') console.error('[axon] cua look:', error?.userMessage || error)
          return null
        })
        // 新視窗開在別塊螢幕：亮邊跟過去
        if (after?.display && after.display.id !== centerDisplay.id && fgActive && keepArmed) {
          fgDisplay = after.display
          glowInst.hold(after.display, 'cua')
          syncHud()
        }
      }
      if (!keepArmed) {
        // 先解除中止 hook，讓使用者立刻拿回滑鼠，同時保留亮邊、點擊波紋與 HUD 短暫收尾可見
        await disarm()
        if (!after) await new Promise((resolve) => setTimeout(resolve, 420))
        if (fgActive) endForeground()
      }
      // 剛做完就被打斷：也要讓模型知道，不能當成順利做完
      if (lastAbortReason) throw tookOver(lastAbortReason, '這一串做完了')
      return { ...res, ...(after ? { afterShot: after } : {}) }
    } catch (error) {
      // 等到真的停手才回報，不然模型重來時兩串動作會疊在一起
      await releaseForeground()
      throw error
    } finally {
      fgRunning = false
    }
  }

  /** 背景視窗清單（不搶焦點） */
  async function listWindows() {
    const res = await callProbe('list_windows')
    scheduleIdle()
    return res?.windows || []
  }

  /** 背景觀測指定視窗（截圖轉 JPEG ＋ 互動元素樹，零滑鼠干擾） */
  async function observeWindow(hwnd, { withImage = true } = {}) {
    checkAccess()
    resting = false
    bgWinCount += 1
    bgWinText = `背景讀取視窗 #${hwnd}`
    syncHud()
    try {
      const [els, shot] = await Promise.all([
        callProbe('win_elements', { hwnd: Number(hwnd) }),
        withImage ? (isDarwin ? shootMacWindow(hwnd) : callProbe('win_shot', { hwnd: Number(hwnd) })).catch(() => null) : Promise.resolve(null)
      ])
      const jpegBase64 = shot?.jpegBase64 || toJpeg(shot, 78)
      return {
        hwnd: Number(hwnd),
        title: els.title || shot?.title || '',
        // 拿這張圖的編號去畫框或前景點擊時，那邊收的是 Electron 的座標
        rect: els.rect ? toDipRect(els.rect) : null,
        items: els.items || [],
        ...(els.note ? { note: els.note } : {}),
        ...(jpegBase64 ? { jpegBase64 } : {})
      }
    } finally {
      bgWinCount = Math.max(0, bgWinCount - 1)
      syncHud({ linger: true })
      scheduleIdle()
    }
  }

  /** 做完順手看一眼，省掉模型再問一次；視窗被關掉就看不到，不算失敗 */
  async function peekAfter(observe) {
    await pause(BACKGROUND_SETTLE_MS)
    return observe().catch(() => null)
  }

  /** 背景操作指定視窗（元件的按下／填值或直接送按鍵，完全不動真滑鼠） */
  async function actWindow(hwnd, actions = [], { observeAfter = false, withImage = true } = {}) {
    const res = await runWindowActs(hwnd, actions)
    const after = observeAfter ? await peekAfter(() => observeWindow(hwnd, { withImage })) : null
    return after ? { ...res, after } : res
  }

  /** 使用者正在用這個視窗就等他停手，不然兩邊會同時改同一個地方 */
  async function waitForUser(hwnd) {
    // Wayland 不說誰在最前面，閒置時間也永遠是 0，問了只會一直卡住
    if (isWayland()) return
    const until = Date.now() + USER_BUSY_MS
    // 正在 AxonDeck 自己的視窗打字不算（Mac／X11 會把懸浮視窗底下那個回報成最前面）
    while (!BrowserWindow.getFocusedWindow() && powerMonitor.getSystemIdleTime() < 1 && (await frontWindow())?.hwnd === Number(hwnd)) {
      if (Date.now() >= until) {
        scheduleIdle()
        throw fail('USER_BUSY', '使用者正在用這個視窗，這次沒有做。先告訴他，等他用完或說繼續再做，不要一直重試。')
      }
      await pause(300)
    }
  }

  async function runWindowActs(hwnd, actions) {
    checkAccess()
    await waitForUser(hwnd)
    resting = false
    bgWinCount += 1
    bgWinText = `背景操作視窗 #${hwnd}`
    syncHud()
    try {
      const clean = toWindowActs(actions)
      if (isWindows && clean.length > 1) {
        const res = await callProbe('win_batch', { hwnd: Number(hwnd), actions: clean }, CALL_TIMEOUT_MS + clean.length * 3000)
        return { hwnd: Number(hwnd), results: res?.results || [] }
      }
      const results = await runEach(clean, (act) => callProbe('win_action', { ...act, hwnd: Number(hwnd) }))
      return { hwnd: Number(hwnd), results }
    } finally {
      bgWinCount = Math.max(0, bgWinCount - 1)
      syncHud({ linger: true })
      scheduleIdle()
    }
  }

  async function refreshDesktopCount() {
    const res = await callProbe('desktop_list').catch(() => ({ desktops: [] }))
    hiddenDesktops = Array.isArray(res?.desktops) ? res.desktops.length : 0
    syncHud()
    scheduleIdle()
    return res?.desktops || []
  }

  /** 在看不見的獨立桌面（Windows CreateDesktop、Linux Xvfb）建立槽、啟動系統軟體、觀察或背景操作（絕不跳到實體螢幕） */
  async function hiddenDesktop({ action, desktop = 'desk1', command = '', args = '', hwnd, actions = [], withImage = true, observeAfter = false } = {}) {
    const observe = (id) => hiddenDesktop({ action: 'desktop_observe', desktop, hwnd: id, withImage })
    resting = false
    clearTimeout(deskTimer)
    deskTimer = null
    if (action === 'desktop_list') return { desktops: await refreshDesktopCount() }
    if (action === 'desktop_create') {
      const res = await callProbe('desktop_create', { desktop })
      bgWinText = `隱藏桌面 ${res.desktop} 已就緒`
      await refreshDesktopCount()
      return res
    }
    if (action === 'desktop_launch') {
      const listOpen = async () => (await callProbe('desktop_windows', { desktop }).catch(() => null))?.windows || []
      const before = new Set((await listOpen()).map((win) => win.hwnd))
      const res = await callProbe('desktop_launch', { desktop, command, args })
      bgWinText = `隱藏桌面 ${res.desktop} 啟動 ${command}`
      await refreshDesktopCount()
      if (!observeAfter) return res
      // 等視窗出來就直接看，省掉「列視窗」「看一眼」兩輪
      const until = Date.now() + LAUNCH_WAIT_MS
      while (Date.now() < until) {
        const windows = await listOpen()
        const opened = windows.find((win) => !before.has(win.hwnd))
        if (opened) return { ...res, windows, after: await peekAfter(() => observe(opened.hwnd)) }
        await pause(150)
      }
      return { ...res, windows: await listOpen(), note: `${LAUNCH_WAIT_MS / 1000} 秒內沒有新視窗` }
    }
    if (action === 'desktop_windows') {
      return callProbe('desktop_windows', { desktop })
    }
    if (action === 'desktop_observe') {
      bgWinText = `隱藏桌面 ${desktop} 讀取視窗`
      syncHud()
      const [els, shot] = await Promise.all([
        callProbe('desktop_elements', { desktop, hwnd: Number(hwnd) }),
        withImage ? callProbe('desktop_shot', { desktop, hwnd: Number(hwnd) }).catch(() => null) : Promise.resolve(null)
      ])
      const jpegBase64 = toJpeg(shot, 78)
      return {
        desktop,
        hwnd: Number(hwnd),
        title: els.title || shot?.title || '',
        items: els.items || [],
        ...(els.note ? { note: els.note } : {}),
        ...(jpegBase64 ? { jpegBase64 } : {})
      }
    }
    if (action === 'desktop_act') {
      bgWinText = `隱藏桌面 ${desktop} 操作視窗`
      syncHud()
      const results = await runEach(toWindowActs(actions), (act) => callProbe('desktop_action', { ...act, desktop, hwnd: Number(hwnd) }))
      const after = observeAfter ? await peekAfter(() => observe(hwnd)) : null
      return { desktop, hwnd: Number(hwnd), results, ...(after ? { after } : {}) }
    }
    if (action === 'desktop_close') {
      const res = await callProbe('desktop_close', { desktop })
      await refreshDesktopCount()
      return res
    }
    throw fail('BAD_ACTION', `不支援的隱藏桌面動作：${action}`)
  }

  /** Mac／Linux 拍畫面前收起狀態膠囊與子母畫面，回傳「恢復」 */
  function hideForCapture() {
    const shows = [hud.hideForCapture(), ...browsers.hideForCapture()].filter(Boolean)
    return shows.length ? () => shows.forEach((show) => show()) : null
  }

  function shutdown() {
    fgActive = false
    bgWinCount = 0
    hiddenDesktops = 0
    stopProbe()
    browsers.closeAll()
    hud.destroy()
  }

  return {
    observeForeground,
    runForeground,
    releaseForeground,
    releaseThread,
    allow,
    listWindows,
    observeWindow,
    actWindow,
    hiddenDesktop,
    browsers,
    abortAll,
    hideForCapture,
    shutdown,
    isForegroundActive
  }
}

module.exports = { createCua, planForeground, ABORT_WHY }
