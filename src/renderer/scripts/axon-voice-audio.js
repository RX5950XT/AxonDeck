/**
 * Axon 主視窗端到端語音控制器：
 * - 負責 24kHz PCM16 雙向收送（回音消除＋零縫隙播放＋插話打斷）與 `#axonVoiceBar`／`#axonVoiceBtn` UI
 * - 只有本頁發起通話（owner === 'main'）時才錄音與播音；若由懸浮視窗發起，這裡同步顯示狀態且可一鍵結束
 */

const TARGET_RATE = 24000
const CHUNK_SAMPLES = 2400
const TOOL_LABELS = {
  web_search: '搜尋網路', look_at_screen: '看畫面', stop_watching_screen: '停止看畫面', ask_agent: '交給主對話處理',
  agent_status: '查看背景進度', steer_agent: '補充指示', answer_agent: '轉達回覆', stop_agent: '停止背景工作', end_voice: '結束語音'
}
const MIC_DENIED = {
  win32: '沒有麥克風權限，請到 Windows 設定的「隱私權與安全性 › 麥克風」打開，再試一次。',
  darwin: '沒有麥克風權限，請到「系統設定 › 隱私權與安全性 › 麥克風」打開 AxonDeck，再試一次。',
  linux: '系統不讓 AxonDeck 用麥克風，請到系統設定的隱私權或音效檢查，再試一次。'
}[window.electronAPI.platform]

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

/**
 * @param {{
 *   api: any, call: (p: Promise<any>) => Promise<any>,
 *   barEl: HTMLElement, statusEl: HTMLElement, hintEl: HTMLElement,
 *   btnEl: HTMLButtonElement, watchTagEl: HTMLElement,
 *   getThreadId: () => string, getThreadLabel: (id: string) => string,
 *   onBeforeStart: () => Promise<void>, onNeedModel: () => void, onError: (msg: string) => void
 * }} deps
 */
