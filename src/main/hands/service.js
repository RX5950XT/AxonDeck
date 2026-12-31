'use strict'

/**
 * 手勢滑鼠：鏡頭與手的關節點（`axondeck-studio hands`，只在本機算）→ 手勢（`pose.js`、`gesture.js`）
 * → 滑鼠訊號（`axondeck-probe pointer`）。
 * 這裡管起停、設定、下載模型，以及三個安全規矩：碰到真滑鼠讓出、連按兩下 Esc 全停、任何一段掛掉就整個停。
 */

const path = require('path')
const { screen } = require('electron')
const { createSerialStore } = require('../serial-store')
const { resolveProbeExe } = require('../native-probe')
const { createAssets } = require('../studio/assets')
const { listCameras, studioExe } = require('../studio/camera')
const { createEngine } = require('../studio/engine')
const { fail } = require('../user-error')
const { isDarwin } = require('../platform')
const { startPointer } = require('./pointer')
const { openRingWindow } = require('./ring-window')
const { createGestures } = require('./gesture')
const { createPicker, readHand } = require('./pose')
const { checkAccess, openSettings, problemError, problemOf, unsupportedReason } = require('./support')

const DEFAULTS = { speed: 50, camera: '' }
const RULES = {
  speed: (v) => Number.isFinite(v) && v >= 0 && v <= 100,
  /** `axondeck-studio devices` 給的代號；舊設定存的是名稱，引擎兩種都認得 */
  camera: (v) => typeof v === 'string' && v.length <= 512
}
const ESC_TWICE_MS = 600
/** 跟 pointer.rs 的 YIELD 一致 */
const YIELD_MS = 2000
/** 圈要等退回的游標到位再擺 */
const PLACE_DELAY_MS = 20
const COAST_MS = 16
/** 每張算多久不一樣，游標固定晚這麼多張才走到，早到晚到就看不出來 */
const BUFFER_FRAMES = 1.4
/** 引擎啟動要載模型、第一張要等鏡頭醒來，都給寬一點 */
const READY_MS = 60_000
const FIRST_FRAME_MS = 20_000
/** 畫面停住這麼久先放開按著的鍵；再等不到就整個停 */
const STALL_MS = 800
const LOST_MS = 8000

const cleanPatch = (patch) => Object.fromEntries(Object.entries(patch || {})
  .filter(([key, value]) => Object.hasOwn(RULES, key) && RULES[key](value)))
const finite = (value) => (Number.isFinite(value) ? value : 0)
/** 螢幕不管怎麼排都加起來：拖東西跨過去要走這麼寬 */
const reachOfScreens = () => screen.getAllDisplays().reduce((sum, { size }) => sum + size.width, 0) / screen.getPrimaryDisplay().size.height
const gestureConfig = ({ speed }) => ({ speed: 2 ** ((speed - 50) / 50), reach: reachOfScreens() })
const isHand = (hand) => Array.isArray(hand) && hand.length === 63 && hand.every(Number.isFinite)

/** 手勢動作 → pointer.rs 的一行指令。height＝游標所在螢幕多高，這段位移花 spread 毫秒走完 */
function toLine(action, height, spread) {
  switch (action?.type) {
    case 'move': return `m ${(finite(action.dx) * height).toFixed(2)} ${(finite(action.dy) * height).toFixed(2)} ${action.now ? 0 : spread}`
    case 'click': return `c ${action.button === 'right' ? 'r' : 'l'}`
    case 'down': return 'd l'
    case 'up': return 'u l'
    case 'wheel': return `w ${Math.round(finite(action.dy))} ${Math.round(finite(action.dx))}`
    default: return ''
  }
}

/**
 * 一次開啟期間的手勢：每張手的關節點進來，滑鼠動作出去。
 * @param {{ config: object, act: (list: object[], spread: number) => void, onState: (state: string) => void }} options
 */
