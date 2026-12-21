'use strict'

/** 收音與鏡頭頁的設定：預設值、逐欄驗證。renderer 送來的每一欄都要過這裡。 */

const DEFAULTS = {
  mic: { enabled: false, input: '', strength: 100, autoLevel: true },
  camera: {
    enabled: false, camera: '', background: 'blur', blur: 50, color: '#2f4f4a', image: '', thumb: '',
    follow: true, framing: 40, mirror: false, quality: 'auto', gpu: 0
  }
}

const bool = (value) => typeof value === 'boolean'
const percent = (value) => Number.isFinite(value) && value >= 0 && value <= 100
const deviceId = (value) => typeof value === 'string' && value.length <= 1024
const oneOf = (...list) => (value) => list.includes(value)

/** image／thumb 不在表上：只有 main 自己選檔後能寫 */
const RULES = {
  mic: { enabled: bool, input: deviceId, strength: percent, autoLevel: bool },
  camera: {
    enabled: bool,
    camera: deviceId,
    background: oneOf('none', 'blur', 'image', 'color'),
    blur: percent,
    color: (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value),
    follow: bool,
    framing: percent,
    mirror: bool,
    quality: oneOf('auto', 'gpu', 'light'),
    gpu: (value) => Number.isInteger(value) && value >= 0 && value < 16
  }
}

/** @param {'mic'|'camera'} kind */
function cleanPatch(kind, patch) {
  const rules = RULES[kind]
  return Object.fromEntries(Object.entries(patch || {}).filter(([key, value]) => Object.hasOwn(rules, key) && rules[key](value)))
}

/** 存檔可能是舊版或被改壞：不合格的欄位退回預設 */
function normalize(saved) {
  const { image, thumb } = saved?.camera || {}
  const picture = typeof image === 'string' && typeof thumb === 'string' ? { image, thumb } : {}
  return {
    mic: { ...DEFAULTS.mic, ...cleanPatch('mic', saved?.mic) },
    camera: { ...DEFAULTS.camera, ...cleanPatch('camera', saved?.camera), ...picture }
  }
}

module.exports = { cleanPatch, normalize }
