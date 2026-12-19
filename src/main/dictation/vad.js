'use strict'

/**
 * AxonDeck - 有沒有人在說話（Silero VAD v6，16 kHz），純 JS 推論，不需要 onnxruntime。
 *
 * 音量門檻分不出說話和呼吸、打字聲；Whisper 收到沒有人聲的音訊一定會編出字來。
 * 權重與 MIT 授權在 `silero-vad/`（snakers4/silero-vad@446da2a），結構照官方 tinygrad_model.py：
 * STFT → 4 層 conv → LSTM → 1 個機率。每 512 個樣本（32 ms）一格。
 */

const fs = require('fs')
const path = require('path')

const FRAME = 512
const CONTEXT = 64
const PAD = 64
const FFT = 256
const HOP = 128
const BINS = 129
const HIDDEN = 128

/** @type {Record<string, { shape: number[], data: Float32Array }> | null} */
let weights = null

/** safetensors：8 bytes 表頭長度＋JSON 表頭＋原始資料（這份全部是 F32） */
function loadWeights() {
  if (weights) return weights
  const buf = fs.readFileSync(path.join(__dirname, 'silero-vad', 'silero_vad_16k.safetensors'))
  const headerLen = Number(buf.readBigUInt64LE(0))
  const header = JSON.parse(buf.toString('utf8', 8, 8 + headerLen))
  const out = {}
  for (const [name, meta] of Object.entries(header)) {
    if (name === '__metadata__') continue
    if (meta.dtype !== 'F32') throw new Error(`VAD 權重格式不符：${name}`)
    const [from, to] = meta.data_offsets.map((n) => n + 8 + headerLen)
    // 複製一份：Float32Array 要 4 bytes 對齊，原本的位移不一定對得上
    out[name] = { shape: meta.shape, data: new Float32Array(Uint8Array.from(buf.subarray(from, to)).buffer) }
  }
  for (const name of ['conv1', 'conv2', 'conv3', 'conv4']) out[`${name}.weight`] = packConv(out[`${name}.weight`])
  weights = out
  return out
}

/** 內積，四個一組展開（V8 不會自動向量化，這樣約快一倍） */
function dot(a, aFrom, b, bFrom, n) {
  let s0 = 0
  let s1 = 0
  let s2 = 0
  let s3 = 0
  let i = 0
  for (; i + 3 < n; i += 4) {
    s0 += a[aFrom + i] * b[bFrom + i]
    s1 += a[aFrom + i + 1] * b[bFrom + i + 1]
    s2 += a[aFrom + i + 2] * b[bFrom + i + 2]
    s3 += a[aFrom + i + 3] * b[bFrom + i + 3]
  }
  for (; i < n; i++) s0 += a[aFrom + i] * b[bFrom + i]
  return s0 + s1 + s2 + s3
}

/** 把 conv 權重 [out][in][k] 轉成 [out][k][in]，推論時才能連續讀 */
function packConv(weight) {
  const [outCh, inCh, kernel] = weight.shape
  const data = new Float32Array(weight.data.length)
  for (let o = 0; o < outCh; o++) {
    for (let i = 0; i < inCh; i++) {
      for (let k = 0; k < kernel; k++) data[(o * kernel + k) * inCh + i] = weight.data[(o * inCh + i) * kernel + k]
    }
  }
  return { shape: weight.shape, data }
}

/** kernel 3、左右各補 1 格的 conv1d＋ReLU；資料排成 [time][channel] 攤平 */
function convRelu(x, name, stride) {
  const w = weights[`${name}.weight`]
  const bias = weights[`${name}.bias`].data
  const [outCh, inCh] = w.shape
  const len = x.length / inCh
  const outLen = Math.floor((len - 1) / stride) + 1
  const out = new Float32Array(outCh * outLen)
  for (let t = 0; t < outLen; t++) {
    for (let o = 0; o < outCh; o++) {
      let sum = bias[o]
      for (let k = 0; k < 3; k++) {
        const at = t * stride + k - 1
        if (at >= 0 && at < len) sum += dot(w.data, (o * 3 + k) * inCh, x, at * inCh, inCh)
      }
      out[t * outCh + o] = sum > 0 ? sum : 0
    }
  }
  return out
}

