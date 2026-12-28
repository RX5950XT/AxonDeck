/**
 * AxonDeck - 語音輸入的全域熱鍵（右 Alt）
 *
 * `uiohook-napi` 是低階鍵盤 hook：它看得到所有按鍵，所以這裡只做一件事——
 * 認出右 Alt 與 Esc，其餘一律不看、不記、不送出去。
 *
 * 為什麼不是 `globalShortcut`：Electron 的 accelerator 認不出「單獨一顆修飾鍵」，
 * 更分不出左右 Alt。實測：
 * 右 Alt = 3640、左 Alt = 56，兩者分得開。
 *
 * 狀態機（`createMachine`）是純函式，可 node 直測：
 *   - 按下就開始錄（不等長短，開頭才不會丟字）
 *   - 放開時按住 ≥ longPressMs → 停（push-to-talk）
 *   - 放開時按住 < longPressMs → 繼續錄（短按＝切換），再按一次才停
 *   - 錄音中按 Esc → 取消
 */

/** 右 Alt（UiohookKey.AltRight）。左 Alt 是 56，刻意不理。 */
const RIGHT_ALT = 3640
/** Esc（UiohookKey.Escape） */
const ESCAPE = 1
/**
 * 按下右 Alt 之後補送的「無害鍵」（UiohookKey.F24）。
 *
 * 低階 hook 只能監聽、攔不下按鍵，所以右 Alt 還是會送到使用者當下的程式：
 * Windows 看到「Alt 按下又放開、中間沒有別的鍵」就會去啟動選單列——瀏覽器因此
 * 把焦點跳到上面的工具列（使用者回報的症狀）。補一顆沒有人綁的鍵，那個組合就
 * 不再是「單獨一顆 Alt」，選單也就不會被叫出來。
 * ponytail: 這是繞過去不是擋下來，真要攔掉得自己寫一顆 WH_KEYBOARD_LL 原生模組。
 */
const NEUTRALIZER = 107
/** 按住多久算「講完就放開」而不是「點一下切換」 */
const LONG_PRESS_MS = 400

/**
 * Linux 顯示伺服器偵測（無 GUI 也可讀環境變數）。
 * Wayland 下 uiohook 常抓不到全域鍵，或需額外權限——不宣稱已完美。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ platform: string, display: 'wayland'|'x11'|'unknown'|'win32'|'darwin', note: string }}
 */
function detectDisplayServer(env = process.env) {
  if (process.platform === 'win32') {
    return { platform: 'win32', display: 'win32', note: '' }
  }
  if (process.platform === 'darwin') {
    return { platform: 'darwin', display: 'darwin', note: '' }
  }
  const session = String(env.XDG_SESSION_TYPE || '').toLowerCase()
  const wayland = Boolean(env.WAYLAND_DISPLAY) || session === 'wayland'
  const x11 = Boolean(env.DISPLAY) && !wayland
  // libuiohook 在 Linux 走 X11 的 XRecord 擴充：只能旁聽按鍵、不能攔下來
  const x11Note =
    'uiohook 透過 X11 的 XRecord 擴充旁聽按鍵，只能監聽、無法攔截，'
    + '所以前景程式也會收到右 Alt（部分鍵盤配置下是 AltGr）。'
  const waylandNote =
    'Wayland 不允許程式監聽全域按鍵；uiohook 只看得到透過 XWayland 執行的視窗，'
    + '原生 Wayland 視窗在前景時右 Alt 不會觸發。需要全域熱鍵時請改用 X11 工作階段。'
  if (wayland) {
    return {
      platform: process.platform,
      display: 'wayland',
      note: '目前工作階段：Wayland。' + waylandNote
    }
  }
  if (x11 || session === 'x11') {
    return {
      platform: process.platform,
      display: 'x11',
      note: '目前工作階段：X11。' + x11Note
    }
  }
  return {
    platform: process.platform,
    display: 'unknown',
    note: '目前無法判斷顯示伺服器（無 WAYLAND_DISPLAY／DISPLAY）。' + x11Note + waylandNote
  }
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ display: string, note: string, canGlobalHook: boolean }}
 */
function hotkeyLimitations(env = process.env) {
  const info = detectDisplayServer(env)
  return {
    display: info.display,
    note: info.note,
    // Windows native／X11 uiohook 大致可用；Wayland 不保證
    canGlobalHook: info.display === 'win32' || info.display === 'x11' || info.display === 'darwin'
  }
}

/**
 * @param {{ longPressMs?: number }} [opts]
 */
