'use strict'

/**
 * 持續看畫面控制器：
 * - 支援三種模式：看一眼（0）、明確指定秒數（10～3600）、一直看（-1）
 * - 一直看模式：不設總時長上限，只有「完全沒有對話且畫面也沒有變化」達 5 分鐘才會自動關閉
 * - 支援隨時切換螢幕（無縫延續原本觀看模式與邊框光暈）
 * - 使用像素差異門檻（frameChanged）過濾時鐘跳動、游標閃爍等微小變化，畫面真有變才送出
 */

const WATCH_MIN_SECS = 10
const WATCH_MAX_SECS = 3600
const WATCH_INTERVAL_MS = 3000
const WATCH_IDLE_MS = 5 * 60 * 1000

/**
 * @param {{
 *   isVoiceActive: () => boolean,
 *   sendFrame: (base64Jpeg: string) => boolean,
 *   captureFrame: (displayId: number | null) => Promise<{ data: string, display: any, sample: Buffer } | null>,
 *   frameChanged: (prev: Buffer | null, next: Buffer | null) => boolean,
 *   holdGlow: (target: any) => void,
 *   stopGlow: () => void,
 *   onChange: (payload: { watching: boolean, mode: 'none' | 'timed' | 'continuous', until: number, reason?: string }) => void,
 *   now?: () => number,
 *   intervalMs?: number,
 *   idleMs?: number
 * }} deps
 */
function createScreenWatch(deps) {
  const now = deps.now || Date.now
  const intervalMs = deps.intervalMs || WATCH_INTERVAL_MS
  const idleMs = deps.idleMs || WATCH_IDLE_MS

  let timer = null
  let expireTimer = null
  let mode = 'none' // 'none' | 'timed' | 'continuous'
  let until = 0
  let displayId = null
  let glowOn = true
  let lastSample = null
  let lastActivityAt = 0
  let busy = false

  function clearTimers() {
    if (timer) { clearInterval(timer); timer = null }
    if (expireTimer) { clearTimeout(expireTimer); expireTimer = null }
  }

  function stop({ silent = false, reason = '' } = {}) {
    const was = mode !== 'none'
    clearTimers()
    mode = 'none'
    until = 0
    displayId = null
    lastSample = null
    busy = false
    deps.stopGlow()
    if (!silent && was) deps.onChange({ watching: false, mode: 'none', until: 0, reason })
    return was
  }

  /** 依據這次 look_at_screen 的參數與當前觀看狀態，算出本次應採用的觀看秒數（0＝看一眼，-1＝一直看，>0＝指定秒數） */
  function resolveDuration(rawDur) {
    const n = Number(rawDur)
    if (n < 0) return -1
    if (n > 0) return Math.max(WATCH_MIN_SECS, Math.min(WATCH_MAX_SECS, Math.round(n)))
    // 沒指定時間但目前正在持續看（例如使用者說「換看螢幕 2」）：無縫延續原本的模式
    if (mode === 'continuous') return -1
    if (mode === 'timed' && until > now()) return Math.max(15, Math.ceil((until - now()) / 1000))
    return 0
  }

  async function captureAndSend(force = false) {
    if (busy || mode === 'none' || !deps.isVoiceActive()) return
    const ts = now()
    if (mode === 'timed' && ts >= until) { stop({ reason: 'expired' }); return }
    busy = true
    try {
      const frame = await deps.captureFrame(displayId)
      if (!frame || mode === 'none') return
      if (displayId == null && frame.display) {
        displayId = frame.display.id
        if (glowOn) deps.holdGlow(frame.display)
      }
      const changed = !lastSample || deps.frameChanged(lastSample, frame.sample)
      if (changed) {
        lastSample = frame.sample
        if (!force) lastActivityAt = ts
        deps.sendFrame(frame.data)
      } else if (force) {
        deps.sendFrame(frame.data)
      } else if (mode === 'continuous' && lastActivityAt > 0 && ts - lastActivityAt >= idleMs) {
        stop({ reason: 'idle' })
      }
    } catch { /* 單幀擷取失敗忽略，下一輪再試 */ } finally {
      busy = false
    }
  }

  function start(display, durationSecs, { glowTarget = null, glow = true, initialSample = null } = {}) {
    if (!deps.isVoiceActive() || !durationSecs) return
    clearTimers()
    const ts = now()
    const continuous = durationSecs < 0
    const secs = continuous ? -1 : Math.max(WATCH_MIN_SECS, Math.min(WATCH_MAX_SECS, Math.round(durationSecs)))
    mode = continuous ? 'continuous' : 'timed'
    until = continuous ? 0 : ts + secs * 1000
    displayId = display?.id ?? null
    glowOn = Boolean(glow)
    lastSample = initialSample || null
    lastActivityAt = ts
    busy = false
    if (glowOn && (glowTarget || display)) deps.holdGlow(glowTarget || display)
    timer = setInterval(() => void captureAndSend(false), intervalMs)
    if (!continuous) expireTimer = setTimeout(() => stop({ reason: 'expired' }), secs * 1000)
    deps.onChange({ watching: true, mode, until })
  }

  function touchActivity() {
    if (mode !== 'none') lastActivityAt = now()
  }

  /** 無縫輪換新 WebSocket 連線後，立刻補送最新畫面讓新連線延續視覺上下文（不重置閒置計時） */
  function syncAfterReconnect() {
    if (mode === 'none' || !deps.isVoiceActive()) return
    void captureAndSend(true)
  }

  function state() {
    return { watching: mode !== 'none', watchMode: mode, watchUntil: until }
  }

  return { start, stop, resolveDuration, touchActivity, syncAfterReconnect, state, isWatching: () => mode !== 'none' }
}

module.exports = { createScreenWatch, WATCH_MIN_SECS, WATCH_MAX_SECS, WATCH_IDLE_MS, WATCH_INTERVAL_MS }
