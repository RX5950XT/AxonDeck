'use strict'

/**
 * Axon 多螢幕扭頭／眼神跟隨（階段 2D）：
 * - 透過 `axondeck-studio gaze`（YuNet 5 臉部關鍵點＋虹膜中心偏移）於本機低頻（10 Hz）追蹤使用者正看著哪塊螢幕
 * - 零校準即可用（依螢幕實體幾何自動分區），同時支援 Axon 設定裡的「每塊螢幕看 1 秒」快速校準
 * - 只在「多螢幕＋懸浮視窗打開且啟用」或「正在校準」時開啟鏡頭；關掉懸浮視窗 3.5 秒後自動釋放鏡頭
 */

const { execFile } = require('child_process')
const fs = require('fs')
const path = require('path')
const { isWindows } = require('../platform')
const { resolveProbeExe } = require('../native-probe')
const { createAssets } = require('../studio/assets')
const { createEngine } = require('../studio/engine')
const { fail } = require('../user-error')

const EMA_SLOW = 0.20
const EMA_FAST = 0.65
const FAST_DELTA = 0.09
const DWELL_FAST_MS = 180
const DWELL_EDGE_MS = 360
/** 剛切完螢幕後的防橫跳緩衝：這段時間內切回上一塊螢幕需要更明確的停留與偏離，避免在兩螢幕邊界反覆閃跳 */
const SWITCH_HOLD_MS = 750
const RETURN_DWELL_MS = 550
/** 磁滯上限（以實際視線角度為單位，不隨兩塊螢幕間距拉大而膨脹） */
const HYSTERESIS_ANGLE = 0.032
const HYSTERESIS_MAX_FRAC = 0.18
/** 校準格式版本：換過角度公式時自動淘汰舊公式殘留數值，避免壞座標拖累判斷 */
const CAL_VERSION = 2
const FACE_LOST_GRACE_MS = 320
const MANUAL_HOLD_MS = 4000
const IDLE_STOP_MS = 3500
const LOOKING_FRESH_MS = 3500
/** 桌面視距與實體弧形螢幕估算（以單塊標準 16:9 主螢幕水平張角約 42° 推算物理空間各螢幕中心角度） */
const REF_DISPLAY_FOV_RAD = (42 * Math.PI) / 180
const REF_VERTICAL_FOV_RAD = (26 * Math.PI) / 180
const CURVE_FACTOR = 0.82
const YAW_PER_RAD = 0.44
const PITCH_PER_RAD = 0.42
const CAL_PREPARE_MS = 1200
const CAL_COLLECT_MS = 1200
const CAL_EXTRA_WAIT_MS = 1500
const CAL_MIN_SAMPLES = 3
const CAL_STABLE_DELTA = 0.035

const PROBLEMS = Object.freeze({
  CAMERA_BUSY: '鏡頭正被外部視訊程式佔用（AxonDeck 內的虛擬鏡頭與手勢滑鼠已自動共用），請先關閉該程式或改選其他鏡頭。',
  CAMERA_DENIED: '系統未允許存取鏡頭，請到 Windows 設定 → 隱私權與安全性 → 相機開啟權限。',
  CAMERA_NONE: '找不到可用的實體鏡頭，請確認鏡頭已接好。',
  CAMERA_LOST: '鏡頭已斷線，請重新接好再開啟。',
  VISION_FAILED: '臉部追蹤模型啟動失敗，請再試一次。'
})

const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000

/** 依實體位置左到右、上到下排序螢幕 */
function sortDisplays(displays) {
  return [...(Array.isArray(displays) ? displays : [])].sort((a, b) => {
    const dx = (a.bounds?.x || 0) - (b.bounds?.x || 0)
    if (Math.abs(dx) > 60) return dx
    return (a.bounds?.y || 0) - (b.bounds?.y || 0)
  })
}

