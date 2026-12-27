'use strict'

/**
 * Axon 多螢幕扭頭／眼神跟隨（階段 2D）：
 * - 透過 `axondeck-studio gaze`（YuNet 5 臉部關鍵點＋虹膜中心偏移）於本機低頻（10 Hz）追蹤使用者正看著哪塊螢幕
 * - 零校準即可用（依螢幕實體幾何自動分區），同時支援 Axon 設定裡的「每塊螢幕看 1 秒」快速校準
 * - 只在「多螢幕＋懸浮視窗打開且啟用」或「正在校準」時開啟鏡頭；關掉懸浮視窗 3.5 秒後自動釋放鏡頭
 */

const path = require('path')
const { createAssets } = require('../studio/assets')
const { CAMERA_PROBLEMS, cameraAllowed, listCameras, studioExe } = require('../studio/camera')
const { createEngine } = require('../studio/engine')
const { fail } = require('../user-error')
const { isWayland } = require('./capture')
const { physicalSize, positionLabels, sortDisplays } = require('./displays')
const { CAL_MIN_SAMPLES, CAL_VERSION, confusedPair, evaluateDisplay, isCalibrationStale, median3, medianPoint, sanitizeCalibration, smoothSample } = require('./gaze-map')

const DWELL_FAST_MS = 180
const DWELL_EDGE_MS = 360
/** 剛切完螢幕後的防橫跳緩衝：這段時間內切回上一塊螢幕需要更明確的停留與偏離，避免在兩螢幕邊界反覆閃跳 */
const SWITCH_HOLD_MS = 750
const RETURN_DWELL_MS = 550
const FACE_LOST_GRACE_MS = 320
const MANUAL_HOLD_MS = 4000
const IDLE_STOP_MS = 3500
const LOOKING_FRESH_MS = 3500
const CAL_PREPARE_MS = 1200
const CAL_COLLECT_MS = 1200
const CAL_EXTRA_WAIT_MS = 1500
/** 校準前等鏡頭第一張畫面最多多久 */
const CAL_CAMERA_MS = 12_000
/** 別的程式用完鏡頭、鏡頭重新接上就會好的錯誤：自己再試幾次，不用使用者重開 */
const RETRY_CODES = new Set(['CAMERA_BUSY', 'CAMERA_LOST'])
const RETRY_MS = 3000
const RETRY_MAX = 5
const PROBLEMS = Object.freeze({ ...CAMERA_PROBLEMS, VISION_FAILED: '臉部追蹤模型啟動失敗，請再試一次。' })

/** @returns {string} 這台電腦為什麼不能跟著頭換螢幕；能用回空字串 */
function unsupportedReason() {
  if (isWayland()) return 'Wayland 桌面不讓程式自己搬視窗，用不了扭頭跟隨。'
  return studioExe() ? '' : '這個版本沒有附鏡頭元件，用不了扭頭跟隨。'
}

function displayLabel(display, index) {
  const tag = display.internal ? '內建螢幕' : `螢幕 ${index + 1}`
  const { width, height } = physicalSize(display)
  return `${tag}（${width}×${height}）`
}

/** 整理目前所有螢幕的空間排列摘要，給設定畫面與狀態同步使用 */
function summarizeDisplays(displays, primaryId, lookingId, overlayId) {
  const ordered = sortDisplays(displays)
  const labels = positionLabels(ordered)
  return ordered.map((d, i) => ({
    id: d.id,
    index: i + 1,
    pos: labels[i] || '單螢幕',
    primary: primaryId != null && d.id === primaryId,
    portrait: (d.bounds?.height || 0) > (d.bounds?.width || 0),
    ...physicalSize(d),
    scale: Number(d.scaleFactor) || 1,
    looking: lookingId != null && d.id === lookingId,
    hasOverlay: overlayId != null && d.id === overlayId
  }))
}

