'use strict'

/**
 * AxonDeck - 語音輸入音訊前處理（無 electron 依賴，可 node 直測）
 *
 *   1. Silero VAD 判斷有沒有人在說話：沒有就整段不送，ASR 沒東西可以腦補
 *   2. 只留說話的部分（前後各留 450ms），中間長停頓拿掉：Whisper 遇到長靜音也會編字，送的音訊也比較短
 *   3. 80Hz 高通濾掉冷氣、桌面震動；偏小聲的再拉大
 */

const vad = require('./vad')

const DEFAULT_SAMPLE_RATE = 16000
/** 一階高通截止頻率（Hz）：保留人聲基頻（男聲最低 ~85Hz），濾掉低頻震動與直流偏移 */
const HIGHPASS_HZ = 80
/** 說話機率門檻、至少連續幾格才算開口、前後緩衝：數值照 Handy（cjpais/Handy）的離線設定 */
const SPEECH_PROB = 0.3
const ONSET_FRAMES = 2
const PAD_FRAMES = 15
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
 * 說話的區段（樣本位置），已含前後緩衝、重疊的併成一段。
 * @param {ArrayLike<number>} probs 每格的說話機率
 * @param {number} total 樣本總數
 * @returns {Array<[number, number]>}
 */
function speechRanges(probs, total) {
  /** @type {Array<[number, number]>} */
  const ranges = []
  let run = 0
  for (let f = 0; f <= probs.length; f++) {
    if (f < probs.length && probs[f] > SPEECH_PROB) {
      run++
      continue
    }
    if (run >= ONSET_FRAMES) {
      const from = Math.max(0, f - run - PAD_FRAMES) * vad.FRAME
      const to = Math.min(total, (f + PAD_FRAMES) * vad.FRAME)
      const last = ranges[ranges.length - 1]
      if (last && from <= last[1]) last[1] = to
      else ranges.push([from, to])
    }
    run = 0
  }
  return ranges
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
 * 完整前處理。VAD 本身出錯時整段照送：寧可多送一段雜音，也不能把使用者講的話吃掉。
 * @param {Float32Array} rawSamples 16 kHz 單聲道
 * @returns {Promise<{ hasSpeech: boolean, samples: Float32Array }>}
 */
async function prepareSpeechAudio(rawSamples) {
  const empty = { hasSpeech: false, samples: new Float32Array(0) }
  if (!rawSamples || !rawSamples.length) return empty
  /** @type {Array<[number, number]>} */
  let ranges = [[0, rawSamples.length]]
  try {
    ranges = speechRanges(await vad.speechProbabilities(rawSamples), rawSamples.length)
  } catch (err) {
    console.error('[dictation] 說話偵測失敗，整段照送:', err?.message || err)
  }
  if (!ranges.length) return empty
  const filtered = highPassFilter(rawSamples, DEFAULT_SAMPLE_RATE)
  const out = new Float32Array(ranges.reduce((sum, [from, to]) => sum + to - from, 0))
  let at = 0
  for (const [from, to] of ranges) {
    out.set(filtered.subarray(from, to), at)
    at += to - from
  }
  return { hasSpeech: true, samples: normalizeSpeechLevel(out) }
}

module.exports = { prepareSpeechAudio }
