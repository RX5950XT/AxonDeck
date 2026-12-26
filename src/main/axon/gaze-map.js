'use strict'

/**
 * 扭頭跟隨的計算：視線角度對應哪一塊螢幕、平滑、校準資料。純函式，鏡頭與狀態在 gaze.js。
 */

const { sortDisplays } = require('./displays')

const EMA_SLOW = 0.20
const EMA_FAST = 0.65
const FAST_DELTA = 0.09
/** 磁滯上限（以實際視線角度為單位，不隨兩塊螢幕間距拉大而膨脹） */
const HYSTERESIS_ANGLE = 0.032
const HYSTERESIS_MAX_FRAC = 0.18
/** 校準格式版本：換過角度公式時自動淘汰舊公式殘留數值，避免壞座標拖累判斷 */
const CAL_VERSION = 2
/** 桌面視距與實體弧形螢幕估算（以單塊標準 16:9 主螢幕水平張角約 42° 推算物理空間各螢幕中心角度） */
const REF_DISPLAY_FOV_RAD = (42 * Math.PI) / 180
const REF_VERTICAL_FOV_RAD = (26 * Math.PI) / 180
const CURVE_FACTOR = 0.82
const YAW_PER_RAD = 0.44
const PITCH_PER_RAD = 0.42
const CAL_MIN_SAMPLES = 3
const CAL_STABLE_DELTA = 0.035

const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000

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

/** 有沒有哪一塊接著的螢幕還沒校準過；少接一塊不用重來，跟 resolveTargets 的判斷一致 */
function isCalibrationStale(displays, calibration) {
  const saved = new Set((calibration?.displays || []).map(({ id }) => Number(id)))
  return saved.size >= 2 && !displays.every(({ id }) => saved.has(Number(id)))
}

/** 橫排的螢幕，相鄰兩塊的轉頭方向要分得開；分不開就回那兩筆 */
function confusedPair(displays, recorded) {
  const axes = layoutAxes(displays)
  if (!axes.useX || axes.useY) return null
  const at = recorded.findIndex((row, i) => i > 0 && row.yaw - recorded[i - 1].yaw < 0.04)
  return at < 0 ? null : [recorded[at - 1], recorded[at]]
}

module.exports = { CAL_VERSION, CAL_MIN_SAMPLES, median3, smoothSample, evaluateDisplay, medianPoint, sanitizeCalibration, isCalibrationStale, confusedPair }