const sigmoid = (v) => 1 / (1 + Math.exp(-v))

/** 一格 LSTM（閘門順序跟 PyTorch 一樣：input、forget、cell、output） */
function lstmStep(x, state) {
  const wi = weights['lstm_cell.weight_ih'].data
  const wh = weights['lstm_cell.weight_hh'].data
  const bi = weights['lstm_cell.bias_ih'].data
  const bh = weights['lstm_cell.bias_hh'].data
  const gates = new Float32Array(HIDDEN * 4)
  for (let g = 0; g < gates.length; g++) {
    gates[g] = bi[g] + bh[g] + dot(wi, g * HIDDEN, x, 0, HIDDEN) + dot(wh, g * HIDDEN, state.h, 0, HIDDEN)
  }
  const h = new Float32Array(HIDDEN)
  const c = new Float32Array(HIDDEN)
  for (let i = 0; i < HIDDEN; i++) {
    c[i] = sigmoid(gates[HIDDEN + i]) * state.c[i] + sigmoid(gates[i]) * Math.tanh(gates[HIDDEN * 2 + i])
    h[i] = sigmoid(gates[HIDDEN * 3 + i]) * Math.tanh(c[i])
  }
  return { h, c }
}

/** STFT 的振幅：補在尾巴的是鏡射 */
function magnitudes(frame) {
  const total = CONTEXT + FRAME
  const x = new Float32Array(total + PAD)
  x.set(frame)
  for (let i = 0; i < PAD; i++) x[total + i] = frame[total - 2 - i]
  const basis = weights['stft_conv.weight'].data
  const steps = Math.floor((x.length - FFT) / HOP) + 1
  const out = new Float32Array(BINS * steps)
  for (let t = 0; t < steps; t++) {
    for (let b = 0; b < BINS; b++) {
      const re = dot(basis, b * FFT, x, t * HOP, FFT)
      const im = dot(basis, (b + BINS) * FFT, x, t * HOP, FFT)
      out[t * BINS + b] = Math.sqrt(re * re + im * im)
    }
  }
  return out
}

/**
 * 每 32 ms 一個「有人在說話」的機率（0～1）。尾巴不足一格的補零。
 * 一秒音訊約算 20～30ms，每 16 格讓出一次主程序。
 * @param {Float32Array} samples 16 kHz 單聲道
 * @returns {Promise<Float32Array>}
 */
async function speechProbabilities(samples) {
  loadWeights()
  const probs = new Float32Array(Math.ceil(samples.length / FRAME))
  const last = weights['final_conv.weight'].data
  const lastBias = weights['final_conv.bias'].data[0]
  const frame = new Float32Array(CONTEXT + FRAME)
  let state = { h: new Float32Array(HIDDEN), c: new Float32Array(HIDDEN) }
  for (let n = 0; n < probs.length; n++) {
    frame.copyWithin(0, FRAME)
    frame.fill(0, CONTEXT)
    frame.set(samples.subarray(n * FRAME, (n + 1) * FRAME), CONTEXT)
    const a = convRelu(magnitudes(frame), 'conv1', 1)
    const b = convRelu(a, 'conv2', 2)
    const c = convRelu(b, 'conv3', 2)
    state = lstmStep(convRelu(c, 'conv4', 1), state)
    let sum = lastBias
    for (let i = 0; i < HIDDEN; i++) if (state.h[i] > 0) sum += last[i] * state.h[i]
    probs[n] = sigmoid(sum)
    if (n % 16 === 15) await new Promise((resolve) => setImmediate(resolve))
  }
  return probs
}

module.exports = { speechProbabilities, FRAME }