/** 判斷目前多螢幕排列屬於橫向、縱向或雙軸 */
function layoutAxes(displays) {
  const centers = displays.map((d) => ({
    x: (d.bounds?.x || 0) + (d.bounds?.width || 1920) / 2,
    y: (d.bounds?.y || 0) + (d.bounds?.height || 1080) / 2,
    w: d.bounds?.width || 1920,
    h: d.bounds?.height || 1080
  }))
  const xs = centers.map((c) => c.x)
  const ys = centers.map((c) => c.y)
  const avgW = centers.reduce((s, c) => s + c.w, 0) / Math.max(1, centers.length)
  const avgH = centers.reduce((s, c) => s + c.h, 0) / Math.max(1, centers.length)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const spreadX = maxX - minX
  const spreadY = maxY - minY
  const useX = spreadX >= avgW * 0.35 || spreadY < avgH * 0.35
  const useY = spreadY >= avgH * 0.35
  return { centers, minX, maxX, minY, maxY, spreadX, spreadY, useX, useY }
}

/** 依實體擺設與實際寬高比例推算每塊螢幕在物理桌面的對應視線角 (yaw, pitch) */
function predictPhysicalTargets(ordered, axes) {
  const refW = Math.max(800, ordered.reduce((m, d) => Math.max(m, d.bounds?.width || 0), 0))
  const refH = Math.max(600, ordered.reduce((m, d) => Math.max(m, d.bounds?.height || 0), 0))
  const primary = ordered.find((d) => d.bounds?.x === 0 && d.bounds?.y === 0) || ordered[Math.floor(ordered.length / 2)]
  const anchorX = (primary.bounds?.x || 0) + (primary.bounds?.width || refW) / 2
  const anchorY = (primary.bounds?.y || 0) + (primary.bounds?.height || refH) / 2
  return ordered.map((display, i) => {
    const c = axes.centers[i]
    const thetaX = axes.useX ? Math.max(-1.05, Math.min(1.05, ((c.x - anchorX) / refW) * REF_DISPLAY_FOV_RAD * CURVE_FACTOR)) : 0
    const thetaY = axes.useY ? Math.max(-0.85, Math.min(0.85, ((c.y - anchorY) / refH) * REF_VERTICAL_FOV_RAD * CURVE_FACTOR)) : 0
    return {
      display,
      yaw: round4(Math.sin(thetaX) * YAW_PER_RAD),
      pitch: round4(Math.sin(thetaY) * PITCH_PER_RAD)
    }
  })
}

/** 建立每個螢幕對應的目標 (yaw, pitch)：優先套用使用者校準，否則依螢幕實體擺法推算物理角度；橫排螢幕固定只用水平 yaw 避免低頭／抬頭造成誤切 */
function resolveTargets(displays, calibration) {
  const ordered = sortDisplays(displays)
  const axes = layoutAxes(ordered)
  const saved = Array.isArray(calibration?.displays) ? calibration.displays : []
  if (saved.length >= 2) {
    const byId = new Map(saved.map((row) => [Number(row.id), row]))
    const exact = ordered.map((d) => byId.get(Number(d.id)))
    if (exact.every(Boolean)) {
      const targets = ordered.map((display, i) => ({ display, yaw: Number(exact[i].yaw) || 0, pitch: Number(exact[i].pitch) || 0 }))
      return { calibrated: true, axes, targets }
    }
    if (saved.length === ordered.length) {
      const targets = ordered.map((display, i) => ({ display, yaw: Number(saved[i].yaw) || 0, pitch: Number(saved[i].pitch) || 0 }))
      return { calibrated: true, axes, targets }
    }
  }
  return {
    calibrated: false,
    axes,
    targets: predictPhysicalTargets(ordered, axes)
  }
}

/** 3 幀中位數濾波：直接抹掉單幀眨眼／YuNet 關鍵點抖動尖峰，同時保留真實快速轉頭 */
function median3(window) {
  if (window.length === 1) return window[0]
  if (window.length === 2) return { yaw: (window[0].yaw + window[1].yaw) / 2, pitch: (window[0].pitch + window[1].pitch) / 2 }
  const mid = (a, b, c) => (a <= b ? (b <= c ? b : Math.max(a, c)) : (a <= c ? a : Math.max(b, c)))
  return {
    yaw: mid(window[0].yaw, window[1].yaw, window[2].yaw),
    pitch: mid(window[0].pitch, window[1].pitch, window[2].pitch)
  }
}

