'use strict'

/** 即時語音的靜音過濾：沒講話就不送聲音給雲端，省錢。 */

const GATE_PRE_ROLL = 3 // 開口前保留 300ms（3 × 100ms），避免吃掉第一個字
const GATE_HANGOVER = 15 // 說完後多送 1.5 秒尾段靜音，讓模型自然判定說完（End-of-Turn）
const GATE_MIN_RMS = 0.011
const GATE_FLOOR_MIN = 0.003
const GATE_FLOOR_MAX = 0.03

/** 計算 base64 PCM16（little-endian）音訊區塊的正規化 RMS（0～1） */
function pcm16Rms(base64Pcm) {
  const buf = Buffer.from(base64Pcm, 'base64')
  const count = Math.floor(buf.length / 2)
  if (!count) return 0
  let sumSq = 0
  for (let i = 0; i < count; i += 1) {
    const s = buf.readInt16LE(i * 2) / 32768
    sumSq += s * s
  }
  return Math.sqrt(sumSq / count)
}

/**
 * 本機靜音過濾（Noise Gate）：
 * - 沒講話時不往雲端送空白音訊（大幅省下 1,500 audio tokens／分鐘的隱藏開銷）
 * - 偵測到開口立刻補送前 300ms 緩衝，說完多送 1.5 秒尾音讓 Gemini VAD 穩定觸發回覆
 */
function createSilenceGate() {
  let noiseFloor = 0.007
  let hangover = 0
  let speaking = false
  /** @type {string[]} */
  let preRoll = []
  return {
    reset() {
      noiseFloor = 0.007
      hangover = 0
      speaking = false
      preRoll = []
    },
    /** 本機此刻是否正偵測到使用者開口 */
    isSpeaking: () => speaking,
    /** @param {string} chunk @returns {string[]} 這次要送出的音訊區塊（空陣列＝靜音略過） */
    feed(chunk) {
      const rms = pcm16Rms(chunk)
      const threshold = Math.max(GATE_MIN_RMS, noiseFloor * 2.5)
      if (rms >= threshold) {
        const out = hangover === 0 && preRoll.length ? [...preRoll, chunk] : [chunk]
        preRoll = []
        hangover = GATE_HANGOVER
        speaking = true
        return out
      }
      speaking = false
      if (hangover > 0) {
        hangover -= 1
        return [chunk]
      }
      noiseFloor = Math.max(GATE_FLOOR_MIN, Math.min(GATE_FLOOR_MAX, noiseFloor * 0.96 + rms * 0.04))
      preRoll.push(chunk)
      if (preRoll.length > GATE_PRE_ROLL) preRoll.shift()
      return []
    }
  }
}

module.exports = { createSilenceGate }