function createSession({ config, act, onState }) {
  const gestures = createGestures(gestureConfig(config))
  const pick = createPicker()
  let quietUntil = 0
  let lastAt = 0
  let gap = 33
  /** 從拍到收到平均多久 */
  let age = 0
  /** 引擎的時鐘跟這裡差多少 */
  let clock = Infinity
  let shown = 'none'
  let coasting = null
  /** @type {{ points: number[][] | null, state: string, stats: object }} 給頁面預覽用的最後一張 */
  let latest = { points: null, state: 'none', stats: {} }

  function show() {
    if (gestures.state === shown) return
    shown = gestures.state
    onState(shown)
  }

  function coast() {
    coasting = null
    if (!gestures.gliding) return
    act(gestures.coast(performance.now()), 0)
    coasting = setTimeout(coast, COAST_MS)
  }

  return {
    get latest() { return latest },
    configure: (next) => gestures.configure(gestureConfig(next)),
    see({ hands, aspect, at, cost }) {
      const now = performance.now()
      clock = Math.min(clock, now - finite(cost) - finite(at))
      // 用拍下的時間算快慢，不用收到的時間
      const t = Number.isFinite(at) ? at + clock : now
      if (lastAt) gap += 0.1 * (Math.min(200, t - lastAt) - gap)
      lastAt = t
      age += 0.1 * (now - t - age)
      const spread = age + gap * BUFFER_FRAMES - (now - t)
      const busy = !['none', 'lift'].includes(gestures.state)
      const hand = pick((Array.isArray(hands) ? hands : []).filter(isHand).map(readHand), busy)
      if (t >= quietUntil) {
        act(gestures.update(hand, t, aspect), spread)
        if (gestures.gliding && !coasting) coast()
        show()
      }
      const [seen, sure] = Object.entries(gestures.pose || hand?.pose || {}).sort((a, b) => b[1] - a[1])[0] || ['', 0]
      latest = {
        points: hand && hand.points.map((p) => [p.x / aspect, p.y]),
        state: gestures.state,
        stats: { fps: Math.round(1000 / gap), cost: Math.round(age), seen: hand ? seen : '', sure, thumb: hand?.thumb || 0 }
      }
    },
    yield(ms) {
      const t = performance.now()
      quietUntil = Math.max(quietUntil, t + ms)
      // 按住的鍵 pointer 那邊已經放了，這裡只收自己的狀態；正在講話的要收尾
      act(gestures.reset().filter((action) => action.type === 'talk'), 0)
      show()
    },
    close() { clearTimeout(coasting) }
  }
}

/** 位移的單位：Windows 與 Linux X11 是實際像素，macOS 是點，算錯 Retina 螢幕會快一倍 */
function screenHeight() {
  const { size, scaleFactor } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  return isDarwin ? size.height : size.height * scaleFactor
}

/**
 * @param {{ userDataPath: string, onTalk: (action: 'start'|'stop'|'cancel') => void,
 *   speechProblem: () => Promise<{ message: string, page: string } | null>,
 *   onLive: () => void, onCrash: (message: string, watching: boolean) => void }} deps
 *   onTalk＝打電話手勢：開始錄音、收掉送出、不要了；speechProblem＝語音輸入現在為什麼不能用；
 *   onLive＝開著或關掉了；onCrash＝不是使用者自己關的，watching＝正看著設定裡的手勢滑鼠
 */
