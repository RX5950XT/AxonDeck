/** 跟 Axon 用講的：手機收音與播放，聲音經加密連線交給電腦，連線、查資料、做事都在電腦上。 */
import { createVoiceIo } from '@desk/voice-io.js'
import { desk, link, native, on } from './bridge.js'
import { askConfirm, button, el, toast } from './ui.js'

/** 比這小聲就不送，省行動網路；真正判斷有沒有開口在電腦那邊（門檻比較高） */
const QUIET_RMS = 0.008
/** 開口前留 4 塊、說完再送 20 塊（每塊 100 毫秒）：第一個字才不會不見，它也才知道你說完了 */
const LEAD = 4
const TAIL = 20
const LOST_MS = 45 * 1000
const SILENCE = btoa('\0'.repeat(4800))
const WAVES = [0.6, 1, 0.8, 0.5]
const TOOLS = { ask_agent: '把話傳給背景助手', watch_screen: '看電腦畫面', end_voice: '準備掛斷' }
const TEXT = { connecting: '請說，正在接通', reconnecting: '重新接上', speaking: 'Axon 在說', listening: '在聽' }

/**
 * @param {{ threadId: () => string, nameOf: (id: string) => string, onActive: (active: boolean) => void, look?: boolean, onProblem?: (text: string) => void, onDenied?: () => void }} options
 *   `onDenied`＝沒有麥克風權限時改由那一頁處理；`look`＝從助理面板叫出來的：「這個」「畫面」指的是手機當下的畫面
 */
export function createVoice({ threadId, nameOf, onActive, look = false, onProblem = (text) => toast(text, true), onDenied }) {
  const node = el('div', 'voice-bar')
  const wave = el('span', 'voice-wave')
  const bars = WAVES.map(() => el('i'))
  const words = el('span', 'voice-words')
  const title = el('strong')
  const note = el('span')
  const muteButton = button({ icon: 'mic', title: '靜音', className: 'icon-btn voice-mute', run: () => { muted = !muted; if (muted) level(0); paint() } })
  const hang = button({ icon: 'close', title: '結束通話', className: 'voice-hang', run: () => void stop() })
  let status = 'idle'
  let tool = ''
  let helping = false
  let thread = ''
  let cost = 0
  let muted = false
  let early = []
  let tail = 0
  /** 每次開始、結束都加一：晚到的結果認不得自己這一通就不算 */
  let turn = 0
  let lostTimer = 0
  let lost = false
  /** 哪一通是斷線後重撥過的 */
  let redialed = 0

  wave.append(...bars)
  words.append(title, note)
  words.setAttribute('role', 'status')
  node.append(wave, words, muteButton, hang)
  node.hidden = true
  hang.dataset.haptic = 'confirm'

  const io = createVoiceIo({
    onChunk,
    onMicLevel: (rms) => { if (!muted && status !== 'speaking') level(rms * 7) },
    onPlayLevel: (rms) => level(rms * 5),
    onQuiet: () => level(0)
  })
  const level = (value) => bars.forEach((bar, index) => { bar.style.transform = `scaleY(${Math.min(1, 0.2 + Math.min(1, value) * WAVES[index]).toFixed(2)})` })

  function onChunk(data, rms) {
    if (status === 'idle' || lost) return
    const loud = !muted && rms >= QUIET_RMS
    if (loud) {
      for (const chunk of early.splice(0)) upload(chunk)
      tail = TAIL
      upload(data)
    } else if (tail > 0) {
      tail -= 1
      upload(muted ? SILENCE : data)
    } else if (!muted) early = [...early, data].slice(-LEAD)
  }
  const upload = (data) => { void desk('remote:voiceAudio', data).catch(() => {}) }

  function paint() {
    const active = status !== 'idle'
    if (node.hidden === active) { node.hidden = !active; onActive(active) }
    if (!active) return
    title.textContent = muted && status === 'listening' ? '靜音中' : status === 'working' ? TOOLS[tool] || '處理中' : status === 'listening' && helping ? '背景助手處理中' : TEXT[status] || ''
    note.textContent = [thread !== threadId() && `在「${nameOf(thread)}」`, cost > 0 && `約 $${cost.toFixed(cost < 0.01 ? 4 : 2)}`].filter(Boolean).join(' · ')
    node.dataset.status = status === 'listening' && helping ? 'working' : status
    muteButton.classList.toggle('is-on', muted)
    muteButton.setAttribute('aria-pressed', String(muted))
  }

  /** 通話真的沒了：電腦那邊已經收掉，或根本沒接上 */
  function ended() {
    turn += 1
    clearTimeout(lostTimer)
    lost = false
    io.stopMic()
    io.stopPlayback()
    level(0)
    early = []
    tail = 0
    status = 'idle'
    native('voice', false)
    paint()
  }

  async function dial() {
    const mine = turn
    const result = await desk('remote:voiceStart', thread, { look })
    if (mine === turn && result?.cancelled) ended()
  }

  async function start() {
    if (status !== 'idle') return
    const mine = (turn += 1)
    thread = threadId()
    cost = 0
    muted = false
    status = 'connecting'
    paint()
    // 開麥克風跟撥號一起跑，不用一個等一個
    const calling = dial()
    calling.catch(() => {})
    try {
      await io.startMic()
      // 切到別的 App 還要聽得到：等有了麥克風權限，前景服務才能掛上去
      if (mine === turn) native('voice', true)
      await calling
    } catch (error) {
      // 撥到一半斷線：接回來時下面會重撥，等太久也由那邊收
      if (mine !== turn || (error.code === 'OFFLINE' && (lost || redialed === mine))) return
      void desk('remote:voiceStop').catch(() => {})
      ended()
      if (error.name !== 'NotAllowedError') { onProblem(error.name === 'NotFoundError' ? '手機沒有可以用的麥克風。' : error.message); return }
      if (onDenied) { onDenied(); return }
      if (await askConfirm('要用麥克風才能講話', { desc: '在「權限」裡把麥克風打開，再回來按一次。', confirmText: '打開設定' })) native('permit', 'app')
    }
  }
  async function stop() {
    if (status === 'idle') return
    ended()
    await desk('remote:voiceStop').catch(() => {})
  }

  on('axon:voice', (event) => {
    if (status === 'idle') return
    if (event.type === 'audio') { io.play(event.data); return }
    if (event.type === 'interrupt') { io.stopPlayback(); return }
    if (event.type === 'error') { onProblem(event.message); return }
    if (Number(event.costDollars) > 0) cost = Number(event.costDollars)
    if (event.type === 'status') {
      if (event.status === 'idle') { ended(); return }
      status = event.status
      tool = event.tool || ''
      helping = Boolean(event.helping)
    }
    paint()
  })
  // 手機換網路時連線會斷一下：電腦那邊已經收掉了，接回來就重撥，不用使用者再按
  on('native:state', () => {
    if (status === 'idle') return
    if (link.state !== 'ready') {
      if (lost) return
      lost = true
      status = 'reconnecting'
      io.stopPlayback()
      lostTimer = window.setTimeout(() => { ended(); onProblem('跟電腦的連線斷了，通話結束。') }, LOST_MS)
      paint()
    } else if (lost) {
      lost = false
      clearTimeout(lostTimer)
      redialed = turn
      dial().catch((error) => { if (status !== 'idle') { ended(); onProblem(error.message) } })
    }
  })

  return { node, start, stop, paint, active: () => status !== 'idle', drop: ended }
}
