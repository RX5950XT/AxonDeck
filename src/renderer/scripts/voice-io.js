/**
 * 即時語音的收音與播放：24kHz PCM16 雙向（回音消除、零縫隙播放）。電腦的 Axon 頁與手機 App 共用。
 * 懸浮視窗（`axon-overlay.html`）是單檔頁面，自己有一份，改這裡要一起改。
 */

const TARGET_RATE = 24000
/** 每塊 100 毫秒 */
const CHUNK_SAMPLES = 2400
const WORKLET = `class AxonPcm extends AudioWorkletProcessor { process(i) { const c = i[0]?.[0]; if (c?.length) this.port.postMessage(c.slice()); return true } } registerProcessor('axon-pcm', AxonPcm)`

function resampleTo24k(input, fromRate) {
  if (fromRate === TARGET_RATE) return input
  const ratio = fromRate / TARGET_RATE
  const outLen = Math.max(1, Math.round(input.length / ratio))
  const out = new Float32Array(outLen)
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    out[i] = (input[idx] || 0) + ((input[Math.min(idx + 1, input.length - 1)] || 0) - (input[idx] || 0)) * frac
  }
  return out
}

function floatToInt16(floats) {
  const out = new Int16Array(floats.length)
  for (let i = 0; i < floats.length; i += 1) {
    const s = Math.max(-1, Math.min(1, floats[i]))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out
}

function bytesToBase64(bytes) {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

function rmsOf(floats) {
  let sum = 0
  for (let i = 0; i < floats.length; i += 1) sum += floats[i] * floats[i]
  return Math.sqrt(sum / Math.max(1, floats.length))
}

/**
 * @param {{ onChunk: (b64: string, rms: number) => void, onMicLevel: (rms: number) => void, onPlayLevel: (rms: number) => void, onQuiet: () => void }} on
 */
export function createVoiceIo({ onChunk, onMicLevel, onPlayLevel, onQuiet }) {
  let mic = null
  let playCtx = null
  let nextAt = 0
  let carry = new Int16Array(0)
  /** 按了開始又馬上停：麥克風晚到就直接放掉 */
  let turn = 0
  const playing = new Set()

  function take(floats, rate) {
    onMicLevel(rmsOf(floats))
    const pcm = floatToInt16(resampleTo24k(floats, rate))
    const all = new Int16Array(carry.length + pcm.length)
    all.set(carry, 0)
    all.set(pcm, carry.length)
    let at = 0
    for (; all.length - at >= CHUNK_SAMPLES; at += CHUNK_SAMPLES) {
      const part = all.subarray(at, at + CHUNK_SAMPLES)
      let sum = 0
      for (const value of part) sum += (value / 32768) ** 2
      onChunk(bytesToBase64(new Uint8Array(part.buffer, part.byteOffset, part.byteLength)), Math.sqrt(sum / CHUNK_SAMPLES))
    }
    carry = all.slice(at)
  }

  async function tap(ctx, source) {
    if (ctx.audioWorklet) {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
      try {
        await ctx.audioWorklet.addModule(url)
        const node = new AudioWorkletNode(ctx, 'axon-pcm')
        node.port.onmessage = (event) => { if (mic?.ctx === ctx) take(event.data, ctx.sampleRate) }
        source.connect(node)
        return node
      } catch { /* 用不了就走下面舊的那種 */ } finally { URL.revokeObjectURL(url) }
    }
    const node = ctx.createScriptProcessor(2048, 1, 1)
    node.onaudioprocess = (event) => { if (mic?.ctx === ctx) take(event.inputBuffer.getChannelData(0), ctx.sampleRate) }
    source.connect(node)
    node.connect(ctx.destination)
    return node
  }

  async function startMic() {
    if (mic) return
    const mine = (turn += 1)
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
    if (mine !== turn) { for (const track of stream.getTracks()) track.stop(); return }
    const ctx = new AudioContext({ sampleRate: TARGET_RATE })
    const source = ctx.createMediaStreamSource(stream)
    carry = new Int16Array(0)
    mic = { stream, ctx, source, node: null }
    if (ctx.state === 'suspended') await ctx.resume()
    const node = await tap(ctx, source)
    if (mic?.ctx === ctx) mic.node = node
    else node.disconnect()
  }

  function stopMic() {
    turn += 1
    const old = mic
    mic = null
    carry = new Int16Array(0)
    if (!old) return
    old.node?.disconnect()
    old.source.disconnect()
    for (const track of old.stream.getTracks()) track.stop()
    void old.ctx.close().catch(() => {})
  }

  function stopPlayback() {
    for (const source of playing) { try { source.stop() } catch { /* 已經播完了 */ } }
    playing.clear()
    nextAt = 0
  }

  function play(b64) {
    const raw = atob(b64 || '')
    const size = Math.floor(raw.length / 2)
    if (!size) return
    playCtx ||= new AudioContext({ sampleRate: TARGET_RATE })
    if (playCtx.state === 'suspended') void playCtx.resume()
    const bytes = new Uint8Array(size * 2)
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = raw.charCodeAt(i)
    const floats = Float32Array.from(new Int16Array(bytes.buffer), (value) => value / 0x8000)
    onPlayLevel(rmsOf(floats))
    const buffer = playCtx.createBuffer(1, size, TARGET_RATE)
    buffer.copyToChannel(floats, 0)
    const source = playCtx.createBufferSource()
    source.buffer = buffer
    source.connect(playCtx.destination)
    if (nextAt < playCtx.currentTime + 0.015) nextAt = playCtx.currentTime + 0.025
    source.start(nextAt)
    nextAt += buffer.duration
    playing.add(source)
    source.onended = () => { playing.delete(source); if (!playing.size) onQuiet() }
  }

  return { startMic, stopMic, play, stopPlayback }
}