function createMachine(opts = {}) {
  const longPressMs = Number.isFinite(opts.longPressMs) ? Number(opts.longPressMs) : LONG_PRESS_MS
  let recording = false
  /** 這一次按下時是不是「還沒在錄」——決定放開時要不要停 */
  let startedByThisPress = false
  let pressed = false
  let pressedAt = 0

  return {
    /**
     * @param {number} now
     * @returns {'start' | null}
     */
    down(now) {
      if (pressed) return null // 按住時作業系統會一直重送 keydown
      pressed = true
      pressedAt = now
      if (recording) {
        startedByThisPress = false
        return null
      }
      recording = true
      startedByThisPress = true
      return 'start'
    },
    /**
     * @param {number} now
     * @returns {'stop' | null}
     */
    up(now) {
      if (!pressed) return null
      pressed = false
      if (!recording) return null
      const held = now - pressedAt
      // 這次按下時已經在錄（第二次點）→ 放開就停，不管按多久
      if (!startedByThisPress) {
        recording = false
        return 'stop'
      }
      if (held >= longPressMs) {
        recording = false
        return 'stop'
      }
      return null // 短按：留在錄音狀態，等下一次按
    },
    /**
     * @returns {'cancel' | null}
     */
    escape() {
      if (!recording) return null
      recording = false
      pressed = false
      startedByThisPress = false
      return 'cancel'
    },
    /** 不是按鍵開始的（手勢）：之後按一下右 Alt 就是停止 */
    begin() {
      recording = true
      startedByThisPress = false
    },
    isRecording() {
      return recording
    },
    reset() {
      recording = false
      pressed = false
      startedByThisPress = false
    }
  }
}

/** @type {{ mode: 'native'|'uiohook', machine: ReturnType<typeof createMachine>,
 *            uIOhook?: any, handlers?: object, stopNative?: () => void } | null} */
let active = null
let hookGeneration = 0
let macAsked = false

/**
 * 讓這一次的右 Alt 不再是「單獨一顆 Alt」，前景程式就不會把選單列叫出來。
 * 失敗不影響錄音——只是那個副作用還在。
 * @param {{ keyTap?: (key: number) => void }} uIOhook
 */
function neutralizeAlt(uIOhook) {
  try {
    uIOhook.keyTap?.(NEUTRALIZER)
  } catch (err) {
    console.error('[dictation] 中和右 Alt 失敗:', err?.message || err)
  }
}

/**
 * 開始監聽。重複呼叫是 no-op。
 *
 * 兩條路徑，優先用第一條：
 *   1. **原生 sidecar**（`hook.js` → `axondeck-probe.exe hook`）：真的把熱鍵吞掉，前景程式收不到。
 *   2. **uiohook 退路**：只監聽、攔不下來，所以要補送 F24 中和「單獨一顆 Alt」。
 *      sidecar 沒建置（乾淨 clone 沒跑 `npm run build:probe`）或起不來時才走這條。
 *
 * @param {{ onAction: (action: 'start'|'stop'|'cancel') => void, longPressMs?: number,
 *           load?: () => { uIOhook: object }, native?: boolean,
 *           startHook?: (deps: object) => Promise<{ ok: boolean, stop?: () => void }> }} deps
 * @returns {Promise<{ ok: boolean, mode?: 'native'|'uiohook', error?: string }>}
 */