/** 速度自適應平滑：轉頭快時立刻跟上（零拖泥帶水），靜止時維持穩定不抖動 */
function smoothSample(prev, yaw, pitch) {
  if (!prev) return { yaw, pitch }
  const delta = Math.hypot(yaw - prev.yaw, pitch - prev.pitch)
  const ratio = Math.min(1, delta / FAST_DELTA)
  const alpha = EMA_SLOW + (EMA_FAST - EMA_SLOW) * ratio
  return {
    yaw: prev.yaw + alpha * (yaw - prev.yaw),
    pitch: prev.pitch + alpha * (pitch - prev.pitch)
  }
}

/** 計算目前 (yaw, pitch) 對應哪一塊螢幕，用成對向量投影＋固定上限磁滯，避免間距較寬的側邊螢幕切換變頓 */
function evaluateDisplay({ yaw, pitch, displays, currentId, calibration }) {
  if (!Array.isArray(displays) || displays.length < 2) return null
  const { axes, targets } = resolveTargets(displays, calibration)
  const vec = (a, b) => ({ dx: axes.useX ? (b.yaw - a.yaw) : 0, dy: axes.useY ? (b.pitch - a.pitch) : 0 })
  const distOf = (t) => {
    const { dx, dy } = vec(t, { yaw, pitch })
    return Math.hypot(dx, dy)
  }
  let best = targets[0]
  let bestDist = distOf(best)
  let current = null
  for (const t of targets) {
    const d = distOf(t)
    if (t.display.id === currentId) current = t
    if (d < bestDist) { best = t; bestDist = d }
  }
  if (current && best.display.id !== current.display.id) {
    const seg = vec(current, best)
    const gap = Math.hypot(seg.dx, seg.dy)
    if (gap > 1e-4) {
      const rel = vec(current, { yaw, pitch })
      // t = 0 在原螢幕中心、t = 0.5 在正中線、t = 1 在目標螢幕中心
      const t = (rel.dx * seg.dx + rel.dy * seg.dy) / (gap * gap)
      const hyst = Math.min(HYSTERESIS_MAX_FRAC, HYSTERESIS_ANGLE / gap)
      const need = 0.5 + hyst
      if (t < need) return { display: current.display, decisive: false }
      return { display: best.display, decisive: t >= need + 0.16 }
    }
  }
  return { display: best.display, decisive: true }
}

function pickDisplay(args) {
  return evaluateDisplay(args)?.display || null
}

/** 去頭去尾取中位均值，先濾掉轉頭途中還在移動的過渡幀，抗眨眼與偶發偏頭雜訊 */
function medianPoint(samples) {
  if (!samples.length) return null
  let stable = samples
  if (samples.length >= 5) {
    const settled = []
    for (let i = 1; i < samples.length; i += 1) {
      if (Math.hypot(samples[i].yaw - samples[i - 1].yaw, samples[i].pitch - samples[i - 1].pitch) <= CAL_STABLE_DELTA) {
        settled.push(samples[i])
      }
    }
    if (settled.length >= CAL_MIN_SAMPLES) stable = settled
  }
  const trimmed = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b)
    const cut = Math.floor(sorted.length * 0.15)
    const core = sorted.slice(cut, sorted.length - cut || sorted.length)
    return round4(core.reduce((s, v) => s + v, 0) / core.length)
  }
  return { yaw: trimmed(stable.map((s) => s.yaw)), pitch: trimmed(stable.map((s) => s.pitch)) }
}

/** 驗證與清理存進 axon.json 的校準資料（舊版公式存的座標自動淘汰，避免拖累新公式） */
function sanitizeCalibration(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.displays)) return null
  if (Number(raw.version) !== CAL_VERSION) return null
  const displays = raw.displays
    .filter((d) => d && Number.isFinite(Number(d.id)) && Number.isFinite(Number(d.yaw)) && Number.isFinite(Number(d.pitch)))
    .slice(0, 12)
    .map((d) => ({
      id: Number(d.id),
      label: String(d.label || '').slice(0, 48),
      yaw: Math.max(-1.5, Math.min(1.5, round4(d.yaw))),
      pitch: Math.max(-1.5, Math.min(1.5, round4(d.pitch)))
    }))
  if (displays.length < 2) return null
  return { version: CAL_VERSION, updatedAt: Number(raw.updatedAt) || Date.now(), displays }
}

