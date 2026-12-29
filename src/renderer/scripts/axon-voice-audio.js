/**
 * Axon 主視窗端到端語音控制器：
 * - `#axonVoiceBar`／`#axonVoiceBtn` UI；收音與播放在 `voice-io.js`
 * - 只有本頁發起通話（owner === 'main'）時才錄音與播音；若由懸浮視窗發起，這裡同步顯示狀態且可一鍵結束
 */

import { createVoiceIo } from './voice-io.js'

const TOOL_LABELS = { ask_agent: '把話傳給背景助手', watch_screen: '看畫面', end_voice: '結束語音' }
const MIC_DENIED = {
  win32: '沒有麥克風權限，請到 Windows 設定的「隱私權與安全性 › 麥克風」打開，再試一次。',
  darwin: '沒有麥克風權限，請到「系統設定 › 隱私權與安全性 › 麥克風」打開 AxonDeck，再試一次。',
  linux: '系統不讓 AxonDeck 用麥克風，請到系統設定的隱私權或音效檢查，再試一次。'
}[window.electronAPI.platform]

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
  /** 背景助手正在做交辦的事 */
  let helping = false
  let starting = false
  let userStopped = false

  const costText = () => (costDollars > 0 ? ` · 本次約 $${costDollars < 0.01 ? costDollars.toFixed(4) : costDollars.toFixed(3)}` : '')

  function setWaves(level) {
    const c = Math.max(0, Math.min(1, level))
    const w = [0.65, 1, 0.85, 0.55]
    waveBars.forEach((bar, i) => { bar.style.transform = `scaleY(${Math.max(0.22, Math.min(1, 0.22 + c * w[i])).toFixed(3)})` })
  }

  const io = createVoiceIo({
    // 還沒接通也照送：主程序會先留著，接通就補上，所以按下去就能開口
    onChunk: (b64) => { if (owner === 'main' && status !== 'idle') deps.api.voiceAudio(b64) },
    onMicLevel: (rms) => { if (status !== 'speaking') setWaves(Math.min(1, rms * 6.5)) },
    onPlayLevel: (rms) => setWaves(Math.min(1, rms * 5.2)),
    onQuiet: () => { if (status === 'listening') setWaves(0) }
  })
  const stopMic = () => { io.stopMic(); setWaves(0) }

  function render() {
    const active = status !== 'idle'
    deps.barEl.hidden = !active
    deps.barEl.classList.toggle('is-speaking', status === 'speaking')
    deps.barEl.classList.toggle('is-working', status === 'working' || status === 'reconnecting' || (status === 'listening' && helping))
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
      deps.statusEl.textContent = `${where}請說，正在接通…`
      deps.hintEl.textContent = '現在講的會留著，接通就送出'
    } else if (status === 'reconnecting') {
      deps.statusEl.textContent = isRotation ? `${where}整理對話記憶，無縫接續中…` : `${where}連線抖動，正在自動重新連線…`
      deps.hintEl.textContent = isRotation ? `幫你省流量，馬上接回${cost}` : `不用重按，稍等一下就好${cost}`
    } else if (status === 'speaking') {
      deps.statusEl.textContent = `${where}Axon 正在說話…`
      deps.hintEl.textContent = `${watching ? '持續看畫面中 · 隨時開口即可插話打斷' : '逐字稿即時更新中，隨時開口即可插話打斷'}${cost}`
    } else if (status === 'working') {
      deps.statusEl.textContent = `${where}正在${TOOL_LABELS[tool] || tool || '處理中'}…`
      deps.hintEl.textContent = `完成後會直接用語音回報${cost}`
    } else if (status === 'listening' && helping) {
      deps.statusEl.textContent = `${where}背景助手正在處理…`
      deps.hintEl.textContent = `做完馬上唸給你聽，可以繼續講${cost}`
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
      // 開麥克風跟撥號一起跑，不用一個等一個；麥克風開不起來就把電話掛掉
      const calling = deps.call(deps.api.voiceStart(threadId))
      calling.catch(() => {})
      await io.startMic().catch(async (error) => { await deps.api.voiceStop().catch(() => {}); throw error })
      if (userStopped) stopMic()
      const res = await calling
      if (userStopped || res?.cancelled) {
        // 取消時主程序可能還沒開始連，接著才連上：那條線要再關一次，不然會一直開著計費
        if (!res?.cancelled) await deps.api.voiceStop().catch(() => {})
        stopMic()
        io.stopPlayback()
        owner = ''
        status = 'idle'
      }
    } catch (error) {
      stopMic()
      io.stopPlayback()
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
    io.stopPlayback()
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
    if (ev.type === 'audio') { io.play(ev.data); return }
    if (ev.type === 'interrupt') { io.stopPlayback(); return }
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
      helping = Boolean(ev.helping)
      if (status === 'idle' || owner !== 'main') { stopMic(); io.stopPlayback() }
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
        helping = Boolean(state.voice.helping)
        watchMode = state.voice.watchMode || 'none'
        costDollars = Number(state.voice.costDollars) || 0
      }
      render()
    },
    isActive: () => status !== 'idle'
  }
}
