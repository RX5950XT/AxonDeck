'use strict'

/**
 * 手勢滑鼠：鏡頭與手的關節點（`axondeck-studio hands`，只在本機算）→ 手勢（`pose.js`、`gesture.js`）
 * → 滑鼠訊號（`axondeck-probe pointer`）。
 * 這裡管起停、設定、下載模型，以及三個安全規矩：碰到真滑鼠讓出、連按兩下 Esc 全停、任何一段掛掉就整個停。
 */

const { execFile } = require('child_process')
const fs = require('fs')
const path = require('path')
const { screen } = require('electron')
const { createSerialStore } = require('../serial-store')
const { resolveProbeExe } = require('../native-probe')
const { createAssets } = require('../studio/assets')
const { createEngine } = require('../studio/engine')
const { fail } = require('../user-error')
const { isWindows } = require('../platform')
const { startPointer } = require('./pointer')
const { openRingWindow } = require('./ring-window')
const { createGestures } = require('./gesture')
const { createPicker, readHand } = require('./pose')

const DEFAULTS = { speed: 50, camera: '' }
const RULES = {
  speed: (v) => Number.isFinite(v) && v >= 0 && v <= 100,
  /** 鏡頭名稱；代號每個程式看到的不一樣，不能存 */
  camera: (v) => typeof v === 'string' && v.length <= 256
}
const ESC_TWICE_MS = 600
/** 跟 pointer.rs 的 YIELD 一致 */
const YIELD_MS = 2000
/** 圈要等退回的游標到位再擺 */
const PLACE_DELAY_MS = 20
const COAST_MS = 16
/** 每張算多久不一樣，游標固定晚這麼多張才走到，早到晚到就看不出來 */
const BUFFER_FRAMES = 1.4
const PROBLEMS = {
  CAMERA_BUSY: '鏡頭正被其他外部程式佔用（AxonDeck 內的虛擬鏡頭與扭頭跟隨已自動共用）。請先關閉該程式，或改選其他鏡頭。',
  CAMERA_DENIED: '這台電腦不讓程式使用鏡頭，請到 Windows 設定的「相機」打開。',
  CAMERA_NONE: '找不到鏡頭，請確認有接好。',
  CAMERA_LOST: '鏡頭斷線了，重新接好再打開。',
  VISION_FAILED: '手部辨識開不起來，請再試一次。',
  POINTER_FAILED: '控制滑鼠的元件開不起來，請再試一次。'
}

const cleanPatch = (patch) => Object.fromEntries(Object.entries(patch || {})
  .filter(([key, value]) => Object.hasOwn(RULES, key) && RULES[key](value)))
const finite = (value) => (Number.isFinite(value) ? value : 0)
/** 螢幕不管怎麼排都加起來：拖東西跨過去要走這麼寬 */
const reachOfScreens = () => screen.getAllDisplays().reduce((sum, { size }) => sum + size.width, 0) / screen.getPrimaryDisplay().size.height
const gestureConfig = ({ speed }) => ({ speed: 2 ** ((speed - 50) / 50), reach: reachOfScreens() })
const isHand = (hand) => Array.isArray(hand) && hand.length === 63 && hand.every(Number.isFinite)

/** 手勢動作 → pointer.rs 的一行指令。height＝游標所在螢幕的實體高度，這段位移花 spread 毫秒走完 */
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

/**
 * @param {{ userDataPath: string, onTalk: (action: 'start'|'stop'|'cancel') => void }} deps
 *   onTalk＝打電話手勢：開始錄音、收掉送出、不要了
 */