export function initAxonVoice(deps) {
  const waveBars = [...deps.barEl.querySelectorAll('.axon-voice-wave')]
  let hasVoiceModel = false
  let status = 'idle'
  let owner = ''
  let threadId = 'daily'
  let watching = false
  let watchMode = 'none'
  let costDollars = 0
  let isRotation = false
  let tool = ''
  let starting = false
  let userStopped = false

  const costText = () => (costDollars > 0 ? ` · 本次約 $${costDollars < 0.01 ? costDollars.toFixed(4) : costDollars.toFixed(3)}` : '')

  let micStream = null
  let recCtx = null
  let recSource = null
  let recNode = null
  let recBlobUrl = ''
  let playCtx = null
  let nextPlayTime = 0
  let pcmCarry = new Int16Array(0)
  const playingSources = new Set()

  function setWaves(level) {
    const c = Math.max(0, Math.min(1, level))
    const w = [0.65, 1, 0.85, 0.55]
    waveBars.forEach((bar, i) => { bar.style.transform = `scaleY(${Math.max(0.22, Math.min(1, 0.22 + c * w[i])).toFixed(3)})` })
  }

  function pushSamples(floats, sampleRate) {
    if (owner !== 'main' || status === 'idle' || status === 'connecting' || status === 'reconnecting') return
    let sumSq = 0
    for (let i = 0; i < floats.length; i += 1) sumSq += floats[i] * floats[i]
    if (status === 'listening') setWaves(Math.min(1, Math.sqrt(sumSq / Math.max(1, floats.length)) * 6.5))
    const pcm = floatToInt16(resampleTo24k(floats, sampleRate))
    const merged = new Int16Array(pcmCarry.length + pcm.length)
    merged.set(pcmCarry, 0)
    merged.set(pcm, pcmCarry.length)
    let off = 0
    while (merged.length - off >= CHUNK_SAMPLES) {
      const slice = merged.subarray(off, off + CHUNK_SAMPLES)
      deps.api.voiceAudio(bytesToBase64(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)))
      off += CHUNK_SAMPLES
    }
    pcmCarry = merged.slice(off)
  }

  async function startMic() {
    if (micStream) return
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
    recCtx = new AudioContext({ sampleRate: TARGET_RATE })
    if (recCtx.state === 'suspended') await recCtx.resume()
    recSource = recCtx.createMediaStreamSource(micStream)
    pcmCarry = new Int16Array(0)
    const rate = recCtx.sampleRate
    if (recCtx.audioWorklet) {
      try {
        const code = `class AxonMainPcm extends AudioWorkletProcessor { process(i) { const c = i[0]?.[0]; if (c?.length) this.port.postMessage(c.slice()); return true } } registerProcessor('axon-main-pcm', AxonMainPcm)`
        recBlobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }))
        await recCtx.audioWorklet.addModule(recBlobUrl)
        const node = new AudioWorkletNode(recCtx, 'axon-main-pcm')
        node.port.onmessage = (ev) => pushSamples(ev.data, rate)
        recSource.connect(node)
        recNode = node
        return
      } catch { /* 退回 ScriptProcessorNode */ }
    }
    const sp = recCtx.createScriptProcessor(2048, 1, 1)
    sp.onaudioprocess = (ev) => pushSamples(ev.inputBuffer.getChannelData(0), rate)
    recSource.connect(sp)
    sp.connect(recCtx.destination)
    recNode = sp
  }

  function stopMic() {
    pcmCarry = new Int16Array(0)
    try { recNode?.disconnect() } catch { /* ignore */ }
    try { recSource?.disconnect() } catch { /* ignore */ }
    if (recBlobUrl) { URL.revokeObjectURL(recBlobUrl); recBlobUrl = '' }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null }
    if (recCtx) { void recCtx.close().catch(() => {}); recCtx = null }
    recSource = null
    recNode = null
    setWaves(0)
  }

  function stopPlayback() {
    for (const src of playingSources) { try { src.stop() } catch { /* ignore */ } }
    playingSources.clear()
    nextPlayTime = 0
  }

  function playPcm(b64) {
    if (!b64) return
    if (!playCtx) playCtx = new AudioContext({ sampleRate: TARGET_RATE })
    if (playCtx.state === 'suspended') void playCtx.resume()
    const raw = atob(b64)
    const len = Math.floor(raw.length / 2)
    if (!len) return
    const bytes = new Uint8Array(len * 2)
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = raw.charCodeAt(i)
    const int16 = new Int16Array(bytes.buffer)
    const floats = new Float32Array(len)
    let sumSq = 0
    for (let i = 0; i < len; i += 1) { const v = int16[i] / 0x8000; floats[i] = v; sumSq += v * v }
    setWaves(Math.min(1, Math.sqrt(sumSq / len) * 5.2))
    const buf = playCtx.createBuffer(1, len, TARGET_RATE)
    buf.copyToChannel(floats, 0)
    const src = playCtx.createBufferSource()
    src.buffer = buf
    src.connect(playCtx.destination)
    const now = playCtx.currentTime
    if (nextPlayTime < now + 0.015) nextPlayTime = now + 0.025
    src.start(nextPlayTime)
    nextPlayTime += buf.duration
    playingSources.add(src)
    src.onended = () => { playingSources.delete(src); if (!playingSources.size && status === 'listening') setWaves(0) }
  }

  function render() {
    const active = status !== 'idle'
    deps.barEl.hidden = !active
    deps.barEl.classList.toggle('is-speaking', status === 'speaking')
    deps.barEl.classList.toggle('is-working', status === 'working' || status === 'reconnecting')
    deps.btnEl.classList.toggle('is-live', active)
    deps.btnEl.title = active ? '結束端到端語音對話' : hasVoiceModel ? '在目前對話開啟端到端語音' : '尚未設定即時語音模型（點此前往模型設定）'
    deps.watchTagEl.hidden = !active || !watching
    deps.watchTagEl.title = watchMode === 'continuous'
      ? '持續看畫面中（畫面有變動才更新；完全沒對話且畫面靜止 5 分鐘自動關閉）'
      : '持續看畫面中（畫面有變動才更新；到時間自動關閉）'
    const label = deps.getThreadLabel(threadId)
    const where = threadId && threadId !== 'daily' ? `${label} · ` : ''
    const cost = costText()
    if (status === 'connecting') {
      deps.statusEl.textContent = `${where}正在連線端到端語音…`
      deps.hintEl.textContent = '連上後就能直接開口說話 · 再按一次麥克風可以取消'
    } else if (status === 'reconnecting') {
      deps.statusEl.textContent = isRotation ? `${where}整理對話記憶，無縫接續中…` : `${where}連線抖動，正在自動重新連線…`
      deps.hintEl.textContent = isRotation ? `幫你省流量，馬上接回${cost}` : `不用重按，稍等一下就好${cost}`
    } else if (status === 'speaking') {
      deps.statusEl.textContent = `${where}Axon 正在說話…`
      deps.hintEl.textContent = `${watching ? '持續看畫面中 · 隨時開口即可插話打斷' : '逐字稿即時更新中，隨時開口即可插話打斷'}${cost}`
    } else if (status === 'working') {
      deps.statusEl.textContent = `${where}正在${TOOL_LABELS[tool] || tool || '處理中'}…`
      deps.hintEl.textContent = `完成後會直接用語音回報${cost}`
    } else if (status === 'listening') {
      deps.statusEl.textContent = owner === 'overlay' ? '懸浮視窗語音通話中…' : `${where}聆聽中，請說…`
      deps.hintEl.textContent = `${watching ? '持續看畫面中（變動才更新）· 靜音不傳音訊' : '靜音自動省流量，可以慢慢想 · 再按麥克風或說結束即關閉'}${cost}`
    }
  }

  async function start() {
    if (starting || status !== 'idle') return
    if (!hasVoiceModel) { deps.onNeedModel(); return }
    starting = true
    userStopped = false
    owner = 'main'
    threadId = deps.getThreadId() || 'daily'
    watching = false
    watchMode = 'none'
    costDollars = 0
    isRotation = false
    status = 'connecting'
    tool = ''
    render()
    try {
      await deps.onBeforeStart()
      await startMic()
      if (userStopped) { stopMic(); return }
      const res = await deps.call(deps.api.voiceStart(threadId))
      if (userStopped || res?.cancelled) {
        // 取消時主程序可能還沒開始連，接著才連上：那條線要再關一次，不然會一直開著計費
        if (!res?.cancelled) await deps.api.voiceStop().catch(() => {})
        stopMic()
        stopPlayback()
        owner = ''
        status = 'idle'
      }
    } catch (error) {
      stopMic()
      stopPlayback()
      owner = ''
      watching = false
      status = 'idle'
      if (!userStopped) {
        const msg = error?.name === 'NotAllowedError'
          ? MIC_DENIED
          : error?.name === 'NotFoundError'
            ? '找不到可用的麥克風裝置'
            : (error?.message || '無法啟動語音對話')
        deps.onError(msg)
      }
    } finally {
      starting = false
      render()
    }
  }

  async function stop() {
    userStopped = true
    stopMic()
    stopPlayback()
    owner = ''
    watching = false
    watchMode = 'none'
    costDollars = 0
    isRotation = false
    status = 'idle'
    tool = ''
    render()
    await deps.api.voiceStop().catch(() => {})
  }

  function onVoice(ev) {
    if (!ev) return
    if (ev.type === 'audio') { playPcm(ev.data); return }
    if (ev.type === 'interrupt') { stopPlayback(); return }
    if (ev.type === 'cost') {
      if (Number.isFinite(Number(ev.costDollars))) { costDollars = Number(ev.costDollars); render() }
      return
    }
    if (ev.type === 'watch') {
      watching = Boolean(ev.watching)
      watchMode = ev.mode || (watching ? 'timed' : 'none')
      render()
      return
    }
    if (ev.type === 'status') {
      status = ev.status || 'idle'
      owner = ev.owner || ''
      if (ev.threadId) threadId = ev.threadId
      if (typeof ev.watching === 'boolean') watching = ev.watching
      if (ev.watchMode) watchMode = ev.watchMode
      if (Number.isFinite(Number(ev.costDollars))) costDollars = Number(ev.costDollars)
      isRotation = status === 'reconnecting' && Boolean(ev.rotation)
      tool = ev.tool || ''
      if (status === 'idle' || owner !== 'main') { stopMic(); stopPlayback() }
      if (status === 'idle') { watching = false; watchMode = 'none'; costDollars = 0; isRotation = false }
      render()
      return
    }
    if (ev.type === 'error' && ev.message && !userStopped) deps.onError(ev.message)
  }

  deps.btnEl.addEventListener('click', () => { if (status !== 'idle') void stop(); else void start() })
  deps.api.onVoice(onVoice)

  return {
    syncState: (state) => {
      hasVoiceModel = Boolean(state?.voiceModels?.length)
      if (state?.voice) {
        status = state.voice.active ? (state.voice.status || 'listening') : 'idle'
        owner = state.voice.owner || ''
        if (state.voice.threadId) threadId = state.voice.threadId
        watching = Boolean(state.voice.watching)
        watchMode = state.voice.watchMode || 'none'
        costDollars = Number(state.voice.costDollars) || 0
      }
      render()
    },
    isActive: () => status !== 'idle'
  }
}