function snapPx(dip, scale) {
  const raw = Math.round((Number(dip) || 0) * scale)
  if (Math.abs(scale - 1) < 0.01) return raw
  const near8 = Math.round(raw / 8) * 8
  return Math.abs(raw - near8) <= 1 ? near8 : raw
}

function physicalSize(d) {
  const s = Number(d?.scaleFactor) || 1
  return {
    width: snapPx(d?.bounds?.width, s),
    height: snapPx(d?.bounds?.height, s)
  }
}

function displayLabel(display, index) {
  const tag = display.internal ? '內建螢幕' : `螢幕 ${index + 1}`
  const { width, height } = physicalSize(display)
  return `${tag}（${width}×${height}）`
}

/** 整理目前所有螢幕的空間排列摘要，給設定畫面與狀態同步使用 */
function summarizeDisplays(displays, primaryId, lookingId, overlayId) {
  const ordered = sortDisplays(displays)
  if (!ordered.length) return []
  const axes = layoutAxes(ordered)
  return ordered.map((d, i) => {
    const c = axes.centers[i]
    const tags = []
    if (ordered.length > 1) {
      if (axes.useX) tags.push(c.x <= axes.minX + 80 ? '左側' : c.x >= axes.maxX - 80 ? '右側' : '中間')
      if (axes.useY) tags.push(c.y <= axes.minY + 80 ? '上方' : c.y >= axes.maxY - 80 ? '下方' : '中層')
    }
    const portrait = (d.bounds?.height || 0) > (d.bounds?.width || 0)
    const phys = physicalSize(d)
    return {
      id: d.id,
      index: i + 1,
      pos: tags.join('') || '單螢幕',
      primary: primaryId != null && d.id === primaryId,
      portrait,
      width: phys.width,
      height: phys.height,
      scale: Number(d.scaleFactor) || 1,
      looking: lookingId != null && d.id === lookingId,
      hasOverlay: overlayId != null && d.id === overlayId
    }
  })
}