function createHandsService({ userDataPath, onTalk }) {
  const { getStore, withStore } = createSerialStore('hands')
  // 跟「收音與鏡頭」頁共用同一份執行元件，裝過就不用再下載
  const assets = createAssets(path.join(userDataPath, 'studio'))
  const engineExe = () => resolveProbeExe({ name: 'axondeck-studio.exe', folder: 'studio' })
  let emit = () => {}
  let config = null
  let cameras = []
  /** @type {'off'|'downloading'|'starting'|'on'} */
  let phase = 'off'
  let progress = null
  /** @type {AbortController | null} */
  let download = null
  let problem = ''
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

  const snapshot = () => ({ supported: isWindows, phase, progress, problem, yielding: Boolean(yielding), config, cameras })
  const publish = () => emit({ type: 'status', status: snapshot() })

  function listCameras() {
    const exe = engineExe()
    if (!isWindows || !exe || !fs.existsSync(exe)) return Promise.resolve([])
    return new Promise((resolve) => {
      execFile(exe, ['devices'], { windowsHide: true, timeout: 6000 }, (err, stdout) => {
        if (err) { resolve([]); return }
        for (const line of String(stdout || '').split(/\r?\n/)) {
          if (!line.trim()) continue
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'devices' && Array.isArray(msg.cameras)) {
              resolve(msg.cameras.map((c) => ({ id: String(c.id || ''), name: String(c.name || '') })).filter((c) => c.id && c.name))
              return
            }
          } catch { /* ignore */ }
        }
        resolve([])
      })
    })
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
      throw fail('HANDS_MODEL', '手部辨識模型下載失敗，請檢查網路再打開一次。')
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
    if (now - escapedAt < ESC_TWICE_MS) void stop('已連按兩下 Esc 停止')
    escapedAt = now
  }

  const crash = (code) => { void stop(PROBLEMS[code] || PROBLEMS.VISION_FAILED) }

  function act(list, spread) {
    if (!list.length) return
    const { size, scaleFactor } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const ms = Math.min(160, Math.max(8, Math.round(spread)))
    for (const action of list) {
      if (action.type === 'talk') talk(action.on ? 'start' : 'stop')
      const line = toLine(action, size.height * scaleFactor, ms)
      if (line) pointer?.send(line)
    }
  }

  function onState(state) {
    ring?.show(state)
    if (['press', 'right', 'scroll', 'talk', 'hold'].includes(state)) setTimeout(() => ring?.place(), PLACE_DELAY_MS)
  }

  function onEngine(message) {
    if (message.type === 'hands') {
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
      exe: engineExe,
      args: () => ['hands', '--runtime', assets.runtimeDir, '--models', assets.modelsDir],
      onReady: () => {
        engine?.send({ cmd: 'watch', on: watching })
        engine?.send({ cmd: 'camera', label: config.camera })
      },
      onMessage: onEngine,
      onExit: () => crash('VISION_FAILED')
    })
  }

  async function start() {
    if (!isWindows) throw fail('HANDS_UNSUPPORTED', '手勢滑鼠目前只有 Windows 版')
    if (phase !== 'off') return snapshot()
    const id = ++run
    problem = ''
    phase = 'starting'
    try {
      await load()
      await ensureModels(id)
      if (id !== run) return snapshot()
      phase = 'starting'
      publish()
      const exe = resolveProbeExe()
      if (!exe) throw fail('HANDS_POINTER', PROBLEMS.POINTER_FAILED)
      if (!engineExe()) throw fail('HANDS_VISION', PROBLEMS.VISION_FAILED)
      const started = await startPointer({ exe, onReal: yieldToMouse, onEscape, onExit: () => crash('POINTER_FAILED') })
        .catch((error) => { console.error('[hands]', error?.message || error); throw fail('HANDS_POINTER', PROBLEMS.POINTER_FAILED) })
      if (id !== run) { await started.stop(); return snapshot() }
      pointer = started
      ring = openRingWindow()
      session = createSession({ config, act, onState })
      engine = openEngine()
      engine.start()
    } catch (error) {
      // 使用者自己中途關掉的不算錯
      if (id !== run) return snapshot()
      await stop(error?.userMessage || PROBLEMS.VISION_FAILED)
      throw error
    }
    return snapshot()
  }

  /** @param {string} [reason] 不是使用者自己關的，要告訴他為什麼停了 */
  async function stop(reason = '') {
    run += 1
    download?.abort()
    const old = [engine, pointer]
    session?.close()
    talk('stop')
    ring?.close()
    pointer = engine = ring = session = null
    clearTimeout(yielding)
    yielding = null
    progress = null
    phase = 'off'
    problem = reason
    publish()
    await Promise.all(old.map((part) => part?.stop()))
    return snapshot()
  }

  return {
    setEmitter(next) { emit = next },
    async status() {
      await load()
      cameras = await listCameras()
      return snapshot()
    },
    async configure(patch) {
      await load()
      const clean = cleanPatch(patch)
      const cameraChanged = 'camera' in clean && clean.camera !== config.camera
      config = { ...config, ...clean }
      const value = config
      session?.configure(config)
      if (cameraChanged) engine?.send({ cmd: 'camera', label: config.camera })
      await withStore(async () => (await getStore()).set('config', value))
      publish()
      return snapshot()
    },
    start,
    stop: () => stop(),
    watch(on) {
      watching = on === true
      engine?.send({ cmd: 'watch', on: watching })
      return true
    }
  }
}

module.exports = { createHandsService, createSession, toLine }
