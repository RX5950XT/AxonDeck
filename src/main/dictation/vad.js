'use strict'

/**
 * AxonDeck - 有沒有人在說話（Silero VAD v6，16 kHz）。
 *
 * 音量門檻分不出說話和呼吸、打字聲；Whisper 收到沒有人聲的音訊一定會編出字來。
 * 推論在 Rust `axondeck-probe vad`（native/axondeck-probe/src/vad.rs）：STFT → 4 層 conv → LSTM → 1 個機率，
 * 每 512 個樣本（32 ms）一格。權重與 MIT 授權在 `silero-vad/`（snakers4/silero-vad@446da2a）；
 * 打包後在 asar 裡，原生程式讀不到路徑，所以由這裡讀出來跟樣本一起送過去。
 */

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { resolveProbeExe } = require('../native-probe')

const FRAME = 512
const SAMPLE_RATE = 16000

/** @type {Buffer | null} */
let weightsFile = null

function readWeightsFile() {
  weightsFile ??= fs.readFileSync(path.join(__dirname, 'silero-vad', 'silero_vad_16k.safetensors'))
  return weightsFile
}

/**
 * 每 32 ms 一個「有人在說話」的機率（0～1）。尾巴不足一格的補零。
 * stdin：u32 LE 權重長度＋權重＋f32 LE 樣本；stdout：每格一個 f32 LE 機率（一秒音訊約 5 ms）。
 * 找不到執行檔、逾時或輸出不對都丟錯，由呼叫端決定怎麼退（語音輸入是整段照送）。
 * @param {Float32Array} samples 16 kHz 單聲道
 * @returns {Promise<Float32Array>}
 */
function speechProbabilities(samples) {
  const exe = resolveProbeExe()
  if (!exe) return Promise.reject(new Error('找不到 axondeck-probe（沒跑 npm run build:probe）'))
  const weights = readWeightsFile()
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['vad'], { windowsHide: true })
    // 正常一秒音訊約 5 ms；給到 25 ms 再加 5 秒還沒完就砍掉，語音輸入不能卡住
    const timer = setTimeout(() => child.kill(), 5000 + (samples.length / SAMPLE_RATE) * 25)
    const chunks = []
    const errors = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => errors.push(chunk))
    child.stdin.on('error', () => {})
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const out = Buffer.concat(chunks)
      if (code !== 0 || out.length !== Math.ceil(samples.length / FRAME) * 4) {
        const why = Buffer.concat(errors).toString('utf8').trim()
        reject(new Error(`axondeck-probe vad 失敗（exit ${code}，輸出 ${out.length} bytes）${why ? `：${why}` : ''}`))
        return
      }
      // 複製一份：Float32Array 要 4 bytes 對齊
      resolve(new Float32Array(Uint8Array.from(out).buffer))
    })
    const head = Buffer.alloc(4)
    head.writeUInt32LE(weights.length)
    child.stdin.end(Buffer.concat([head, weights, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]))
  })
}

module.exports = { speechProbabilities, FRAME }
