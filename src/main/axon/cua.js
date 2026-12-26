'use strict'

/**
 * Axon Computer Use 統一協調引擎：
 * 1. 前景跨螢幕接管（透過自家 Rust `axondeck-probe cua`）：
 *    - 支援多螢幕負座標＋混合 DPI、批次連招（點擊／雙擊／右鍵／拖曳／滾輪／中英文輸入／熱鍵）
 *    - 啟動期間自動點亮操作中螢幕邊框＋發光滑鼠游標光環＋點擊波紋＋頂部即時動作 HUD 膠囊
 *    - 使用者一動真滑鼠、按 Esc 或點 HUD 紅鈕，毫秒級立刻中止並歸還控制權
 *    - macOS 要「輔助使用」權限；Linux 只有 X11 桌面做得到（Wayland 不讓程式送滑鼠鍵盤）
 * 2. 背景非侵入桌面視窗直控（可多視窗並行、不移動實體滑鼠、不搶焦點）：
 *    - Windows：`PrintWindow` 截圖＋UIA 元素樹＋UIA `Invoke`/`SetValue`／`PostMessage`
 *    - macOS：desktopCapturer 截圖＋輔助使用（AX）；Linux：Composite 截圖＋AT-SPI
 *    - 看不見的獨立桌面：Windows `CreateDesktop`、Linux `Xvfb`，macOS 沒有
 * 3. 背景瀏覽器多開並行槽（`cua-browser.js`，最多 4 條獨立網頁線程同時跑，附 PiP 偷看）
 * 4. 零常駐開銷：沒用時不啟動 probe 也不建 HUD 視窗，閒置 90 秒自動回收
 */

const { nativeImage, screen, shell, systemPreferences } = require('electron')
const { spawn } = require('child_process')
const { resolveProbeExe } = require('../native-probe')
const { isDarwin, isLinux, isWindows } = require('../platform')
const { fail } = require('../user-error')
const { getSources, isWayland, pickSource, toDipRect, toScreenRect } = require('./capture')
const { SETTLE_MS } = require('./screen-glow')
const { createCuaHud } = require('./cua-hud')
const { createCuaBrowserPool } = require('./cua-browser')

const IDLE_STOP_MS = 90_000
const CALL_TIMEOUT_MS = 20_000
const MAC_SHOT_SIDE = 1280
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 操作完要看畫面時：`minMs` 內不下定論（按下去要一下才有反應），最多等到 `maxMs`；載入好就提早回來 */
const PEEK = { minMs: 0, maxMs: 2000 }
const AFTER_ACT = { minMs: 450, maxMs: 2500 }
const AFTER_LOAD = { minMs: 900, maxMs: 5000 }
/** 背景視窗按下去之後，等它反應一下再讀 */
const BACKGROUND_SETTLE_MS = 250
const LAUNCH_WAIT_MS = 5000

/**
 * 最後的 wait 多半是「等它載入」：換成邊等邊看，好了就走。
 * type 的 clear／submit 拆成按鍵，跟背景瀏覽器同一套寫法。
 */
