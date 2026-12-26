/**
 * AxonDeck - 語音輸入的錄音端（Renderer）
 *
 * main 那邊管熱鍵（右 Alt）、ASR、整理與貼上；這裡只負責一件事：把麥克風的
 * 16kHz mono PCM 錄下來，收到 stop 就整段送回 main。
 *
 * 為什麼錄音在 renderer：麥克風在 Chromium 這一側，既有的即時字幕也是走同一條
 * `AudioContext(16000)` + `ScriptProcessorNode`。視窗縮到系統匣（`document.hidden`）
 * 時 ScriptProcessor 照常觸發——它不是 rAF，不受可見度影響。
 *
 * 麥克風在「啟用語音輸入」時就一直開著：每次按鍵才 `getUserMedia` 要等 200～500ms，
 * 那段等待正好吃掉開頭第一個字。代價是麥克風指示燈會亮著，所以這是使用者自己按的開關。
 * 沒啟用時只有打電話手勢會叫到這裡：錄的時候才開麥克風，錄完就關。
 */

import { electronAPI, showToast } from './app.js'
import { pageOwner, isPageHost } from './page-windows.js'

const dictationChannel = new BroadcastChannel('axondeck-dictation')
dictationChannel.onmessage = ({ data }) => {
  if (data?.type === 'refresh' && isPageHost) void refreshDictationRuntime()
  if (data?.type === 'state' && !isPageHost) document.dispatchEvent(new CustomEvent('dictation-state', { detail: data.detail }))
}

/** ASR 要 16kHz mono */
const SAMPLE_RATE = 16000
/** ScriptProcessor 緩衝（2 的冪）：2048 @16kHz = 128ms */
const FRAME_SIZE = 2048
/** 滾動預錄幀數：2 × 128ms = 256ms，按下熱鍵時接在開頭避免吃掉第一個字／英文氣音 */
const PRE_ROLL_FRAMES = 2
/** 放開熱鍵後多收幾毫秒尾音，避免最後一個字截斷 */
const TAIL_PAD_MS = 180
/** 太短的當誤觸（放開太快） */
const MIN_MS = 300
/**
 * 單次上限：切換模式忘了關的話，不能讓它一直錄下去。
 * 20 分鐘 @16kHz float32 約 77MB，main 會先切成 45 秒一段再逐段送進 ASR。
 */
const MAX_MS = 20 * 60 * 1000

let enabled = false
let rawMic = false
let recording = false
let stopping = false
/** 每次開始／停止 +1：等麥克風期間已經放開熱鍵，那次開始就作廢 */
let startSeq = 0
let startedAt = 0
/** @type {MediaStream | null} */
let stream = null
/** @type {AudioContext | null} */
let audioCtx = null
/** @type {{ source: MediaStreamAudioSourceNode, processor: ScriptProcessorNode, mute: GainNode } | null} */
let graph = null
/** @type {Float32Array[]} 尚未開始錄音時的滾動預錄 */
let preRoll = []
/** @type {Float32Array[]} */
let chunks = []
let chunkSamples = 0
/** @type {number | null} */
let maxTimer = null
/** @type {number | null} */
let tailTimer = null
/** 提示音放完才關麥克風 */
const RELEASE_DELAY_MS = 200
let bound = false

/**
 * 桌面指示器要顯示什麼，直接由這裡的狀態決定——它是唯一知道「真的在錄了沒」的地方
 * （main 只送得出熱鍵動作，麥克風開不開得成要試過才知道）。
 * @type {Record<string, string>}
 */
const HUD_STATE = {
  recording: 'recording',
  level: 'recording',
  processing: 'processing',
  error: 'error'
}

/**
 * @param {string} state
 * @param {object} [detail]
 */
function emit(state, detail = {}) {
  document.dispatchEvent(new CustomEvent('dictation-state', { detail: { state, enabled, ...detail } }))
  dictationChannel.postMessage({ type: 'state', detail: { state, enabled, ...detail } })
  // 使用者按下右 Alt 的時候多半正在別的程式裡，看不到主視窗的 Toast；
  // 錯誤與降級提示要送到指示器上，否則等於什麼都沒說
  electronAPI.dictation?.hudState({
    state: HUD_STATE[state] || 'idle',
    level: Number(/** @type {{ level?: number }} */ (detail).level) || 0,
    message: /** @type {{ message?: string }} */ (detail).message || ''
  })
}

