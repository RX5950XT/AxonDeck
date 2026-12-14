'use strict'

/**
 * AxonDeck - 語音輸入音訊前處理與靜音守門（純函式，無 electron 依賴，可 node 直測）
 *
 * 目標：
 *   1. 80Hz 一階高通濾波：濾掉 DC offset、冷氣／電扇低頻嗡聲與桌面敲擊震動
 *   2. 訊號層靜音守門：沒說話、純底噪或極短按鍵雜音直接擋掉，絕不送給 ASR 腦補幻聽
 *   3. 頭尾靜音裁切（各留 ~220ms 緩衝保留子音／尾音）
 *   4. 安全音量正規化：只在確認有語音後才拉升偏小聲音，不放大純底噪
 *   5. 智慧切段：長錄音切在最安靜停頓處，避免切斷中英夾雜單字
 */

const DEFAULT_SAMPLE_RATE = 16000
/** 一階高通截止頻率（Hz）：保留人聲基頻（男聲最低 ~85Hz），濾掉低頻震動與直流偏移 */
const HIGHPASS_HZ = 80
/** 分析窗長（ms） */
const FRAME_MS = 20
/** 絕對最小語音 RMS 門檻（低於此值一律不算說話） */
const MIN_SPEECH_RMS = 0.012
/** 絕對最小峰值門檻（防低振幅長雜音誤過關） */
const MIN_SPEECH_PEAK = 0.03
/** 相對底噪倍率：語音 RMS 須高於估算底噪的倍數 */
const NOISE_MULTIPLIER = 2.6
/** 至少要有這麼多毫秒的有效語音才算有講話（擋掉單次按鍵／咳嗽短脈衝） */
const MIN_SPEECH_MS = 160
/** 頭尾裁切時各自保留的緩衝（ms），保護開頭氣音與結尾尾音 */
const TRIM_PAD_MS = 220
/** 音量正規化目標峰值與最大增益倍率 */
const NORM_TRIGGER_PEAK = 0.45
const NORM_TARGET_PEAK = 0.85
const NORM_MAX_GAIN = 6

/**
 * 一階 RC 高通濾波器（不可變，回傳新 Float32Array）
 * @param {Float32Array} samples
 * @param {number} [sampleRate]
 * @param {number} [cutoffHz]
 * @returns {Float32Array}
 */
function highPassFilter(samples, sampleRate = DEFAULT_SAMPLE_RATE, cutoffHz = HIGHPASS_HZ) {
  const out = new Float32Array(samples.length)
  if (samples.length === 0) return out
  const dt = 1 / Math.max(1, sampleRate)
  const rc = 1 / (2 * Math.PI * cutoffHz)
  const alpha = rc / (rc + dt)
  let prevX = Number.isFinite(samples[0]) ? samples[0] : 0
  let prevY = 0
  out[0] = 0
  for (let i = 1; i < samples.length; i++) {
    const x = Number.isFinite(samples[i]) ? samples[i] : 0
    const y = alpha * (prevY + x - prevX)
    out[i] = y
    prevX = x
    prevY = y
  }
  return out
}

/**
 * 計算每個 20ms frame 的 RMS 與峰值
 * @param {Float32Array} samples
 * @param {number} frameSize
 * @returns {{ rms: Float32Array, peak: Float32Array }}
 */
function analyzeFrames(samples, frameSize) {
  const count = Math.floor(samples.length / frameSize)
  const rms = new Float32Array(count)
  const peak = new Float32Array(count)
  for (let f = 0; f < count; f++) {
    const start = f * frameSize
    let sum = 0
    let maxAbs = 0
    for (let i = 0; i < frameSize; i++) {
      const v = samples[start + i]
      const a = Math.abs(v)
      sum += v * v
      if (a > maxAbs) maxAbs = a
    }
    rms[f] = Math.sqrt(sum / frameSize)
    peak[f] = maxAbs
  }
  return { rms, peak }
}