function planForeground(actions) {
  const steps = [...actions]
  let waited = 0
  while (steps.at(-1)?.op === 'wait') waited += Number(steps.pop().ms) || 200
  const list = steps.flatMap(({ clear, submit, ...act }) => (act.op !== 'type' ? [act] : [
    ...(clear ? [{ op: 'key', combo: isDarwin ? 'Cmd+A' : 'Ctrl+A' }] : []),
    act,
    ...(submit ? [{ op: 'key', combo: 'Enter' }] : [])
  ]))
  const last = list.at(-1)
  const opens = last?.op === 'key' && /^(enter|return|f5)$/i.test(String(last.combo || '').trim())
  const base = opens || waited ? AFTER_LOAD : AFTER_ACT
  return { list, waited, settle: { minMs: waited && !list.length ? 0 : base.minMs, maxMs: Math.max(base.maxMs, Math.min(waited, 8000)) } }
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

/** @param {{ getGlow: () => any, getTheme?: () => string, getPreferredDisplay?: () => any, onAbort?: (reason: string) => void }} deps */
function createCua({ getGlow, getTheme, getPreferredDisplay, onAbort } = {}) {
  let child = null
  let readyPromise = null
  let nextId = 1
  let idleTimer = null
  let fgActive = false
  let fgDisplay = null
  let fgText = ''
  let bgWinCount = 0
  let bgWinText = ''
  let hiddenDesktops = 0
  let lastAbortReason = ''
  let askedAccess = false
  /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
  const pending = new Map()

  const browsers = createCuaBrowserPool({ onChange: syncHud })
  const hud = createCuaHud({
    getTheme,
    onStop: () => void abortAll('hud'),
    onTogglePip: () => { browsers.togglePip(); syncHud() }
  })

  function syncHud() {
    const brCount = browsers.count()
    const totalBg = brCount + bgWinCount + hiddenDesktops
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
      hud.update({
        mode: 'background',
        badge: totalBg > 1 ? `背景並行 ×${totalBg}` : '背景運行中',
        text: label,
        hasPip: brCount > 0,
        pipOpen: browsers.isPipOpen()
      }, getPreferredDisplay?.() || screen.getPrimaryDisplay())
      return
    }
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
            handleAbort(msg.reason || 'user')
            // Windows 自己已經停止監看；再送一次會把使用者正按著的滑鼠鍵放開
            if (!isWindows) void callProbe('disarm').catch(() => {})
            scheduleIdle()
          } else if (msg.id && pending.has(msg.id)) {
            const entry = pending.get(msg.id)
            pending.delete(msg.id)
            clearTimeout(entry.timer)
            if (msg.ok) entry.resolve(msg.data)
            else entry.reject(fail(msg.error === 'ABORTED' ? 'USER_ABORTED' : 'CUA_ERR', msg.error === 'ABORTED' ? '使用者已中止 Computer Use（動了滑鼠或按下 Esc）' : String(msg.error || '操作失敗')))
          }
        }
      })

      proc.once('error', (err) => {
        if (!settled) { settled = true; clearTimeout(bootTimer); reject(err) }
        if (child === proc) stopProbe()
      })
      proc.once('close', () => {
        if (!settled) { settled = true; clearTimeout(bootTimer); reject(fail('CUA_EXIT', 'Computer Use 引擎意外結束')) }
        if (child === proc) stopProbe()
      })
    })
    return readyPromise
  }

  async function callProbe(op, payload = {}) {
    const proc = await ensureProbe()
    return new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(fail('CUA_TIMEOUT', `Computer Use 指令逾時（${op}）`))
      }, CALL_TIMEOUT_MS)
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

  function handleAbort(reason) {
    lastAbortReason = reason
    fgActive = false
    fgText = ''
    fgDisplay = null
    const glow = getGlow()
    glow.clearCursor()
    glow.stop()
    syncHud()
    onAbort?.(reason)
  }

  function releaseForeground() {
    if (!fgActive) return
    fgActive = false
    fgText = ''
    fgDisplay = null
    const glow = getGlow()
    glow.clearCursor()
    glow.stop()
    syncHud()
    if (child) void callProbe('disarm').catch(() => {})
    scheduleIdle()
  }

  async function abortAll(reason = 'user') {
    handleAbort(reason)
    if (child) {
      await callProbe('disarm').catch(() => {})
      const list = await callProbe('desktop_list').catch(() => ({ desktops: [] }))
      for (const d of (list?.desktops || [])) await callProbe('desktop_close', { desktop: d.desktop }).catch(() => {})
    }
    browsers.closeAll()
    bgWinCount = 0
    hiddenDesktops = 0
    bgWinText = ''
    syncHud()
    scheduleIdle()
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

  /** 由左到右：螢幕1、螢幕2… */
  const orderedDisplays = () => [...screen.getAllDisplays()].sort((a, b) => {
    const dx = a.bounds.x - b.bounds.x
    return Math.abs(dx) > 60 ? dx : a.bounds.y - b.bounds.y
  })

  function resolveDisplay(name, preferredDisplayId = null) {
    const ordered = orderedDisplays()
    const m = String(name || '').match(/(\d+)/)
    if (m) {
      const idx = Number(m[1]) - 1
      if (ordered[idx]) return ordered[idx]
    }
    if (preferredDisplayId != null) {
      const pref = ordered.find((d) => d.id === preferredDisplayId)
      if (pref) return pref
    }
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  }

  /**
   * 前景取圖＋按鈕清單（不需先叫 look_at_screen）。Windows 由原生端等畫面穩定後一次交出；
   * 其他平台固定等 `minMs` 再走 Electron 截圖。`follow`＝改看最前面的視窗所在的螢幕。
   */
  async function observeForeground({ glow = true, settle = PEEK, follow = false, ...where } = {}) {
    checkAccess({ foreground: true })
    const display = resolveDisplay(where.displayName, where.preferredDisplayId)
    if (glow) getGlow().flash(display, 1400)
    if (!isWindows) {
      await pause(settle.minMs)
      return observeByElectron(where)
    }
    const { bounds } = display
    const at = toPhysicalPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    const seen = await callProbe('look', { ...at, follow, ...settle })
    scheduleIdle()
    // 獨佔全螢幕的遊戲用這個方法拍會是全黑，換 Electron 的拍法
    if (seen.blank) return observeByElectron(where)
    const displays = orderedDisplays()
    const screenAt = (x, y) => displays.find(({ bounds: b }) => {
      const dip = screen.screenToDipPoint({ x: Math.round(x), y: Math.round(y) })
      return dip.x >= b.x && dip.x < b.x + b.width && dip.y >= b.y && dip.y < b.y + b.height
    })
    const shown = screenAt(seen.x + 40, seen.y + 40) || display
    const frontAt = seen.front && screenAt(seen.front.x, seen.front.y)
    const image = nativeImage.createFromBitmap(Buffer.from(seen.bgraBase64, 'base64'), { width: seen.width, height: seen.height })
    return {
      screen: displays.findIndex((d) => d.id === shown.id) + 1,
      totalScreens: displays.length,
      display: shown,
      rect: { x: shown.bounds.x, y: shown.bounds.y, width: shown.bounds.width, height: shown.bounds.height },
      items: seen.items,
      settled: seen.settled,
      waitedMs: seen.waitedMs,
      ...(seen.front ? { front: { title: seen.front.title, screen: frontAt ? displays.indexOf(frontAt) + 1 : 0 } } : {}),
      jpegBase64: image.toJPEG(74).toString('base64')
    }
  }

  async function observeByElectron({ displayName = '', preferredDisplayId = null, withElements = true } = {}) {
    const rawDisplays = screen.getAllDisplays()
    const ordered = orderedDisplays()
    const display = resolveDisplay(displayName, preferredDisplayId)
    const sources = await getSources({ types: ['screen'], thumbnailSize: { width: 1280, height: 1280 } })
    const source = pickSource(sources, display, rawDisplays)
    if (!source || source.thumbnail.isEmpty()) throw fail('CAPTURE_FAILED', '拍不到前景螢幕畫面')
    const jpg = source.thumbnail.toJPEG(74).toString('base64')
    const idx = ordered.findIndex((d) => d.id === display.id) + 1
    let items = []
    if (withElements) {
      const exe = resolveProbeExe()
      if (exe) {
        const { runProbe } = require('../native-probe')
        const { x, y, width, height } = toScreenRect(display.bounds)
        const out = await runProbe(exe, ['ui-elements', 'screen', String(x), String(y), String(x + width), String(y + height)], { timeoutMs: 1400 }).catch(() => '')
        const rows = out.toString().split(/\r?\n/).filter(Boolean).map((line) => {
          const [kind, l, t, r, b, ...rest] = line.split('\t')
          return { kind, name: rest.join(' ').trim().slice(0, 50), sides: [l, t, r, b].map(Number) }
        })
        const [fl, ft, fr, fb] = rows.shift()?.sides || []
        if (fr > fl && fb > ft) {
          const part = (v, a, b) => Math.round(Math.min(1, Math.max(0, (v - a) / (b - a))) * 1000)
          items = rows.slice(0, 180).map(({ kind, name, sides: [x1, y1, x2, y2] }, i) => ({
            id: i + 1, kind, name, box: [part(x1, fl, fr), part(y1, ft, fb), part(x2, fl, fr), part(y2, ft, fb)]
          }))
        }
      }
    }
    return {
      screen: idx || 1,
      totalScreens: ordered.length,
      rect: { x: Math.round(display.bounds.x), y: Math.round(display.bounds.y), width: Math.round(display.bounds.width), height: Math.round(display.bounds.height) },
      items,
      jpegBase64: jpg
    }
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

  /**
   * 執行前景跨螢幕批次動作：
   * 每個動作可用 { x, y }（0..1000 相對 rect 或指定螢幕）或直接給已換算好的實體座標；
   * `url` 用使用者平常的瀏覽器開網址（已登入的那個），不用找工作列、分頁、網址列
   */
  async function runForeground({ actions, rect, displayName, preferredDisplayId = null, summary, url = '', keepArmed = false, observeAfter = true } = {}) {
    const asked = Array.isArray(actions) ? actions : []
    if (!asked.length && !url) throw fail('EMPTY_ACTIONS', '請至少提供一個動作，或給 url')
    if (url && asked.length) throw fail('BAD_ACTION', 'url 與 actions 分兩次送：先開網址，看到畫面再操作')
    if (url && !/^https?:\/\//i.test(url)) throw fail('BAD_URL', '網址必須以 http:// 或 https:// 開頭')
    checkAccess({ foreground: true })
    lastAbortReason = ''
    const baseRect = rect && rect.width > 10 && rect.height > 10 ? rect : resolveDisplay(displayName, preferredDisplayId).bounds
    const centerDisplay = screen.getDisplayNearestPoint({
      x: Math.round(baseRect.x + baseRect.width / 2),
      y: Math.round(baseRect.y + baseRect.height / 2)
    })

    const plan = planForeground(asked.slice(0, 16))
    // 不回傳畫面時沒有人幫忙看，等待就照字面等
    const steps = !observeAfter && plan.waited ? [...plan.list, { op: 'wait', ms: plan.waited }] : plan.list
    const mapped = steps.map((a) => {
      const next = { ...a }
      if (a.op === 'drag' && Number.isFinite(Number(a.x1)) && Number.isFinite(Number(a.y1)) && Number.isFinite(Number(a.x2)) && Number.isFinite(Number(a.y2))) {
        const p1 = toPhysicalPoint(baseRect.x + (Number(a.x1) / 1000) * baseRect.width, baseRect.y + (Number(a.y1) / 1000) * baseRect.height)
        const p2 = toPhysicalPoint(baseRect.x + (Number(a.x2) / 1000) * baseRect.width, baseRect.y + (Number(a.y2) / 1000) * baseRect.height)
        next.x1 = p1.x; next.y1 = p1.y; next.x2 = p2.x; next.y2 = p2.y
      } else if (Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y))) {
        const p = toPhysicalPoint(baseRect.x + (Number(a.x) / 1000) * baseRect.width, baseRect.y + (Number(a.y) / 1000) * baseRect.height)
        next.x = p.x; next.y = p.y
      }
      return next
    })

    const wasActive = fgActive
    const glowIsNew = !wasActive || fgDisplay?.id !== centerDisplay.id
    fgActive = true
    fgDisplay = centerDisplay
    fgText = String(summary || '').trim() || (url ? '開啟網頁…' : describeBatch(asked))
    const glowInst = getGlow()
    glowInst.hold(centerDisplay)
    syncHud()

    try {
      // 一定要等亮邊與頂部 HUD 視窗載入並繪製出畫面再動滑鼠，避免視窗還沒亮就開始搶控制權
      await Promise.all([glowInst.whenReady(700), hud.whenReady(700)])
      const settle = isLinux ? (glowIsNew ? SETTLE_MS : 0) : (glowIsNew ? 220 : 0)
      if (settle) await new Promise((resolve) => setTimeout(resolve, settle))
      if (fgActive) await callProbe('arm')
      // 等的時候使用者可能已經按了停止
      if (!fgActive) throw fail('USER_ABORTED', '使用者已中止 Computer Use')
      if (url) await shell.openExternal(url)
      const res = mapped.length ? await callProbe('batch', { actions: mapped }) : { done: url ? 1 : 0 }
      let after = null
      if (observeAfter && fgActive && !lastAbortReason) {
        const follow = Boolean(url) || mapped.some(({ op }) => op === 'focus')
        const settle = url ? AFTER_LOAD : plan.settle
        after = await observeForeground({ preferredDisplayId: centerDisplay.id, glow: false, settle, follow }).catch((error) => {
          if (error?.code !== 'USER_ABORTED') console.error('[axon] cua look:', error?.message || error)
          return null
        })
        // 新視窗開在別塊螢幕：亮邊跟過去
        if (after?.display && after.display.id !== centerDisplay.id && fgActive && keepArmed) {
          fgDisplay = after.display
          glowInst.hold(after.display)
          syncHud()
        }
      }
      if (!keepArmed) {
        // 先解除中止 hook，讓使用者立刻拿回滑鼠，同時保留亮邊、點擊波紋與 HUD 短暫收尾可見
        if (child) await callProbe('disarm').catch(() => {})
        if (!after) await new Promise((resolve) => setTimeout(resolve, 420))
        if (fgActive) releaseForeground()
      }
      return {
        ...res,
        aborted: Boolean(lastAbortReason),
        abortReason: lastAbortReason,
        ...(after ? { afterShot: after } : {})
      }
    } catch (error) {
      releaseForeground()
      throw error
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
    bgWinCount += 1
    bgWinText = `背景讀取視窗 #${hwnd}`
    syncHud()
    try {
      const [els, shot] = await Promise.all([
        callProbe('win_elements', { hwnd: Number(hwnd) }),
        withImage ? (isDarwin ? shootMacWindow(hwnd) : callProbe('win_shot', { hwnd: Number(hwnd) })).catch(() => null) : Promise.resolve(null)
      ])
      let jpegBase64 = shot?.jpegBase64 || ''
      if (shot?.bgraBase64 && shot.width > 0 && shot.height > 0) {
        const img = nativeImage.createFromBitmap(Buffer.from(shot.bgraBase64, 'base64'), { width: shot.width, height: shot.height })
        if (!img.isEmpty()) jpegBase64 = img.toJPEG(78).toString('base64')
      }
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
      syncHud()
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

  async function runWindowActs(hwnd, actions) {
    checkAccess()
    bgWinCount += 1
    bgWinText = `背景操作視窗 #${hwnd}`
    syncHud()
    try {
      const clean = toWindowActs(actions)
      if (isWindows && clean.length > 1) {
        const res = await callProbe('win_batch', { hwnd: Number(hwnd), actions: clean })
        return { hwnd: Number(hwnd), results: res?.results || [] }
      }
      const results = []
      for (const act of clean) {
        results.push(await callProbe('win_action', { ...act, hwnd: Number(hwnd) }))
      }
      return { hwnd: Number(hwnd), results }
    } finally {
      bgWinCount = Math.max(0, bgWinCount - 1)
      syncHud()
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
      let jpegBase64 = ''
      if (shot?.bgraBase64 && shot.width > 0 && shot.height > 0) {
        const img = nativeImage.createFromBitmap(Buffer.from(shot.bgraBase64, 'base64'), { width: shot.width, height: shot.height })
        if (!img.isEmpty()) jpegBase64 = img.toJPEG(78).toString('base64')
      }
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
      const results = []
      for (const act of toWindowActs(actions)) {
        results.push(await callProbe('desktop_action', { ...act, desktop, hwnd: Number(hwnd) }))
      }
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
    listWindows,
    observeWindow,
    actWindow,
    hiddenDesktop,
    browsers,
    abortAll,
    setTheme: (theme) => hud.setTheme(theme),
    hideForCapture,
    shutdown,
    isForegroundActive: () => fgActive
  }
}

module.exports = { createCua, planForeground }