/**
 * 開始／結束的提示音。使用者多半正在別的程式裡打字，看不到 AxonDeck 的畫面，
 * 用聲音回饋比什麼都沒有好（音量很小，不會蓋掉自己的講話）。
 * @param {number} freq
 */
function beep(freq) {
  if (!audioCtx) return
  try {
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.frequency.value = freq
    gain.gain.value = 0.028
    osc.connect(gain)
    gain.connect(audioCtx.destination)
    osc.start()
    osc.stop(audioCtx.currentTime + 0.05)
  } catch { /* 提示音失敗不影響錄音 */ }
}

let micPromise = null

/**
 * 開麥克風（只在啟用時做一次）。同時呼叫的共用同一次：`getUserMedia` 還沒回來時
 * 兩邊都看到 graph 是空的，各開一條的話先開的那條永遠關不掉（麥克風指示燈一直亮）。
 * @returns {Promise<boolean>}
 */
function ensureMic() {
  micPromise ??= openMic().finally(() => { micPromise = null })
  return micPromise
}

/** @returns {Promise<boolean>} */
async function openMic() {
  // 麥克風是一直開著的，中途拔耳機／被別的程式搶走時 track 會變成 `ended`——
  // 這時 graph 還在，看起來一切正常，但錄下來是一整段靜音（按了沒反應的主因）。
  // 一併看 AudioContext 有沒有被系統中斷。
  if (graph && (
    !stream?.getAudioTracks().some((t) => t.readyState === 'live')
    || audioCtx?.state === 'closed'
  )) {
    await teardownMic()
  }
  if (graph) {
    // 系統休眠回來後 context 常停在 suspended，不 resume 就收不到任何 frame
    if (audioCtx?.state === 'suspended') await audioCtx.resume().catch(() => {})
    return true
  }
  try {
    // 原音收音（dictationRawMic=true）關掉瀏覽器 AEC/NS/AGC，保留英文高頻子音，改由後端高通濾波＋正規化處理
    const browserDsp = !rawMic
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: browserDsp,
        noiseSuppression: browserDsp,
        autoGainControl: browserDsp
      }
    })
  } catch (err) {
    console.error('[語音輸入] 取得麥克風失敗:', err)
    emit('error', { message: err?.name === 'NotAllowedError' ? '沒有麥克風權限' : '找不到可用的麥克風' })
    return false
  }

  audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE })
  if (audioCtx.sampleRate !== SAMPLE_RATE) {
    const actual = audioCtx.sampleRate
    await audioCtx.close().catch(() => {})
    audioCtx = null
    stream.getTracks().forEach((t) => t.stop())
    stream = null
    emit('error', { message: `音訊取樣率初始化失敗（需要 ${SAMPLE_RATE}Hz，實際 ${actual}Hz）` })
    return false
  }

  const source = audioCtx.createMediaStreamSource(stream)
  const processor = audioCtx.createScriptProcessor(FRAME_SIZE, 1, 1)
  // ScriptProcessor 要接到 destination 才會持續觸發；gain=0 避免自己的聲音被放出來
  const mute = audioCtx.createGain()
  mute.gain.value = 0
  source.connect(processor)
  processor.connect(mute)
  mute.connect(audioCtx.destination)

  processor.onaudioprocess = (event) => {
    // inputBuffer 由 Chromium 重用，必須複製
    const frame = new Float32Array(event.inputBuffer.getChannelData(0))
    if (!recording) {
      preRoll.push(frame)
      if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift()
      return
    }
    chunks.push(frame)
    chunkSamples += frame.length
    if (!stopping) {
      let peak = 0
      for (let i = 0; i < frame.length; i++) peak = Math.max(peak, Math.abs(frame[i]))
      emit('level', { level: peak, ms: Date.now() - startedAt })
    }
  }

  graph = { source, processor, mute }
  if (audioCtx.state === 'suspended') await audioCtx.resume()
  return true
}

async function teardownMic() {
  recording = false
  stopping = false
  clearTailTimer()
  preRoll = []
  chunks = []
  chunkSamples = 0
  if (graph) {
    graph.processor.onaudioprocess = null
    for (const node of [graph.source, graph.processor, graph.mute]) {
      try { node.disconnect() } catch { /* already disconnected */ }
    }
    graph = null
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop())
    stream = null
  }
  if (audioCtx) {
    const ctx = audioCtx
    audioCtx = null
    await ctx.close().catch(() => {})
  }
}