/**
 * 估算底噪（取較安靜的前 25% frame 中位 RMS）
 * @param {Float32Array} rms
 * @returns {number}
 */
function estimateNoiseFloor(rms) {
  if (!rms.length) return 0
  const sorted = Float32Array.from(rms).sort()
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * 0.2)))
  return sorted[idx]
}

/**
 * 對有效語音做安全音量正規化（不可變，回傳新陣列；夠大聲時原樣回傳）
 * @param {Float32Array} samples
 * @returns {Float32Array}
 */
function normalizeSpeechLevel(samples) {
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i])
    if (a > peak) peak = a
  }
  if (peak <= 0 || peak >= NORM_TRIGGER_PEAK) return samples
  const gain = Math.min(NORM_MAX_GAIN, NORM_TARGET_PEAK / peak)
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] * gain
    out[i] = v > 1 ? 1 : v < -1 ? -1 : v
  }
  return out
}

/**
 * 完整前處理：高通濾波 → 語音偵測守門 → 頭尾裁切 → 音量正規化。
 *
 * @param {Float32Array} rawSamples
 * @param {number} [sampleRate]
 * @returns {{ hasSpeech: boolean, samples: Float32Array, speechMs: number, peak: number }}
 */
function prepareSpeechAudio(rawSamples, sampleRate = DEFAULT_SAMPLE_RATE) {
  if (!rawSamples || !rawSamples.length) {
    return { hasSpeech: false, samples: new Float32Array(0), speechMs: 0, peak: 0 }
  }
  const rate = Number(sampleRate) > 0 ? Number(sampleRate) : DEFAULT_SAMPLE_RATE
  const frameSize = Math.max(1, Math.round((rate * FRAME_MS) / 1000))
  const filtered = highPassFilter(rawSamples, rate)
  const { rms, peak } = analyzeFrames(filtered, frameSize)
  if (!rms.length) {
    return { hasSpeech: false, samples: new Float32Array(0), speechMs: 0, peak: 0 }
  }

  const noiseFloor = estimateNoiseFloor(rms)
  const speechThreshold = Math.max(MIN_SPEECH_RMS, noiseFloor * NOISE_MULTIPLIER)
  const minSpeechFrames = Math.max(1, Math.ceil(MIN_SPEECH_MS / FRAME_MS))

  let activeFrames = 0
  let maxSpeechPeak = 0
  let firstActive = -1
  let lastActive = -1
  for (let f = 0; f < rms.length; f++) {
    if (rms[f] >= speechThreshold && peak[f] >= MIN_SPEECH_PEAK) {
      activeFrames++
      if (peak[f] > maxSpeechPeak) maxSpeechPeak = peak[f]
      if (firstActive < 0) firstActive = f
      lastActive = f
    }
  }

  const speechMs = activeFrames * FRAME_MS
  if (activeFrames < minSpeechFrames || maxSpeechPeak < MIN_SPEECH_PEAK) {
    return { hasSpeech: false, samples: new Float32Array(0), speechMs, peak: maxSpeechPeak }
  }

  const padFrames = Math.ceil(TRIM_PAD_MS / FRAME_MS)
  const startFrame = Math.max(0, firstActive - padFrames)
  const endFrame = Math.min(rms.length, lastActive + 1 + padFrames)
  const startSample = startFrame * frameSize
  const endSample = Math.min(filtered.length, endFrame * frameSize)
  const trimmed = filtered.slice(startSample, endSample)
  const normalized = normalizeSpeechLevel(trimmed)

  return {
    hasSpeech: true,
    samples: normalized,
    speechMs,
    peak: maxSpeechPeak
  }
}

module.exports = {
  highPassFilter,
  estimateNoiseFloor,
  normalizeSpeechLevel,
  prepareSpeechAudio,
  MIN_SPEECH_RMS,
  MIN_SPEECH_MS
}