/** 判斷既有校準是否與目前的螢幕清單脫節（換接螢幕、螢幕數改變或 ID 全部對不上） */
function isCalibrationStale(displays, calibration) {
  const saved = Array.isArray(calibration?.displays) ? calibration.displays : []
  if (saved.length < 2) return false
  if (saved.length !== displays.length) return true
  const currentIds = new Set(displays.map((d) => Number(d.id)))
  return !saved.every((row) => currentIds.has(Number(row.id)))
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
  const engineExe = () => (isWindows ? resolveProbeExe({ name: 'axondeck-studio.exe', folder: 'studio' }) : '')
  const supported = () => Boolean(isWindows && engineExe())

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

  function stopEngineNow() {
    clearIdleTimer()
    engineReady = false
    resetTracking()
    const current = engine
    engine = null
    resolveReadyWaiters(fail('GAZE_STOPPED', '追蹤已停止'))
    if (current) void current.stop()
    if (!activeCal && !downloading) {
      state = enabled ? 'standby' : 'off'
      emitStatus()
    }
  }

  function scheduleIdleStop() {
    if (idleTimer || !engine) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (!activeCal && (!enabled || !overlayOpen || (deps.getDisplays?.() || []).length < 2)) {
        stopEngineNow()
      }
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

  function startEngine() {
    clearIdleTimer()
    if (!supported()) throw fail('GAZE_UNSUPPORTED', '目前僅 Windows 支援多螢幕鏡頭扭頭跟隨')
    if (!assets.ready('gaze')) throw fail('GAZE_NOT_INSTALLED', '尚未下載臉部偵測模型')
    if (engine) {
      if (engineReady) engine.send({ cmd: 'camera', id: camera })
      return
    }
    error = ''
    engineReady = false
    state = activeCal ? 'calibrating' : 'starting'
    emitStatus()
    engine = createEngine({
      name: 'gaze',
      exe: engineExe,
      args: () => ['gaze', '--runtime', assets.runtimeDir, '--model', assets.modelPath('face')],
      onReady: () => {
        engineReady = true
        engine?.send({ cmd: 'camera', id: camera })
        state = activeCal ? 'calibrating' : 'tracking'
        emitStatus()
        resolveReadyWaiters(null)
      },
      onMessage: (msg) => {
        if (msg.type === 'gaze') {
          handleSample(msg)
          return
        }
        if (msg.type === 'error') {
          const text = PROBLEMS[msg.code] || '鏡頭扭頭跟隨發生錯誤，請稍後再試。'
          error = text
          state = 'error'
          faceSeen = false
          const current = engine
          engine = null
          engineReady = false
          if (current) void current.stop()
          resolveReadyWaiters(fail(msg.code || 'GAZE_ERROR', text))
          if (activeCal) activeCal.abort(fail(msg.code || 'GAZE_ERROR', text))
          emitStatus()
        }
      },
      onExit: (willRetry) => {
        engineReady = false
        faceSeen = false
        if (!willRetry && engine) {
          engine = null
          if (!error) error = '臉部追蹤元件意外中止，請重新開啟。'
          state = 'error'
          resolveReadyWaiters(fail('GAZE_EXITED', error))
          emitStatus()
        }
      }
    })
    engine.start()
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
    const displays = deps.getDisplays?.() || []
    const shouldRun = !suspended && supported() && enabled && overlayOpen && displays.length >= 2 && assets.ready('gaze')
    if (shouldRun) {
      error = ''
      startEngine()
    } else if (!enabled || suspended) {
      error = ''
      stopEngineNow()
    } else if (engine) {
      scheduleIdleStop()
    } else {
      state = 'standby'
      emitStatus()
    }
  }

  async function ensureAssets() {
    if (!supported()) throw fail('GAZE_UNSUPPORTED', '目前僅 Windows 支援多螢幕鏡頭扭頭跟隨')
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
    let cameraChanged = false
    if (Object.hasOwn(next, 'enabled')) enabled = Boolean(next.enabled)
    if (Object.hasOwn(next, 'camera')) {
      const cam = String(next.camera || '')
      if (cam !== camera) { camera = cam; cameraChanged = true }
    }
    if (Object.hasOwn(next, 'calibration')) calibration = sanitizeCalibration(next.calibration)
    if (enabled && supported() && !assets.ready('gaze')) {
      await ensureAssets()
    }
    if (cameraChanged && engine && engineReady) {
      resetTracking()
      engine.send({ cmd: 'camera', id: camera })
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

  async function startCalibration() {
    if (!supported()) throw fail('GAZE_UNSUPPORTED', '目前僅 Windows 支援多螢幕鏡頭扭頭跟隨')
    const displays = sortDisplays(deps.getDisplays?.() || [])
    if (displays.length < 2) throw fail('SINGLE_DISPLAY', '目前只偵測到 1 塊螢幕，接上多螢幕時才會用到扭頭跟隨與校準。')
    if (activeCal) cancelCalibration()

    await ensureAssets()

    let cancelled = false
    let abortErr = null
    const abortWaiters = new Set()
    const sleep = (ms) => new Promise((resolve, reject) => {
      if (cancelled) { reject(abortErr || fail('CAL_CANCELLED', '已取消校準')); return }
      const onAbort = (err) => { clearTimeout(t); abortWaiters.delete(onAbort); reject(err) }
      const t = setTimeout(() => { abortWaiters.delete(onAbort); resolve() }, ms)
      abortWaiters.add(onAbort)
    })

    activeCal = {
      collecting: false,
      samples: [],
      info: { step: 0, total: displays.length, displayId: null, displayLabel: '', phase: 'prepare', progress: 0 },
      abort: (err) => {
        if (cancelled) return
        cancelled = true
        abortErr = err
        for (const fn of [...abortWaiters]) fn(err)
      }
    }

    const glow = deps.getGlow?.()
    error = ''
    state = 'calibrating'
    emitStatus()

    try {
      startEngine()
      await waitForReady(6000)
      const recorded = []

      for (let i = 0; i < displays.length; i += 1) {
        const display = displays[i]
        const label = displayLabel(display, i)
        activeCal.collecting = false
        activeCal.samples = []
        activeCal.info = { step: i + 1, total: displays.length, displayId: display.id, displayLabel: label, phase: 'prepare', progress: 0 }
        emitStatus()

        glow?.hold(display)
        glow?.setBanner?.({ title: `快速校準（${i + 1} / ${displays.length}）`, detail: `請自然看著「${label}」…`, progress: 0 })
        await sleep(CAL_PREPARE_MS)

        activeCal.collecting = true
        activeCal.info = { ...activeCal.info, phase: 'collect', progress: 5 }
        emitStatus()

        const collectStart = Date.now()
        const deadline = collectStart + CAL_COLLECT_MS
        while (Date.now() < deadline) {
          const pct = Math.min(100, Math.round(((Date.now() - collectStart) / CAL_COLLECT_MS) * 100))
          activeCal.info = { ...activeCal.info, progress: pct }
          glow?.setBanner?.({ title: `快速校準（${i + 1} / ${displays.length}）`, detail: faceSeen ? `偵測中，請保持看著「${label}」` : '尚未看到臉部，請面向螢幕…', progress: pct })
          emitStatus()
          await sleep(120)
        }
        if (activeCal.samples.length < CAL_MIN_SAMPLES) {
          const extraEnd = Date.now() + CAL_EXTRA_WAIT_MS
          while (Date.now() < extraEnd && activeCal.samples.length < CAL_MIN_SAMPLES) {
            glow?.setBanner?.({ title: `快速校準（${i + 1} / ${displays.length}）`, detail: '請確認鏡頭看得見你的臉…', progress: 100 })
            await sleep(150)
          }
        }
        activeCal.collecting = false
        const pt = medianPoint(activeCal.samples)
        if (!pt || activeCal.samples.length < CAL_MIN_SAMPLES) {
          throw fail('NO_FACE', `校準「${label}」時沒有偵測到臉部，請確認光線與鏡頭角度後再試一次。`)
        }
        recorded.push({ id: display.id, label, yaw: pt.yaw, pitch: pt.pitch })
      }

      const axes = layoutAxes(displays)
      if (axes.useX && !axes.useY) {
        for (let i = 1; i < recorded.length; i += 1) {
          if (recorded[i].yaw - recorded[i - 1].yaw < 0.04) {
            throw fail('CAL_ORDER', `「${recorded[i - 1].label}」與「${recorded[i].label}」的轉頭方向太接近或順序顛倒，請依提示確實轉頭看著亮邊螢幕再試一次。`)
          }
        }
      }

      const result = sanitizeCalibration({ version: CAL_VERSION, updatedAt: Date.now(), displays: recorded })
      calibration = result
      await deps.onCalibrationSaved?.(result)
      glow?.setBanner?.({ title: '快速校準完成', detail: `已記住 ${recorded.length} 塊螢幕的視線方向`, progress: 100 })
      await sleep(700).catch(() => {})
      return { calibration: result, status: status() }
    } finally {
      activeCal = null
      glow?.clearBanner?.()
      glow?.stop?.()
      if (!enabled || !overlayOpen || (deps.getDisplays?.() || []).length < 2) {
        stopEngineNow()
      } else {
        state = engineReady ? 'tracking' : 'starting'
        emitStatus()
      }
    }
  }

  function cancelCalibration() {
    if (!activeCal) return false
    activeCal.abort(fail('CAL_CANCELLED', '已取消校準'))
    return true
  }

  function listCameras() {
    const exe = engineExe()
    if (!exe || !fs.existsSync(exe)) return Promise.resolve([])
    return new Promise((resolve) => {
      execFile(exe, ['devices'], { windowsHide: true, timeout: 6000 }, (err, stdout) => {
        if (err) { resolve([]); return }
        for (const line of String(stdout || '').split(/\r?\n/)) {
          if (!line.trim()) continue
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'devices' && Array.isArray(msg.cameras)) {
              resolve(msg.cameras.map((c) => ({ id: String(c.id || ''), name: String(c.name || '') })).filter((c) => c.id && c.name))
              return
            }
          } catch { /* ignore */ }
        }
        resolve([])
      })
    })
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

module.exports = {
  createGazeTracker,
  sortDisplays,
  layoutAxes,
  predictPhysicalTargets,
  resolveTargets,
  smoothSample,
  evaluateDisplay,
  pickDisplay,
  medianPoint,
  sanitizeCalibration,
  summarizeDisplays,
  isCalibrationStale
}
