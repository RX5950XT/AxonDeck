'use strict'

/**
 * 收音與鏡頭（取代 NVIDIA Broadcast）：麥克風降噪、虛擬背景、自動置中。
 *
 * 影音運算全在 `native/axondeck-studio`（Rust），麥克風與鏡頭各一支程序，這裡只管設定、
 * 下載、安裝與起停。引擎開著但沒有程式在用時，實體麥克風／鏡頭與模型都是關的。
 */

const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')
const { createSerialStore } = require('../serial-store')
const { resolveProbeExe } = require('../native-probe')
const { fail } = require('../user-error')
const { createAssets } = require('./assets')
const { createEngine } = require('./engine')
const { cleanPatch, normalize } = require('./settings')
const { importPicture } = require('./picture')
const installer = require('./installer')
const { isWindows, isLinux } = require('../platform')

const WINDOWS_11_BUILD = 22000
const DEVICES_TIMEOUT_MS = 15_000
const SAMPLE_SECONDS = 5
const KINDS = ['mic', 'camera']
const ERRORS = {
  MIC_OPEN: isLinux
    ? '打不開麥克風。確認它有接好，系統音訊（PipeWire 或 PulseAudio）有在執行，而且有裝 pactl（pulseaudio-utils）。'
    : '打不開麥克風。確認它有接好，而且 Windows 設定允許電腦版應用程式使用麥克風。',
  MIC_LOST: '麥克風中斷了，正在重新連線。',
  SAMPLE_WRITE: '試聽錄音存不下來，請確認磁碟還有空間。',
  CAMERA_OPEN: '打不開鏡頭。可能正被別的程式佔用，或 Windows 設定沒有允許使用相機。',
  CAMERA_LOST: '鏡頭中斷了，正在重新連線。',
  FATAL: '影音引擎一直起不來，請關掉再打開一次。',
  GPU_UNAVAILABLE: '這張顯示卡跑不動高品質去背，已改用輕量模式。',
  GPU_BUSY: '顯示卡太忙、畫面會卡，已改用輕量模式。'
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

/** @param {{ userDataPath: string, pickFile: () => Promise<string> }} deps */
function createStudioService({ userDataPath, pickFile }) {
  const root = path.join(userDataPath, 'studio')
  const { getStore, withStore } = createSerialStore('studio')
  const assets = createAssets(root)
  // macOS 兩樣都不支援：虛擬鏡頭要 Apple 付費簽章的系統延伸功能，虛擬麥克風要另裝音訊驅動
  const onWindows = isWindows && process.arch === 'x64'
  const onLinux = isLinux && ['x64', 'arm64'].includes(process.arch)
  const supported = { mic: onWindows || onLinux, camera: onWindows && Number(os.release().split('.')[2]) >= WINDOWS_11_BUILD }
  const exe = () => resolveProbeExe({ name: 'axondeck-studio.exe', folder: 'studio' })

  let emit = () => {}
  let config = null
  let devices = null
  let download = null
  let installing = ''
  let sampling = null
  const watching = { mic: false, camera: false }
  const live = { mic: {}, camera: {} }
  const problems = { mic: '', camera: '' }
  const engines = {
    mic: engineFor('mic', () => ['mic', '--runtime', assets.runtimeDir, '--model', assets.modelPath('denoise')]),
    camera: engineFor('camera', () => ['camera', '--runtime', assets.runtimeDir, '--models', assets.modelsDir])
  }

  function engineFor(kind, args) {
    return createEngine({
      name: kind,
      exe,
      args,
      onReady: () => push(kind),
      onMessage: (message) => receive(kind, message),
      onExit: (willRetry) => {
        live[kind] = {}
        if (!willRetry) problems[kind] = ERRORS.FATAL
        if (kind === 'mic') settleSample(fail('SAMPLE_FAILED', '試聽中斷了，請再試一次。'))
        publish()
      }
    })
  }

  function receive(kind, message) {
    if (['level', 'stats', 'preview'].includes(message.type)) return emit(message)
    if (message.type === 'sample') return settleSample(null)
    if (message.type === 'state') {
      const { running, live: inUse } = message
      live[kind] = { running, live: inUse }
      // Linux 重開機後虛擬麥克風由引擎補建：照引擎看到的更新，頁面不必等下次重讀清單
      if (kind === 'mic' && devices && 'device' in message) devices = { ...devices, cable: message.device }
      // 重新連上就不用再掛著「中斷了」；改用輕量模式的說明要留著
      if (running && ![ERRORS.GPU_BUSY, ERRORS.GPU_UNAVAILABLE].includes(problems[kind])) problems[kind] = ''
    } else {
      problems[kind] = ERRORS[message.code] || '發生未知問題，請關掉再打開一次。'
      if (kind === 'mic') settleSample(fail(message.code, problems.mic))
    }
    return publish()
  }

  function publish() { emit({ type: 'status', status: snapshot() }) }

  function snapshot() {
    const kindStatus = (kind) => ({
      supported: supported[kind],
      ready: assets.ready(kind),
      pendingBytes: assets.pendingBytes(kind),
      progress: download?.kind === kind ? download.progress : null,
      config: publicConfig(kind),
      problem: problems[kind],
      ...live[kind]
    })
    return { engine: Boolean(exe()), installing, devices, mic: kindStatus('mic'), camera: kindStatus('camera') }
  }

  /** 圖片的實際路徑留在 main，畫面只需要縮圖 */
  function publicConfig(kind) {
    const { image: _image, ...rest } = config[kind]
    return rest
  }

  async function load() {
    config ||= normalize((await getStore()).store)
    return config
  }

  async function save(kind, patch) {
    await load()
    config = { ...config, [kind]: { ...config[kind], ...patch } }
    const value = config[kind]
    await withStore(async () => (await getStore()).set(kind, value))
  }

  /** 把設定與「頁面有沒有在看」送進引擎 */
  function push(kind) {
    const value = config[kind]
    if (kind === 'mic') {
      engines.mic.send({ cmd: 'config', config: value })
      engines.mic.send({ cmd: 'meter', on: watching.mic })
      return
    }
    const background = value.background === 'image' && !value.image ? 'color' : value.background
    engines.camera.send({ cmd: 'config', config: { ...value, background, color: hexToRgb(value.color) } })
    engines.camera.send({ cmd: 'preview', on: watching.camera })
  }

  /** 開著、或頁面正在看音量／預覽，引擎才活著 */
  async function sync(kind) {
    const needed = config[kind].enabled || watching[kind] || (kind === 'mic' && sampling)
    if (!needed || !supported[kind] || !exe() || !assets.ready(kind)) {
      live[kind] = {}
      await engines[kind].stop()
    } else if (engines[kind].running) {
      push(kind)
    } else {
      engines[kind].start()
    }
    publish()
  }

  function refreshDevices() {
    return new Promise((resolve, reject) => {
      execFile(exe(), ['devices'], { windowsHide: true, timeout: DEVICES_TIMEOUT_MS, encoding: 'utf8' }, (error, stdout) => {
        try {
          if (error) throw error
          const { microphones, cameras, gpus, cable, vcam, vcamName } = JSON.parse(stdout)
          devices = { microphones, cameras, gpus, cable, vcam, vcamName }
          resolve(devices)
        } catch {
          reject(fail('STUDIO_DEVICES', '讀不到麥克風與鏡頭清單，請再試一次。'))
        }
      })
    })
  }

  const installed = (kind) => (kind === 'mic' ? Boolean(devices?.cable) : devices?.vcam === 'ready')

  /** 下載與安裝都完成就直接打開：使用者裝它就是要用，不必再自己找開關 */
  async function enableWhenComplete(kind) {
    if (!assets.ready(kind) || !installed(kind)) return
    await save(kind, { enabled: true })
    await sync(kind)
  }

  /**
   * 我們裝的虛擬音源線改叫「AxonDeck 麥克風」；使用者自己早就裝好的那條不動。
   * 有些電腦要重開機裝置才出現，所以用存檔的記號，之後看到裝置再改。
   */
  async function nameCable() {
    const store = await getStore()
    if (!devices?.cable || !store.get('nameCable')) return
    await new Promise((resolve) => {
      execFile(exe(), ['name-cable'], { windowsHide: true, timeout: DEVICES_TIMEOUT_MS }, (error) => {
        // 改不了名字仍然能用，頁面會照實際名稱顯示
        if (error) console.error('[studio] name-cable failed:', error.code)
        resolve()
      })
    })
    await withStore(() => store.delete('nameCable'))
    await refreshDevices()
  }

  function settleSample(error) {
    const current = sampling
    sampling = null
    if (!current) return
    clearTimeout(current.timer)
    if (error) current.reject(error)
    else current.resolve()
  }

  function requireEngine(kind) {
    if (!supported[kind]) throw fail('STUDIO_UNSUPPORTED', kind === 'mic' ? '麥克風降噪目前只支援 Windows 與 Linux。' : '虛擬鏡頭目前只支援 Windows 11。')
    if (!exe()) throw fail('STUDIO_NO_ENGINE', '這個版本沒有附上影音引擎，請更新 AxonDeck。')
  }

  function requireReady(kind) {
    requireEngine(kind)
    if (!assets.ready(kind)) throw fail('STUDIO_NOT_READY', '請先下載需要的元件。')
  }

  async function runInstall(kind, action) {
    requireEngine(kind)
    if (installing) throw fail('STUDIO_BUSY', '還有一個安裝在進行，請等它完成。')
    installing = kind
    publish()
    try {
      await action()
    } finally {
      await refreshDevices().catch(() => {})
      installing = ''
      publish()
    }
  }

  /** 換 DLL 前引擎要先放手；做完不管成敗都照設定接回去 */
  async function changeCamera(action) {
    await load()
    await engines.camera.stop()
    try { await action(exe()) } finally { await sync('camera') }
  }

  return {
    cablePage: installer.CABLE_PAGE,
    setEmitter(fn) { emit = fn },

    /** 開 App 時：上次開著的就接著開 */
    async resume() {
      if (!supported.mic) return
      await load()
      for (const kind of KINDS) if (config[kind].enabled) await sync(kind)
    },

    async status() {
      await load()
      if (supported.mic && exe()) {
        try {
          await refreshDevices()
          await nameCable()
        } catch (error) {
          console.error('[studio] device refresh failed:', error.code)
        }
      }
      return snapshot()
    },

    async configure(kind, patch) {
      requireEngine(kind)
      const clean = cleanPatch(kind, patch)
      if (clean.enabled) requireReady(kind)
      await save(kind, clean)
      if ('enabled' in clean || 'quality' in clean || 'gpu' in clean) problems[kind] = ''
      await sync(kind)
    },

    /** @param {boolean} on 頁面在看音量（mic）或預覽（camera） */
    async watch(kind, on) {
      await load()
      if (watching[kind] === on) return
      watching[kind] = on
      await sync(kind)
    },

    async download(kind) {
      requireEngine(kind)
      if (download) throw fail('STUDIO_BUSY', '還有一個下載在進行，請等它完成。')
      await load()
      const controller = new AbortController()
      const job = { kind, controller, progress: 0 }
      download = job
      publish()
      try {
        await assets.ensure(kind, {
          signal: controller.signal,
          onProgress: ({ received, total }) => {
            const progress = Math.floor((received / total) * 100)
            if (progress === job.progress) return
            job.progress = progress
            publish()
          }
        })
      } catch (error) {
        if (controller.signal.aborted) return
        throw error.userMessage ? error : fail('STUDIO_DOWNLOAD_FAILED', '下載沒有完成，請檢查網路後再按一次，會從中斷的地方接著下載。')
      } finally {
        download = null
        publish()
      }
      await sync(kind)
      await enableWhenComplete(kind)
    },

    cancelDownload() { download?.controller.abort() },

    installCable: () => runInstall('mic', async () => {
      // Linux 不用提權：引擎自己用 pactl 建虛擬麥克風
      if (onLinux) {
        await require('./installer-linux').installCable(exe())
        if ((await refreshDevices()).cable) return enableWhenComplete('mic')
        throw fail('CABLE_MISSING', '虛擬麥克風沒有出現，請再按一次安裝。')
      }
      const code = await installer.installCable(exe())
      if (code === 0) await withStore(async () => (await getStore()).set('nameCable', true))
      if ((await refreshDevices()).cable) {
        await nameCable()
        return enableWhenComplete('mic')
      }
      throw code === 0
        ? fail('CABLE_REBOOT', '虛擬麥克風裝好了，要重新開機才會出現。')
        : fail('CABLE_DECLINED', '虛擬麥克風沒有裝成功。安裝時要在 Windows 跳出的視窗按「是」。')
    }),

    installCamera: () => runInstall('camera', async () => {
      await changeCamera(installer.installCamera)
      await refreshDevices()
      await enableWhenComplete('camera')
    }),

    uninstallCamera: () => runInstall('camera', async () => {
      await save('camera', { enabled: false })
      await changeCamera(installer.uninstallCamera)
    }),

    /** 錄幾秒，回傳處理前與處理後兩段 WAV；檔案讀完就刪 */
    async sample() {
      requireReady('mic')
      if (sampling) throw fail('STUDIO_BUSY', '正在錄音。')
      await load()
      fs.mkdirSync(root, { recursive: true })
      const files = ['before.wav', 'after.wav'].map((name) => path.join(root, name))
      const finished = new Promise((resolve, reject) => {
        const timer = setTimeout(() => settleSample(fail('SAMPLE_TIMEOUT', '麥克風沒有聲音進來，請檢查裝置後再試一次。')), (SAMPLE_SECONDS + 10) * 1000)
        sampling = { resolve, reject, timer }
      })
      // 引擎可能在 sync 途中就回報失敗，先掛上處理免得變成沒人接的例外
      finished.catch(() => {})
      try {
        await sync('mic')
        engines.mic.send({ cmd: 'sample', seconds: SAMPLE_SECONDS, dir: root })
        await finished
        const [before, after] = files.map((file) => new Uint8Array(fs.readFileSync(file)))
        return { before, after }
      } finally {
        settleSample(null)
        for (const file of files) fs.rmSync(file, { force: true })
        await sync('mic')
      }
    },

    async pickImage() {
      requireEngine('camera')
      const file = await pickFile()
      if (!file) return
      await load()
      const old = config.camera.image
      await save('camera', { ...importPicture(file, root), background: 'image' })
      await sync('camera')
      if (old) fs.rmSync(old, { force: true })
    },

    async shutdown() {
      download?.controller.abort()
      settleSample(fail('SAMPLE_FAILED', '試聽中斷了。'))
      await Promise.all(KINDS.map((kind) => engines[kind].stop()))
    }
  }
}

module.exports = { createStudioService }