/**
 * @param {{
 *   userDataPath: string,
 *   getDisplays: () => Electron.Display[],
 *   getCurrentDisplayId: () => number | null,
 *   onMoveDisplay: (display: Electron.Display) => void,
 *   onStatus: (status: any) => void,
 *   getGlow: () => any,
 *   onCalibrationSaved: (cal: any) => Promise<void>
 * }} deps
 */
function createGazeTracker(deps) {
  const assets = createAssets(path.join(deps.userDataPath, 'studio'))
  const supported = () => !unsupportedReason()

  let enabled = false
  let camera = ''
  let calibration = null
  let overlayOpen = false
  let suspended = false
  let state = 'off'
  let error = ''
  let progress = null
  let faceSeen = false
  let faceSeenAt = 0
  let lookingDisplayId = null
  let lookingAt = 0
  let rawWindow = []
  let smooth = null
  let candidateId = null
  let candidateSince = 0
  let lastSwitchFromId = null
  let lastSwitchAt = 0
  let manualHoldUntil = 0
  let idleTimer = null
  let engine = null
  let engineReady = false
  /** 已經叫引擎開哪一顆；一樣就不重送，它一收到就會把鏡頭關掉重開 @type {string | null} */
  let sentCamera = null
  /** 這顆鏡頭有沒有送來第一張畫面 */
  let firstFrame = false
  let retries = 0
  let retryTimer = null
  let readyWaiters = []
  let activeCal = null
  let downloading = null

  function emitStatus() {
    deps.onStatus?.(status())
  }

  function status() {
    const displays = deps.getDisplays?.() || []
    const primaryId = deps.getPrimaryDisplayId?.() ?? null
    const overlayId = deps.getCurrentDisplayId?.() ?? null
    const installed = assets.ready('gaze')
    const calibrated = Boolean(calibration?.displays?.length >= 2)
    const freshLooking = getLookingDisplayId()
    const displayRows = summarizeDisplays(displays, primaryId, freshLooking, overlayId)
    const lookingRow = displayRows.find((r) => r.id === freshLooking) || null
    return {
      supported: supported(),
      installed,
      downloadMb: Math.max(1, Math.round(assets.pendingBytes('gaze') / (1024 * 1024))),
      displayCount: displays.length,
      displays: displayRows,
      lookingDisplayId: freshLooking,
      lookingDisplayLabel: lookingRow ? `螢幕${lookingRow.index}（${lookingRow.pos}）` : '',
      enabled,
      camera,
      state,
      face: faceSeen,
      calibrated,
      calibrationStale: calibrated && isCalibrationStale(displays, calibration),
      calibratedCount: calibration?.displays?.length || 0,
      calibratedAt: calibration?.updatedAt || 0,
      calibrating: activeCal ? { ...activeCal.info } : null,
      progress,
      error
    }
  }

  /** 取得目前扭頭／眼神鎖定的螢幕 ID（僅在追蹤中且 3.5 秒內有臉部樣本時有效） */
  function getLookingDisplayId() {
    if (!enabled || !faceSeen || lookingDisplayId == null) return null
    if (Date.now() - lookingAt > LOOKING_FRESH_MS) return null
    const displays = deps.getDisplays?.() || []
    return displays.some((d) => d.id === lookingDisplayId) ? lookingDisplayId : null
  }

  function resolveReadyWaiters(err) {
    const list = readyWaiters
    readyWaiters = []
    for (const w of list) {
      if (err) w.reject(err)
      else w.resolve()
    }
  }

  function clearIdleTimer() {
    if (!idleTimer) return
    clearTimeout(idleTimer)
    idleTimer = null
  }

  function resetTracking() {
    faceSeen = false
    faceSeenAt = 0
    lookingDisplayId = null
    lookingAt = 0
    rawWindow = []
    smooth = null
    candidateId = null
    candidateSince = 0
    lastSwitchFromId = null
    lastSwitchAt = 0
  }

  /** @returns {boolean} 現在該不該開著鏡頭跟隨 */
  function wanted() {
    return !suspended && enabled && overlayOpen && (deps.getDisplays?.() || []).length >= 2 && supported() && assets.ready('gaze')
  }

  function clearRetry() {
    clearTimeout(retryTimer)
    retryTimer = null
    retries = 0
  }

  /** 收掉引擎，不改畫面上的狀態 */
  function dropEngine(reason) {
    clearIdleTimer()
    const current = engine
    engine = null
    engineReady = false
    sentCamera = null
    resetTracking()
    resolveReadyWaiters(reason)
    if (current) void current.stop()
  }

  function stopEngineNow() {
    clearRetry()
    dropEngine(fail('GAZE_STOPPED', '追蹤已停止'))
    if (!activeCal && !downloading) {
      state = enabled ? 'standby' : 'off'
      emitStatus()
    }
  }

  /** 引擎或鏡頭出錯：說清楚是什麼，會自己好的就隔一下再試 */
  function stopWithProblem(code, text) {
    const known = state === 'error' && error === text
    const problem = fail(code, text)
    error = text
    state = 'error'
    dropEngine(problem)
    activeCal?.abort(problem)
    if (RETRY_CODES.has(code) && retries < RETRY_MAX && wanted()) {
      retries += 1
      retryTimer = setTimeout(() => { if (!engine && !activeCal && wanted()) startEngine() }, RETRY_MS)
    }
    if (!known) emitStatus()
  }

  function scheduleIdleStop() {
    if (idleTimer || !engine) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (!activeCal && !wanted()) stopEngineNow()
    }, IDLE_STOP_MS)
  }

  function handleSample(msg) {
    if (!msg.face) {
      if (faceSeen && (Date.now() - faceSeenAt) >= FACE_LOST_GRACE_MS) {
        faceSeen = false
        emitStatus()
      }
      return
    }
    const yaw = Number(msg.yaw)
    const pitch = Number(msg.pitch)
    if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return
    faceSeenAt = Date.now()
    if (!faceSeen) { faceSeen = true; emitStatus() }

    if (activeCal?.collecting) {
      activeCal.samples.push({ yaw, pitch })
      return
    }
    if (!enabled || !overlayOpen) return
    if (Date.now() < manualHoldUntil) return

    rawWindow.push({ yaw, pitch })
    if (rawWindow.length > 3) rawWindow.shift()
    const med = median3(rawWindow)
    smooth = smoothSample(smooth, med.yaw, med.pitch)

    const displays = deps.getDisplays?.() || []
    if (displays.length < 2) return
    const currentId = deps.getCurrentDisplayId?.() ?? null
    const evalRes = evaluateDisplay({ yaw: smooth.yaw, pitch: smooth.pitch, displays, currentId, calibration })
    const target = evalRes?.display || null
    const setLooking = (id) => {
      if (id == null) return
      const prevLooking = lookingDisplayId
      lookingDisplayId = id
      lookingAt = Date.now()
      if (prevLooking !== lookingDisplayId) emitStatus()
    }
    if (!target) return
    if (lookingDisplayId == null) setLooking(currentId ?? target.id)
    if (target.id === currentId) {
      setLooking(target.id)
      candidateId = null
      candidateSince = 0
      return
    }
    // 還沒通過停留與防橫跳門檻前，維持已鎖定的螢幕不被短暫抖動洗掉
    lookingAt = Date.now()
    const now = Date.now()
    const bouncingBack = target.id === lastSwitchFromId && (now - lastSwitchAt) < SWITCH_HOLD_MS
    if (bouncingBack && !evalRes.decisive) {
      candidateId = null
      candidateSince = 0
      return
    }
    if (candidateId !== target.id) {
      candidateId = target.id
      candidateSince = now
      return
    }
    const needMs = bouncingBack ? RETURN_DWELL_MS : (evalRes.decisive ? DWELL_FAST_MS : DWELL_EDGE_MS)
    if (now - candidateSince >= needMs) {
      lastSwitchFromId = currentId
      lastSwitchAt = now
      candidateId = null
      candidateSince = 0
      setLooking(target.id)
      deps.onMoveDisplay?.(target)
    }
  }

  async function openCamera() {
    const mine = engine
    if (!engineReady || sentCamera === camera) return
    sentCamera = camera
    firstFrame = false
    resetTracking()
    const allowed = await cameraAllowed()
    if (engine !== mine || !engineReady) return
    if (allowed) mine.send({ cmd: 'camera', id: sentCamera })
    else stopWithProblem('CAMERA_DENIED', PROBLEMS.CAMERA_DENIED)
  }

  /** 重試時先留著上次的錯誤，真的收到畫面才算好了，不然畫面會一直閃 */
  function setRunning(next) {
    if (retries) return
    error = ''
    state = activeCal ? 'calibrating' : next
    emitStatus()
  }

  function handleMessage(msg) {
    if (msg.type === 'error') {
      stopWithProblem(msg.code || 'GAZE_ERROR', PROBLEMS[msg.code] || '鏡頭扭頭跟隨發生錯誤，請稍後再試。')
    } else if (msg.type === 'gaze') {
      firstFrame = true
      if (retries) {
        clearRetry()
        setRunning('tracking')
      }
      handleSample(msg)
    }
  }

  function startEngine() {
    clearIdleTimer()
    if (!supported()) throw fail('GAZE_UNSUPPORTED', unsupportedReason())
    if (!assets.ready('gaze')) throw fail('GAZE_NOT_INSTALLED', '尚未下載臉部偵測模型')
    if (engine) {
      if (state === 'error') setRunning(engineReady ? 'tracking' : 'starting')
      void openCamera()
      return
    }
    setRunning('starting')
    const mine = createEngine({
      name: 'gaze',
      exe: studioExe,
      args: () => ['gaze', '--runtime', assets.runtimeDir, '--model', assets.modelPath('face')],
      onReady: () => {
        engineReady = true
        void openCamera()
        setRunning('tracking')
        resolveReadyWaiters(null)
      },
      onMessage: handleMessage,
      onExit: (willRetry) => {
        if (engine !== mine) return
        if (!willRetry) {
          stopWithProblem('GAZE_EXITED', '臉部追蹤元件意外中止，請重新開啟。')
          return
        }
        engineReady = false
        sentCamera = null
        firstFrame = false
        resetTracking()
        setRunning('starting')
      }
    })
    engine = mine
    mine.start()
  }

  function waitForReady(timeoutMs = 5000) {
    if (engineReady) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const waiter = { resolve: null, reject: null }
      const timer = setTimeout(() => {
        readyWaiters = readyWaiters.filter((w) => w !== waiter)
        reject(fail('GAZE_TIMEOUT', '鏡頭啟動逾時，請確認鏡頭沒有被其他程式佔用。'))
      }, timeoutMs)
      waiter.resolve = () => { clearTimeout(timer); resolve() }
      waiter.reject = (err) => { clearTimeout(timer); reject(err) }
      readyWaiters.push(waiter)
    })
  }

  function syncLifecycle() {
    if (activeCal || downloading) return
    clearRetry()
    if (wanted()) {
      startEngine()
    } else if (!enabled || suspended) {
      error = ''
      stopEngineNow()
    } else if (engine) {
      scheduleIdleStop()
    } else {
      error = ''
      state = 'standby'
      emitStatus()
    }
  }

  async function ensureAssets() {
    if (!supported()) throw fail('GAZE_UNSUPPORTED', unsupportedReason())
    if (assets.ready('gaze')) return true
    if (downloading) return downloading
    error = ''
    state = 'downloading'
    progress = { percent: 0, label: '下載臉部偵測元件' }
    emitStatus()
    downloading = (async () => {
      try {
        await assets.ensure('gaze', {
          onProgress: ({ received, total }) => {
            const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0
            progress = { percent, label: '下載臉部偵測元件' }
            emitStatus()
          }
        })
        progress = null
        state = enabled ? 'standby' : 'off'
        emitStatus()
        return true
      } catch (err) {
        progress = null
        error = err?.userMessage || '下載臉部偵測模型失敗'
        state = 'error'
        emitStatus()
        throw err
      } finally {
        downloading = null
      }
    })()
    return downloading
  }

  async function applyConfig(next = {}) {
    if (Object.hasOwn(next, 'enabled')) enabled = Boolean(next.enabled)
    if (Object.hasOwn(next, 'camera')) camera = String(next.camera || '')
    if (Object.hasOwn(next, 'calibration')) calibration = sanitizeCalibration(next.calibration)
    if (enabled && supported() && !assets.ready('gaze')) {
      await ensureAssets()
    }
    syncLifecycle()
    emitStatus()
    return status()
  }

  function setOverlayVisible(visible) {
    overlayOpen = Boolean(visible)
    if (!overlayOpen) resetTracking()
    syncLifecycle()
  }

  /** 螢幕插拔、重新排列、解析度／方向變更時即時重算狀態並通知畫面 */
  function refreshDisplays() {
    const ids = new Set((deps.getDisplays?.() || []).map(({ id }) => id))
    if (activeCal && (ids.size !== activeCal.displayIds.length || !activeCal.displayIds.every((id) => ids.has(id)))) {
      activeCal.abort(fail('CAL_CANCELLED', '螢幕有變動，已停止校準'))
    }
    resetTracking()
    syncLifecycle()
    emitStatus()
  }

  /** 系統鎖定螢幕或進入睡眠時立刻釋放鏡頭，解鎖後自動恢復 */
  function setSuspended(paused) {
    const next = Boolean(paused)
    if (next === suspended) return
    suspended = next
    if (suspended) cancelCalibration()
    syncLifecycle()
  }

  function notifyManualMove() {
    manualHoldUntil = Date.now() + MANUAL_HOLD_MS
    candidateId = null
    candidateSince = 0
  }

  /** 校準中等一下；中途取消、螢幕變動或鏡頭出錯就立刻丟出原因 */
  function createCalibration(displays) {
    let reason = null
    let interrupt = () => {}
    return {
      displayIds: displays.map(({ id }) => id),
      collecting: false,
      samples: [],
      info: { step: 0, total: displays.length, displayId: null, displayLabel: '', phase: 'prepare', progress: 0 },
      sleep: (ms) => new Promise((resolve, reject) => {
        if (reason) { reject(reason); return }
        const timer = setTimeout(resolve, ms)
        interrupt = () => { clearTimeout(timer); reject(reason) }
      }),
      abort: (err) => {
        if (reason) return
        reason = err
        interrupt()
        resolveReadyWaiters(err)
      }
    }
  }

  /** 請使用者看著一塊螢幕，收一秒的視線角度 */
  async function recordDisplay(cal, display, index, glow) {
    const label = displayLabel(display, index)
    const title = `快速校準（${index + 1} / ${cal.info.total}）`
    const show = (detail, progress, phase) => {
      cal.info = { ...cal.info, step: index + 1, displayId: display.id, displayLabel: label, phase, progress }
      glow?.setBanner?.({ title, detail, progress })
      emitStatus()
    }
    cal.collecting = false
    cal.samples = []
    glow?.hold(display, 'gaze')
    show(`請自然看著「${label}」…`, 0, 'prepare')
    await cal.sleep(CAL_PREPARE_MS)

    cal.collecting = true
    const start = Date.now()
    for (let spent = 0; spent < CAL_COLLECT_MS; spent = Date.now() - start) {
      show(faceSeen ? `偵測中，請保持看著「${label}」` : '尚未看到臉部，請面向螢幕…', Math.max(5, Math.round((spent / CAL_COLLECT_MS) * 100)), 'collect')
      await cal.sleep(120)
    }
    const giveUp = Date.now() + CAL_EXTRA_WAIT_MS
    while (cal.samples.length < CAL_MIN_SAMPLES && Date.now() < giveUp) {
      show('請確認鏡頭看得見你的臉…', 100, 'collect')
      await cal.sleep(150)
    }
    cal.collecting = false
    if (cal.samples.length < CAL_MIN_SAMPLES) {
      throw fail('NO_FACE', `校準「${label}」時沒有偵測到臉部，請確認光線與鏡頭角度後再試一次。`)
    }
    return { id: display.id, label, ...medianPoint(cal.samples) }
  }

  /** 冷的 USB 鏡頭要好幾秒才有畫面，先等到再倒數，不然會誤報「沒有偵測到臉部」 */
  async function waitForCamera(cal, display, glow) {
    const until = Date.now() + CAL_CAMERA_MS
    if (!firstFrame) glow?.hold(display, 'gaze')
    while (!firstFrame) {
      if (Date.now() >= until) throw fail('GAZE_TIMEOUT', '鏡頭啟動逾時，請確認鏡頭沒有被其他程式佔用。')
      glow?.setBanner?.({ title: '快速校準', detail: '正在打開鏡頭…', progress: 0 })
      await cal.sleep(150)
    }
  }

  async function recordAll(cal, displays, glow) {
    startEngine()
    state = 'calibrating'
    emitStatus()
    await waitForReady(6000)
    await waitForCamera(cal, displays[0], glow)
    const recorded = []
    for (const [i, display] of displays.entries()) recorded.push(await recordDisplay(cal, display, i, glow))
    const confused = confusedPair(displays, recorded)
    if (confused) {
      throw fail('CAL_ORDER', `「${confused[0].label}」與「${confused[1].label}」的轉頭方向太接近或順序顛倒，請依提示確實轉頭看著亮邊螢幕再試一次。`)
    }
    calibration = sanitizeCalibration({ version: CAL_VERSION, updatedAt: Date.now(), displays: recorded })
    await deps.onCalibrationSaved?.(calibration)
    glow?.setBanner?.({ title: '快速校準完成', detail: `已記住 ${recorded.length} 塊螢幕的視線方向`, progress: 100 })
    await cal.sleep(700).catch(() => {})
  }

  /** 校準完、取消或失敗之後：該跟隨就繼續，不該開的鏡頭立刻關 */
  function settle() {
    if (!engine && error) emitStatus()
    else if (!wanted()) stopEngineNow()
    else {
      if (engineReady) state = 'tracking'
      syncLifecycle()
      emitStatus()
    }
  }

  async function startCalibration() {
    if (!supported()) throw fail('GAZE_UNSUPPORTED', unsupportedReason())
    const displays = sortDisplays(deps.getDisplays?.() || [])
    if (displays.length < 2) throw fail('SINGLE_DISPLAY', '目前只偵測到 1 塊螢幕，接上多螢幕時才會用到扭頭跟隨與校準。')

    await ensureAssets()
    // 第一次用時 macOS 會跳出詢問，先等使用者回答，免得算進啟動時間
    if (!await cameraAllowed()) throw fail('CAMERA_DENIED', PROBLEMS.CAMERA_DENIED)
    if (activeCal) throw fail('CAL_RUNNING', '正在校準，請先完成或取消。')

    clearRetry()
    const cal = createCalibration(displays)
    const glow = deps.getGlow?.()
    activeCal = cal
    try {
      await recordAll(cal, displays, glow)
      return { calibration, status: status() }
    } finally {
      activeCal = null
      glow?.clearBanner?.()
      glow?.stop?.('gaze')
      settle()
    }
  }

  function cancelCalibration() {
    if (!activeCal) return false
    activeCal.abort(fail('CAL_CANCELLED', '已取消校準'))
    return true
  }

  function shutdown() {
    cancelCalibration()
    stopEngineNow()
  }

  return {
    status,
    getLookingDisplayId,
    applyConfig,
    ensureAssets,
    setOverlayVisible,
    refreshDisplays,
    setSuspended,
    notifyManualMove,
    startCalibration,
    cancelCalibration,
    listCameras,
    shutdown
  }
}

module.exports = { createGazeTracker }