function createHandsService({ userDataPath, onTalk, speechProblem, onLive, onCrash }) {
  const { getStore, withStore } = createSerialStore('hands')
  // 跟「收音與鏡頭」頁共用同一份執行元件，裝過就不用再下載
  const assets = createAssets(path.join(userDataPath, 'studio'))
  let emit = () => {}
  let config = null
  /** @type {{ id: string, name: string }[] | null} null＝還沒問到 */
  let cameras = null
  let scanId = 0
  let speech = null
  /** @type {'off'|'downloading'|'starting'|'on'} */
  let phase = 'off'
  let progress = null
  /** @type {AbortController | null} */
  let download = null
  /** @type {ReturnType<typeof problemOf> | null} */
  let problem = null
  let live = false
  let watchdog = null
  let watching = false
  let pointer = null
  let engine = null
  let ring = null
  let session = null
  let escapedAt = 0
  let talking = false
  let yielding = null
  /** 每次停止就換號：途中被關掉的啟動流程醒來時才知道自己作廢了 */
  let run = 0

  function snapshot() {
    const unsupported = unsupportedReason()
    return {
      supported: !unsupported, unsupported, phase, progress, problem, yielding: Boolean(yielding), config, cameras, speech,
      downloadMb: !unsupported && phase === 'off' ? Math.round(assets.pendingBytes('hands') / 1e6) : 0
    }
  }

  function publish() {
    emit({ type: 'status', status: snapshot() })
    if (live === (phase !== 'off')) return
    live = !live
    onLive()
  }

  /** 要開一支小程式去問，慢的時候好幾百毫秒：畫面先出來，問到再補 */
  async function scan() {
    const id = ++scanId
    try {
      const found = await Promise.all([unsupportedReason() ? [] : listCameras(), speechProblem()])
      if (id !== scanId) return
      [cameras, speech] = found
      publish()
    } catch (error) {
      console.error('[hands] scan:', error?.message || error)
    }
  }

  async function load() {
    config ||= { ...DEFAULTS, ...cleanPatch((await getStore()).get('config')) }
    return config
  }

  async function ensureModels(id) {
    if (assets.ready('hands')) return
    phase = 'downloading'
    progress = 0
    download = new AbortController()
    publish()
    try {
      await assets.ensure('hands', {
        signal: download.signal,
        onProgress: ({ received, total }) => {
          if (id !== run) return
          progress = received / total
          publish()
        }
      })
    } catch (error) {
      if (id !== run) throw error
      console.error('[hands] hand model download failed:', error?.message || error)
      throw problemError('MODEL_FAILED')
    } finally {
      if (id === run) progress = null
    }
  }

  function yieldToMouse() {
    clearTimeout(yielding)
    const fresh = !yielding
    yielding = setTimeout(() => { yielding = null; publish() }, YIELD_MS)
    session?.yield(YIELD_MS)
    if (fresh) publish()
  }

  function talk(action) {
    if (talking === (action === 'start')) return
    talking = action === 'start'
    onTalk(action)
  }

  function onEscape() {
    const now = Date.now()
    // 講錯了按 Esc：這段不要，跟語音輸入一樣
    talk('cancel')
    // 使用者可能只是要關兩層對話框：在別的程式裡也要說一聲，不然只看到游標不動
    if (now - escapedAt < ESC_TWICE_MS) crash('STOPPED')
    escapedAt = now
  }

  function crash(code) {
    if (phase === 'off') return
    void stop(code)
    onCrash(problem.message, watching)
  }

  /** 多久內沒消息就當壞了 */
  function expect(ms, whenSilent) {
    clearTimeout(watchdog)
    watchdog = setTimeout(whenSilent, ms)
  }

  /** 鏡頭或辨識卡住時不會報錯也不會結束，按著的鍵就沒人放開 */
  function onStall() {
    pointer?.send('x')
    session?.yield(0)
    expect(LOST_MS, () => crash('CAMERA_LOST'))
  }

  const expectFirstFrame = () => expect(FIRST_FRAME_MS, () => crash('NO_FRAMES'))

  function act(list, spread) {
    if (!list.length) return
    const height = screenHeight()
    const ms = Math.min(160, Math.max(8, Math.round(spread)))
    for (const action of list) {
      if (action.type === 'talk') talk(action.on ? 'start' : 'stop')
      const line = toLine(action, height, ms)
      if (line) pointer?.send(line)
    }
  }

  function onState(state) {
    ring?.show(state)
    if (['press', 'right', 'scroll', 'talk', 'hold'].includes(state)) setTimeout(() => ring?.place(), PLACE_DELAY_MS)
  }

  function onEngine(message) {
    if (message.type === 'hands') {
      expect(STALL_MS, onStall)
      session?.see(message)
      // 認完一張才算真的開好
      if (phase === 'starting') { phase = 'on'; publish() }
    } else if (message.type === 'preview' && watching && session) {
      const { jpeg, width, height } = message
      emit({ type: 'frame', image: Buffer.from(jpeg, 'base64'), width, height, ...session.latest })
    } else if (message.type === 'error') crash(message.code)
  }

  function openEngine() {
    return createEngine({
      name: 'hands',
      exe: studioExe,
      args: () => ['hands', '--runtime', assets.runtimeDir, '--models', assets.modelsDir],
      onReady: () => {
        engine?.send({ cmd: 'watch', on: watching })
        engine?.send({ cmd: 'camera', label: config.camera })
        expectFirstFrame()
      },
      onMessage: onEngine,
      onExit: () => crash('VISION_FAILED')
    })
  }

  /** 途中被關掉就回 null */
  async function openPointer(id) {
    const started = await startPointer({ exe: resolveProbeExe(), onReal: yieldToMouse, onEscape, onExit: () => crash('POINTER_FAILED') })
      .catch((error) => {
        console.error('[hands]', error?.message || error)
        throw problemError(['NO_ACCESS', 'WAYLAND'].includes(error?.code) ? error.code : 'POINTER_FAILED')
      })
    if (id === run) return started
    await started.stop()
    return null
  }

  async function start() {
    const unsupported = unsupportedReason()
    if (unsupported) throw fail('HANDS_UNSUPPORTED', unsupported)
    if (phase !== 'off') return snapshot()
    const id = ++run
    problem = null
    phase = 'starting'
    try {
      await load()
      publish()
      await checkAccess()
      if (id !== run) return snapshot()
      await ensureModels(id)
      if (id !== run) return snapshot()
      phase = 'starting'
      publish()
      const opened = await openPointer(id)
      if (!opened) return snapshot()
      pointer = opened
      ring = openRingWindow()
      session = createSession({ config, act, onState })
      engine = openEngine()
      expect(READY_MS, () => crash('VISION_FAILED'))
      engine.start()
    } catch (error) {
      // 使用者自己中途關掉的不算錯
      if (id !== run) return snapshot()
      console.error('[hands] start:', error?.message || error)
      await stop(error?.code || 'VISION_FAILED')
      throw error
    }
    return snapshot()
  }

  /** @param {string} [code] 不是從開關關掉的，要告訴使用者為什麼停了 */
  async function stop(code = '') {
    run += 1
    download?.abort()
    clearTimeout(watchdog)
    const old = [engine, pointer]
    session?.close()
    talk('stop')
    ring?.close()
    pointer = engine = ring = session = null
    clearTimeout(yielding)
    yielding = null
    progress = null
    phase = 'off'
    problem = code ? problemOf(code) : null
    publish()
    await Promise.all(old.map((part) => part?.stop()))
    return snapshot()
  }

  return {
    setEmitter(next) { emit = next },
    async status() {
      await load()
      void scan()
      return snapshot()
    },
    async configure(patch) {
      await load()
      const clean = cleanPatch(patch)
      const cameraChanged = 'camera' in clean && clean.camera !== config.camera
      config = { ...config, ...clean }
      const value = config
      session?.configure(config)
      if (cameraChanged && engine) {
        engine.send({ cmd: 'camera', label: config.camera })
        // 換鏡頭要重開，跟第一張一樣慢
        if (phase === 'on') expectFirstFrame()
      }
      await withStore(async () => (await getStore()).set('config', value))
      publish()
      return snapshot()
    },
    /** 開著或正在開 */
    get live() { return live },
    start,
    stop: () => stop(),
    openSettings: () => openSettings(problem?.code),
    watch(on) {
      watching = on === true
      engine?.send({ cmd: 'watch', on: watching })
      return true
    }
  }
}

module.exports = { createHandsService }