/** 沒啟用語音輸入（手勢臨時錄的）：錄完把麥克風關掉 */
function releaseMic() {
  if (enabled) return
  setTimeout(() => { if (!enabled && !recording) void teardownMic() }, RELEASE_DELAY_MS)
}

function clearMaxTimer() {
  if (maxTimer !== null) {
    clearTimeout(maxTimer)
    maxTimer = null
  }
}

function clearTailTimer() {
  if (tailTimer !== null) {
    clearTimeout(tailTimer)
    tailTimer = null
  }
}

async function startRecording() {
  if (recording) return
  const seq = ++startSeq
  if (!(await ensureMic())) return
  if (seq !== startSeq) return releaseMic()
  clearTailTimer()
  stopping = false
  // 把按下熱鍵前 ~256ms 的滾動預錄接在最前面，避免吃掉開頭字音
  chunks = preRoll.slice()
  chunkSamples = chunks.reduce((sum, f) => sum + f.length, 0)
  preRoll = []
  startedAt = Date.now()
  recording = true
  beep(880)
  emit('recording')
  clearMaxTimer()
  maxTimer = setTimeout(() => {
    if (recording) {
      showToast(`語音輸入已達 ${MAX_MS / 60000} 分鐘上限，自動送出`)
      stopRecording()
    }
  }, MAX_MS)
}

/**
 * 把收到的每一小段接成一整段
 * @returns {Float32Array}
 */