async function start(deps) {
  if (active) return { ok: true, mode: active.mode }
  // 等 sidecar 起來的途中被 stop()（或又被 start 一次）：晚到的 hook 要收掉，不能在停用後還攔著右 Alt
  const generation = ++hookGeneration
  const onAction = typeof deps?.onAction === 'function' ? deps.onAction : () => {}

  if (process.platform === 'darwin') {
    try {
      const { systemPreferences } = require('electron')
      if (systemPreferences && typeof systemPreferences.isTrustedAccessibilityClient === 'function'
        && !systemPreferences.isTrustedAccessibilityClient(!macAsked)) {
        macAsked = true // 系統的詢問視窗每次開 App 只跳一次，之後安靜地查
        return { ok: false, error: 'MAC_ACCESSIBILITY_REQUIRED' }
      }
    } catch { /* 非 Electron 測試環境略過 */ }
  }

  if (process.platform === 'win32' && deps?.native !== false) {
    const machine = createMachine({ longPressMs: deps?.longPressMs })
    const fire = (action) => {
      if (!action) return
      try {
        onAction(action)
      } catch (err) {
        console.error('[dictation] 熱鍵處理失敗:', err?.message || err)
      }
    }
    const startHook = deps?.startHook || require('./hook').startHook
    const res = await startHook({
      onEvent: (kind) => {
        if (kind === 'down') fire(machine.down(Date.now()))
        else if (kind === 'up') fire(machine.up(Date.now()))
        else if (kind === 'escape') fire(machine.escape())
      }
    })
    if (generation !== hookGeneration) {
      if (res?.ok) res.stop?.()
      return { ok: false, error: 'CANCELLED' }
    }
    if (res?.ok) {
      active = { mode: 'native', machine, stopNative: res.stop }
      return { ok: true, mode: 'native' }
    }
    console.warn('[dictation] 原生熱鍵不可用，退回監聽模式:', res?.error || 'UNKNOWN')
  }

  let uIOhook
  try {
    ;({ uIOhook } = (deps?.load || (() => require('uiohook-napi')))())
  } catch (err) {
    // 沒有這顆原生模組時整個功能關掉，其他分頁照常用
    console.error('[dictation] 載入鍵盤 hook 失敗:', err?.message || err)
    return { ok: false, error: 'HOOK_UNAVAILABLE' }
  }

  const machine = createMachine({ longPressMs: deps?.longPressMs })
  const fire = (action) => {
    if (!action) return
    try {
      onAction(action)
    } catch (err) {
      console.error('[dictation] 熱鍵處理失敗:', err?.message || err)
    }
  }
  // 按住時 Windows 會一直重送 keydown，每一次都補一顆等於灌一串按鍵給前景程式；
  // 一次按放只補一次就夠了（狀態機也有自己的 pressed，但那管的是錄音、不是注入）
  let altDown = false
  const handlers = {
    keydown: (e) => {
      if (e?.keycode === RIGHT_ALT) {
        if (!altDown) {
          altDown = true
          // Windows 需要 F24 中和單獨 Alt 避免跳選單列；macOS Right Option 不會觸發選單
          if (process.platform === 'win32') neutralizeAlt(uIOhook)
        }
        fire(machine.down(Date.now()))
      } else if (e?.keycode === ESCAPE) fire(machine.escape())
    },
    keyup: (e) => {
      if (e?.keycode === RIGHT_ALT) {
        altDown = false
        fire(machine.up(Date.now()))
      }
    }
  }

  uIOhook.on('keydown', handlers.keydown)
  uIOhook.on('keyup', handlers.keyup)
  try {
    uIOhook.start()
  } catch (err) {
    uIOhook.off?.('keydown', handlers.keydown)
    uIOhook.off?.('keyup', handlers.keyup)
    console.error('[dictation] 啟動鍵盤 hook 失敗:', err?.message || err)
    return { ok: false, error: 'HOOK_START_FAILED' }
  }
  active = { mode: 'uiohook', uIOhook, machine, handlers }
  return { ok: true, mode: 'uiohook' }
}

/**
 * 停止監聽並拔掉 listener（`uIOhook` 是模組單例，不拔會在重新啟用時疊起來）
 */
function stop() {
  hookGeneration += 1
  if (!active) return
  const { uIOhook, handlers, stopNative } = active
  active = null
  if (stopNative) {
    stopNative()
    return
  }
  try {
    uIOhook.off?.('keydown', handlers.keydown)
    uIOhook.off?.('keyup', handlers.keyup)
    uIOhook.stop()
  } catch (err) {
    console.error('[dictation] 停止鍵盤 hook 失敗:', err?.message || err)
  }
}

/**
 * @returns {boolean}
 */
function isRunning() {
  return !!active
}

/** 錄音狀態（給 UI 顯示用；沒啟用時一律 false） */
function isRecording() {
  return !!active?.machine.isRecording()
}

/** 手勢開始錄了：右 Alt 那邊也要知道正在錄（沒啟用時不必） */
function begin() {
  active?.machine.begin()
}

/** 外部（例如錄音失敗）把狀態機拉回未錄音 */
function reset() {
  active?.machine.reset()
}

/** 目前走的是哪一條路徑：`native`＝真的把鍵吞掉，`uiohook`＝只監聽 */
function currentMode() {
  return active?.mode || ''
}

module.exports = {
  createMachine,
  currentMode,
  start,
  stop,
  isRunning,
  isRecording,
  begin,
  reset,
  detectDisplayServer,
  hotkeyLimitations,
  RIGHT_ALT,
  NEUTRALIZER,
}