function mergeChunks() {
  const merged = new Float32Array(chunkSamples)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

async function finishStop(seq, durationMs) {
  if (seq !== startSeq || !recording) return
  recording = false
  stopping = false
  clearTailTimer()
  const samples = mergeChunks()
  chunks = []
  chunkSamples = 0
  beep(660)
  releaseMic()

  if (durationMs < MIN_MS || samples.length < SAMPLE_RATE / 4) {
    emit('idle', { reason: 'too-short' })
    return
  }

  emit('processing')
  try {
    const res = await electronAPI.dictation.submit({ samples, sampleRate: SAMPLE_RATE, durationMs })
    if (!res?.ok) {
      const message = res?.error?.message || '語音輸入失敗'
      emit('error', { message })
      showToast(message, 'error')
      return
    }
    const data = res.data || {}
    if (!data.ok) {
      // 沒說話／靜音被訊號層擋掉：安靜回到待命，不彈錯誤提示
      if (data.silent) {
        emit('idle', { reason: 'silent' })
        return
      }
      emit('error', { message: data.error || '語音輸入失敗' })
      showToast(data.error || '語音輸入失敗', 'error')
      return
    }
    emit('result', data)
    if (data.warning) {
      showToast(data.warning, 'error')
      // 文字有插入、只是降級了（例如整理模型連不上）。emit('result') 會把指示器收起來，
      // 所以降級提示要在它後面自己補一則，不然使用者永遠不知道整理沒跑
      electronAPI.dictation?.hudState({ state: 'error', message: data.warning })
    }
  } catch (err) {
    console.error('[語音輸入] 送出失敗:', err)
    emit('error', { message: '語音輸入失敗' })
  }
}

async function stopRecording() {
  // 正在等尾音時再收到一次停止：不能動 startSeq，否則那次收尾會被當成過期、整段錄音就丟了
  if (stopping) return
  const seq = ++startSeq
  if (!recording) return
  stopping = true
  clearMaxTimer()
  const durationMs = Date.now() - startedAt
  // 放開按鍵後多收一小段尾音（~180ms），避免最後一個字截斷
  clearTailTimer()
  tailTimer = setTimeout(() => {
    tailTimer = null
    void finishStop(seq, durationMs)
  }, TAIL_PAD_MS)
}

function cancelRecording() {
  // 還在等麥克風或等尾音時取消：作廢那次啟動／停止
  startSeq += 1
  clearTailTimer()
  if (!recording) {
    emit('idle')
    return
  }
  recording = false
  stopping = false
  clearMaxTimer()
  chunks = []
  chunkSamples = 0
  beep(440)
  releaseMic()
  emit('idle', { reason: 'cancelled' })
}

/**
 * 依 store 的 `dictationEnabled` 與 `dictationRawMic` 開／關或重設這一側的麥克風。
 * main 那邊的熱鍵由 `store:set` 直接觸發，不必在這裡管。
 */
export async function refreshDictationRuntime() {
  if (pageOwner && !isPageHost) { dictationChannel.postMessage({ type: 'refresh' }); return }
  const [wantVal, rawVal] = await Promise.all([
    electronAPI.store.get('dictationEnabled', false),
    electronAPI.store.get('dictationRawMic', false)
  ])
  const want = wantVal === true
  const wantRaw = rawVal === true
  const micChanged = wantRaw !== rawMic
  rawMic = wantRaw
  if (want === enabled) {
    if (want && micChanged && !recording) {
      await teardownMic()
      const ok = await ensureMic()
      emit(ok ? 'idle' : 'error')
    } else if (want && !graph) {
      await ensureMic()
    }
    return
  }
  enabled = want
  if (want) {
    const ok = await ensureMic()
    emit(ok ? 'idle' : 'error')
  } else {
    await teardownMic()
    emit('off')
  }
}

/** 可以直接插字的 `<input type="...">`。其餘（date、color、checkbox…）插進去只會被丟掉。 */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', 'password', 'number'])

/**
 * 把整理好的文字插進游標現在的位置。
 *
 * main 只有在「焦點就在 AxonDeck 自己的視窗」時才呼叫這支（`dictation/insert.js` 的
 * `insertIntoOwnWindow`），走這條路**一個位元組都不會寫進剪貼簿**——使用者原本複製的
 * 東西不會被擠到 Win+V 歷史後面去。這裡回 false（沒有焦點、焦點在不能打字的東西上）
 * main 就退回剪貼簿 ＋ 模擬 Ctrl+V。
 *
 * @param {string} text
 * @returns {Promise<boolean>}
 */
async function insertAtCaret(text) {
  const el = /** @type {HTMLElement & { value?: string, type?: string, readOnly?: boolean, disabled?: boolean }} */ (
    document.activeElement
  )
  if (!el || !text) return false
  // 終端機要先問：xterm 的隱形輸入框也是 `<textarea>`，直接塞值它不會送進 PTY
  if (typeof el.closest === 'function' && el.closest('.term-pane')) {
    const mod = await import('./terminal-page.js')
    return mod.pasteIntoFocusedTerminal(text)
  }
  const tag = el.tagName
  const editable = tag === 'TEXTAREA'
    || (tag === 'INPUT' && TEXT_INPUT_TYPES.has(String(el.type || 'text').toLowerCase()))
    || el.isContentEditable
  if (!editable || el.readOnly || el.disabled) return false
  // `execCommand` 是唯一能把這次插入記進 undo 堆疊的方法（使用者 Ctrl+Z 收得回去），
  // 而且會自己送出 input 事件——聊天輸入框的自動長高、送出鈕的啟用都等那個事件。
  try {
    if (document.execCommand('insertText', false, text)) return true
  } catch { /* 有些元素不吃，往下走手動那條 */ }
  if (typeof el.setRangeText !== 'function') return false
  // 型別轉換先存進變數：行首是 `(` 會跟上一行接成 `start(el)`（見 AGENTS.md）
  const field = /** @type {any} */ (el)
  const start = field.selectionStart ?? String(field.value || '').length
  const end = field.selectionEnd ?? start
  field.setRangeText(text, start, end, 'end')
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
}

/**
 * 啟動時掛一次：不論停在哪一頁都要能收熱鍵（使用者多半在別的程式裡按）
 */
export async function initDictation() {
  if (bound) return
  bound = true
  // main 用 `executeJavaScript` 叫這支（要拿回傳值，不是單向事件）
  window.__viInsertText = insertAtCaret
  if (pageOwner && !isPageHost) return
  electronAPI.dictation?.onEvent((payload) => {
    const type = payload?.type
    if (type === 'start') startRecording()
    else if (type === 'stop') stopRecording()
    else if (type === 'cancel') cancelRecording()
    else if (type === 'busy') showToast('上一段還在處理中', 'error')
    // 人在別的程式裡，提示要顯示在膠囊上才看得到
    else if (type === 'problem') void electronAPI.dictation.hudState({ state: 'error', message: payload.data?.message })
  })
  await refreshDictationRuntime()
}

