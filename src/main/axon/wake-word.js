'use strict'

/**
 * Axon 本機喚醒詞引擎（sherpa-onnx Zipformer zh-en 3M）：
 * - 按需下載執行元件（依平台 13～41 MB）與中英文 KWS 模型（33 MB）到 `<userData>/axon/kws/`，不進安裝包
 * - 透過 `axondeck-studio kws` 常駐監聽系統麥克風；只在 Live 語音通話中才暫停釋放麥克風
 * - 支援英文（內建 12.6 萬詞 en.phone＋AXON 高命中發音變體）與常用中文自訂喚醒詞
 */

const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')
const readline = require('readline')
const { spawn } = require('child_process')
const { downloadFile } = require('../hfmodels/download')
const { exeName, isDarwin, isLinux } = require('../platform')
const { removeTreeSync } = require('../safe-rm')
const { fail } = require('../user-error')

const RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download'
const MODEL = Object.freeze({
  url: `${RELEASES}/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2`,
  bytes: 32885699,
  sha256: '68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6'
})
const runtime = (name, bytes, sha256, library) => Object.freeze({ url: `${RELEASES}/v1.12.23/sherpa-onnx-v1.12.23-${name}.tar.bz2`, bytes, sha256, library })
/** 會被載入執行的程式，大小與雜湊都寫死。macOS 選 onnxruntime 1.17.1 那包：官方預設的 1.23.2 要 macOS 13.4 才能載入 */
const RUNTIMES = Object.freeze({
  win32: runtime('win-x64-shared-MD-MinSizeRel-no-tts', 13115138, 'c31d1981b39115f3b3a726a9c2d959afc34205f0c6829dac2f55aefb1b2692ee', 'sherpa-onnx-c-api.dll'),
  darwin: runtime('onnxruntime-1.17.1-osx-universal2-shared', 41409670, '3fc1f44fe9b5f63120e32b44bbed7d82e0ba9bb5a4c61b1a48908e92c1338add', 'libsherpa-onnx-c-api.dylib'),
  'linux-x64': runtime('linux-x64-shared-no-tts', 24885333, 'c7e51497ef50149d8f733273d8cbfdd0dfdad31a7f50ec27de899f97187c57ba', 'libsherpa-onnx-c-api.so'),
  'linux-arm64': runtime('linux-aarch64-shared-cpu', 28496781, '6cfdc6d905cc2a3d972b433c103c937120f6d555c233f9660b71b63941456311', 'libsherpa-onnx-c-api.so')
})
const RUNTIME = RUNTIMES[process.platform] || RUNTIMES[`${process.platform}-${process.arch}`]
const NO_MIC = isLinux
  ? '找不到可用的麥克風。確認它有接好，系統音訊（PipeWire 或 PulseAudio）有在執行，而且有裝 pactl（pulseaudio-utils）'
  : '找不到可用麥克風或麥克風被獨佔'
const MIC_DENIED = '沒有麥克風權限，請到「系統設定 › 隱私權與安全性 › 麥克風」打開 AxonDeck，再重新開啟喚醒詞'

const DEFAULT_KEYWORD = 'Hey Axon'
const DEFAULT_THRESHOLD = 0.20
const DEFAULT_SCORE = 1.8

/** 實測高命中率發音變體（對齊 Zipformer 實際輸出的美式＋台灣中英文口音音標，搭配 max_active_paths=12） */
const CUSTOM_EN_PHONES = Object.freeze({
  AXON: [
    'AE1 K S AA1 N',
    'AE1 K S AH0 N',
    'AE1 K S AO1 N',
    'EH1 K S AH0 N',
    'EH1 K S AA1 N',
    'AE1 K S OW1 N'
  ],
  AXONDECK: ['AE1 K S AA1 N D EH1 K', 'AE1 K S AH0 N D EH1 K', 'EH1 K S AH0 N D EH1 K'],
  HEY: ['HH EY1', 'h ēi'],
  OK: ['OW1 K EY1', 'OW2 K EY1'],
  OKAY: ['OW1 K EY1', 'OW2 K EY1']
})

const EXTRA_PHRASE_LINES = Object.freeze({
  'hey axon': ['h ēi ā k è s ēn']
})

/** 常用中文喚醒用字→帶聲調拼音（支援繁簡），轉成 sherpa-onnx 聲母＋韻母 */
const ZH_PINYIN = Object.freeze({
  嘿: 'hēi', 嗨: 'hāi', 喂: 'wèi', 哈: 'hā', 囉: 'luō', 啰: 'luō',
  你: 'nǐ', 您: 'nín', 好: 'hǎo', 小: 'xiǎo', 大: 'dà', 阿: 'ā',
  克: 'kè', 森: 'sēn', 遜: 'xùn', 逊: 'xùn', 艾: 'ài', 索: 'suǒ', 恩: 'ēn',
  助: 'zhù', 手: 'shǒu', 秘: 'mì', 書: 'shū', 书: 'shū', 管: 'guǎn', 家: 'jiā',
  電: 'diàn', 电: 'diàn', 腦: 'nǎo', 脑: 'nǎo', 語: 'yǔ', 语: 'yǔ', 音: 'yīn',
  幫: 'bāng', 帮: 'bāng', 忙: 'máng', 我: 'wǒ', 醒: 'xǐng', 來: 'lái', 来: 'lái',
  開: 'kāi', 开: 'kāi', 啟: 'qǐ', 启: 'qǐ', 叫: 'jiào', 喚: 'huàn', 唤: 'huàn',
  寶: 'bǎo', 宝: 'bǎo', 貝: 'bèi', 贝: 'bèi', 同: 'tóng', 學: 'xué', 学: 'xué',
  老: 'lǎo', 師: 'shī', 师: 'shī', 夥: 'huǒ', 伙: 'huǒ', 伴: 'bàn',
  智: 'zhì', 能: 'néng', 機: 'jī', 机: 'jī', 器: 'qì', 人: 'rén',
  星: 'xīng', 琉: 'liú', 璃: 'lí', 奶: 'nǎi', 龍: 'lóng', 龙: 'lóng',
  看: 'kàn', 一: 'yī', 下: 'xià', 屏: 'píng', 幕: 'mù', 畫: 'huà', 面: 'miàn',
  工: 'gōng', 作: 'zuò', 站: 'zhàn', 桌: 'zhuō', 領: 'lǐng', 航: 'háng', 員: 'yuán'
})

const INITIALS = ['zh', 'ch', 'sh', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h', 'j', 'q', 'x', 'r', 'z', 'c', 's', 'y', 'w']

/** 把帶聲調拼音（例如 zhù、hēi、ān）拆成 sherpa-onnx tokens.txt 使用的聲母＋韻母 */
function splitPinyin(py) {
  const s = String(py || '').trim().toLowerCase()
  if (!s) return []
  for (const ini of INITIALS) {
    if (s.startsWith(ini) && s.length > ini.length) {
      return [ini, s.slice(ini.length)]
    }
  }
  return [s]
}

/** 載入 en.phone 字典（word -> string[]），只在轉詞時讀一次 */
function loadEnPhones(modelDir) {
  const map = new Map()
  const file = path.join(modelDir, 'en.phone')
  if (!fs.existsSync(file)) return map
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const sp = line.indexOf(' ')
    if (sp <= 0) continue
    const word = line.slice(0, sp).trim().toUpperCase()
    const phones = line.slice(sp + 1).trim()
    if (!word || !phones) continue
    const list = map.get(word)
    if (list) list.push(phones)
    else map.set(word, [phones])
  }
  return map
}

function loadTokenSet(modelDir) {
  const set = new Set()
  const file = path.join(modelDir, 'tokens.txt')
  if (!fs.existsSync(file)) return set
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const tok = line.split(/\s+/)[0]
    if (tok) set.add(tok)
  }
  return set
}

/**
 * 把使用者輸入的喚醒詞（可逗號或換行分隔多組）轉成 sherpa-onnx `keywords.txt`。
 * 每個詞可產出最多 2 種發音變體，命中都會對應到原始顯示名稱（`@<phrase>`）。
 * @param {string} rawInput
 * @param {string} modelDir
 * @returns {{ text: string, phrases: string[], unsupported: string[] }}
 */
function buildKeywordsText(rawInput, modelDir) {
  const enMap = loadEnPhones(modelDir)
  const tokenSet = loadTokenSet(modelDir)
  const rawPhrases = String(rawInput || DEFAULT_KEYWORD)
    .split(/[\r\n,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 6)
  const phrases = rawPhrases.length ? rawPhrases : [DEFAULT_KEYWORD]
  const outLines = []
  const unsupported = []

  for (const phrase of phrases) {
    const segments = phrase.match(/[A-Za-z0-9']+|\p{Script=Han}/gu) || []
    if (!segments.length) continue
    /** @type {string[][]} 每個音節／單字可能的音標選項 */
    const choices = []
    let failed = false
    for (const seg of segments) {
      if (/^[A-Za-z0-9']+$/.test(seg)) {
        const up = seg.toUpperCase()
        const phones = CUSTOM_EN_PHONES[up] || enMap.get(up)
        if (!phones?.length) {
          unsupported.push(seg)
          failed = true
          break
        }
        choices.push(phones.slice(0, 8))
      } else {
        const py = ZH_PINYIN[seg]
        if (!py) {
          unsupported.push(seg)
          failed = true
          break
        }
        const toks = splitPinyin(py).filter((t) => !tokenSet.size || tokenSet.has(t))
        if (!toks.length) {
          unsupported.push(seg)
          failed = true
          break
        }
        choices.push([toks.join(' ')])
      }
    }
    if (failed || !choices.length) continue
    // 笛卡兒展開（上限 12 條變體，足夠涵蓋中英文多口音又不拖慢）
    let combos = ['']
    for (const opts of choices) {
      const next = []
      for (const prefix of combos) {
        for (const opt of opts) {
          next.push(prefix ? `${prefix} ${opt}` : opt)
          if (next.length >= 12) break
        }
        if (next.length >= 12) break
      }
      combos = next
    }
    const extra = EXTRA_PHRASE_LINES[phrase.toLowerCase().replace(/\s+/g, ' ')] || []
    for (const line of extra) if (!combos.includes(line)) combos.push(line)
    const label = phrase.replace(/\s+/g, '_')
    for (const seq of combos) {
      const tokens = seq.split(/\s+/).filter((t) => !tokenSet.size || tokenSet.has(t))
      if (tokens.length) outLines.push(`${tokens.join(' ')} @${label}`)
    }
  }
  return { text: outLines.join('\n') + (outLines.length ? '\n' : ''), phrases, unsupported }
}

/** 用系統的 tar 解壓 .tar.bz2（Windows 10/11 與 macOS 內建 bsdtar 含 libbz2；Linux 的 GNU tar 另外要有 bzip2 指令） */
function extractTarBz2(archivePath, destDir, stripComponents = 0) {
  fs.mkdirSync(destDir, { recursive: true })
  const tarBin = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  const args = ['-xf', archivePath, '-C', destDir]
  if (stripComponents > 0) args.push(`--strip-components=${stripComponents}`)
  return new Promise((resolve, reject) => {
    const child = spawn(tarBin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let errText = ''
    child.stderr.on('data', (d) => { errText += String(d) })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else if (isLinux && /bzip2/.test(errText)) reject(fail('KWS_NO_BZIP2', '系統少了 bzip2，裝好再試一次（例如 sudo apt install bzip2）'))
      else reject(new Error(errText.trim() || `tar 解壓失敗（exit ${code}）`))
    })
  })
}

const download = ({ url, bytes, sha256 }, dest, signal, onPart) => downloadFile({
  url, dest, expectedBytes: bytes, sha256, signal, onProgress: ({ received }) => onPart(Math.min(1, received / bytes))
})

function findStudioExe() {
  const exe = exeName('axondeck-studio')
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'studio', exe) : '',
    path.join(__dirname, '..', '..', '..', 'resources', 'studio', exe)
  ].filter(Boolean)
  return candidates.find((p) => fs.existsSync(p)) || ''
}

function findDllDir(libRoot) {
  if (!RUNTIME) return ''
  for (const sub of [libRoot, path.join(libRoot, 'bin'), path.join(libRoot, 'lib')]) {
    if (fs.existsSync(path.join(sub, RUNTIME.library))) return sub
  }
  return ''
}

/**
 * @param {{
 *   kwsDir: string,
 *   onWake: (keyword: string) => void,
 *   onStatus: (state: any) => void
 * }} deps
 */
function createWakeWord({ kwsDir, onWake, onStatus }) {
  const libRoot = path.join(kwsDir, 'lib')
  const modelDir = path.join(kwsDir, 'model')
  const keywordsFile = path.join(kwsDir, 'keywords.txt')

  let child = null
  let enabled = false
  let paused = false
  let state = 'stopped' // stopped | starting | listening | paused | downloading | error
  let lastError = ''
  let currentKeyword = DEFAULT_KEYWORD
  let currentThreshold = DEFAULT_THRESHOLD
  let wantedDeviceId = ''
  let deviceName = ''
  let lastLevel = 0
  let lastWake = null
  let downloadCtrl = null
  let downloadProgress = null
  let restartTimer = null

  const isSupported = () => Boolean(RUNTIME && findStudioExe())
  const isInstalled = () => Boolean(findDllDir(libRoot)) && fs.existsSync(path.join(modelDir, 'tokens.txt'))

  function snapshot() {
    return {
      supported: isSupported(),
      installed: isInstalled(),
      downloadMb: RUNTIME ? Math.round((RUNTIME.bytes + MODEL.bytes) / 1e6) : 0,
      enabled,
      paused,
      state,
      keyword: currentKeyword,
      threshold: currentThreshold,
      device: deviceName,
      level: lastLevel,
      lastWake,
      error: lastError,
      progress: downloadProgress
    }
  }

  function pushStatus() {
    onStatus?.(snapshot())
  }

  function stopProcess() {
    clearTimeout(restartTimer)
    restartTimer = null
    const proc = child
    child = null
    if (proc) {
      try { proc.stdin?.write('{"cmd":"quit"}\n') } catch { /* ignore */ }
      try { proc.stdin?.end() } catch { /* ignore */ }
      setTimeout(() => { try { if (!proc.killed) proc.kill() } catch { /* ignore */ } }, 400)
    }
  }

  /** macOS 沒給麥克風權限時收音不會報錯、只有一片安靜，所以先問過再開；問完會自己接著開 */
  function micReady() {
    if (!isDarwin) return true
    const { systemPreferences } = require('electron')
    if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true
    systemPreferences.askForMediaAccess('microphone').catch((error) => { console.error('[axon-kws] mic access:', error?.message || error); return false }).then((allowed) => {
      if (!enabled || child) return
      if (allowed) { spawnSpotter(); return }
      lastError = MIC_DENIED
      state = 'error'
      pushStatus()
    })
    return false
  }

  function spawnSpotter() {
    stopProcess()
    if (!enabled || !isInstalled() || !isSupported()) {
      state = 'stopped'
      pushStatus()
      return
    }
    const built = buildKeywordsText(currentKeyword, modelDir)
    if (!built.text) {
      lastError = built.unsupported.length
        ? `喚醒詞包含尚未支援發音的字：${built.unsupported.join('、')}，建議改用英文或常用中文詞（例如 Hey Axon）。`
        : '請輸入有效的喚醒詞'
      state = 'error'
      pushStatus()
      return
    }
    fs.mkdirSync(kwsDir, { recursive: true })
    fs.writeFileSync(keywordsFile, built.text, 'utf8')
    const studioExe = findStudioExe()
    const dllDir = findDllDir(libRoot)
    lastError = ''
    state = paused ? 'paused' : 'starting'
    pushStatus()

    if (!micReady()) return

    const args = [
      'kws',
      '--lib', dllDir,
      '--model-dir', modelDir,
      '--keywords-file', keywordsFile,
      '--score', String(DEFAULT_SCORE),
      '--threshold', String(currentThreshold)
    ]
    if (wantedDeviceId) args.push('--device', wantedDeviceId)
    const proc = spawn(studioExe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    child = proc
    // 開不起來時 close 也會來，重開與畫面都在那裡處理；這兩個沒人接的話整個 App 會跟著當掉
    proc.once('error', (error) => console.error('[axon-kws] start:', error.message))
    proc.stdin.on('error', (error) => console.error('[axon-kws] stdin:', error.message))
    // 要一直讀，不然管線滿了它會卡住；同一句錯誤會一直重複，只記第一次
    let lastStderr = ''
    proc.stderr.on('data', (chunk) => {
      const text = String(chunk).trim().slice(0, 500)
      if (text && text !== lastStderr) console.error('[axon-kws]', text)
      lastStderr = text
    })

    const rl = readline.createInterface({ input: proc.stdout })
    rl.on('line', (line) => {
      if (child !== proc) return
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg.type === 'ready') {
        if (paused) {
          try { proc.stdin.write('{"cmd":"pause"}\n') } catch { /* ignore */ }
          state = 'paused'
        } else {
          state = 'listening'
        }
        pushStatus()
      } else if (msg.type === 'listening') {
        state = 'listening'
        deviceName = String(msg.device || deviceName || '')
        lastError = ''
        console.log(`[axon-kws] listening on: ${deviceName || 'default'}`)
        pushStatus()
      } else if (msg.type === 'level') {
        lastLevel = Math.min(1, Math.max(0, Number(msg.rms) * 8))
        pushStatus()
      } else if (msg.type === 'paused') {
        state = 'paused'
        lastLevel = 0
        pushStatus()
      } else if (msg.type === 'wake' && msg.keyword) {
        const kw = String(msg.keyword).replace(/_/g, ' ')
        console.log(`[axon-kws] wake triggered: ${kw}`)
        if (!paused) {
          lastWake = { keyword: kw, at: Date.now() }
          pushStatus()
          onWake?.(kw)
        }
      } else if (msg.type === 'error') {
        lastError = msg.code === 'KWS_MIC' ? NO_MIC : `喚醒詞引擎發生錯誤（${msg.code || 'ERR'}）`
        state = 'error'
        pushStatus()
      }
    })
    proc.once('close', () => {
      rl.close()
      if (child !== proc) return
      child = null
      if (enabled) {
        state = 'error'
        pushStatus()
        restartTimer = setTimeout(() => { if (enabled) spawnSpotter() }, 3000)
      } else {
        state = 'stopped'
        pushStatus()
      }
    })
  }

  async function install() {
    if (downloadCtrl) return snapshot()
    if (!isSupported()) throw fail('KWS_UNSUPPORTED', '這個版本沒有附本機喚醒詞引擎')
    if (isInstalled()) return snapshot()
    downloadCtrl = new AbortController()
    const { signal } = downloadCtrl
    state = 'downloading'
    lastError = ''
    downloadProgress = { stage: 'runtime', percent: 0, label: '下載喚醒詞執行元件…' }
    pushStatus()
    const tmpLib = path.join(kwsDir, 'lib.tar.bz2.tmp')
    const tmpModel = path.join(kwsDir, 'model.tar.bz2.tmp')
    try {
      await download(RUNTIME, tmpLib, signal, (part) => {
        downloadProgress = { stage: 'runtime', percent: Math.round(part * 40), label: '下載喚醒詞執行元件…' }
        pushStatus()
      })
      downloadProgress = { stage: 'extract_runtime', percent: 45, label: '解壓執行元件…' }
      pushStatus()
      removeTreeSync(libRoot)
      await extractTarBz2(tmpLib, libRoot, 1)
      // Mac／Linux 的包裡附了幾十支用不到的範例程式（60～110 MB）
      if (isDarwin || isLinux) removeTreeSync(path.join(libRoot, 'bin'))
      await fsp.unlink(tmpLib).catch(() => {})

      await download(MODEL, tmpModel, signal, (part) => {
        downloadProgress = { stage: 'model', percent: 50 + Math.round(part * 42), label: '下載中英文喚醒詞模型…' }
        pushStatus()
      })
      downloadProgress = { stage: 'extract_model', percent: 95, label: '解壓喚醒詞模型…' }
      pushStatus()
      removeTreeSync(modelDir)
      await extractTarBz2(tmpModel, modelDir, 1)
      await fsp.unlink(tmpModel).catch(() => {})

      if (!isInstalled()) throw fail('KWS_INCOMPLETE', '解壓完成但缺少必要模型檔案')
      downloadProgress = null
      state = 'stopped'
      pushStatus()
      if (enabled) spawnSpotter()
      return snapshot()
    } catch (error) {
      await fsp.unlink(tmpLib).catch(() => {})
      await fsp.unlink(tmpModel).catch(() => {})
      downloadProgress = null
      lastError = error?.userMessage || error?.message || '喚醒詞下載失敗'
      state = 'error'
      pushStatus()
      throw error
    } finally {
      downloadCtrl = null
    }
  }

  function remove() {
    downloadCtrl?.abort()
    enabled = false
    stopProcess()
    removeTreeSync(kwsDir)
    lastError = ''
    downloadProgress = null
    state = 'stopped'
    pushStatus()
    return snapshot()
  }

  function applyConfig({ on, keyword, device } = {}) {
    const nextEnabled = Boolean(on)
    const nextKeyword = String(keyword || DEFAULT_KEYWORD).trim() || DEFAULT_KEYWORD
    const nextDevice = typeof device === 'string' ? device.trim() : wantedDeviceId
    const changed = nextEnabled !== enabled || nextKeyword !== currentKeyword || nextDevice !== wantedDeviceId
    enabled = nextEnabled
    currentKeyword = nextKeyword
    currentThreshold = DEFAULT_THRESHOLD
    wantedDeviceId = nextDevice
    if (!enabled) {
      stopProcess()
      state = 'stopped'
      lastError = ''
      pushStatus()
      return snapshot()
    }
    if (!isInstalled()) {
      state = 'stopped'
      pushStatus()
      return snapshot()
    }
    if (changed || !child) spawnSpotter()
    return snapshot()
  }

  /** 只在 Live 語音通話進行時暫停，通話結束立刻恢復 */
  function setPaused(nextPaused) {
    const flag = Boolean(nextPaused)
    if (paused === flag) return
    paused = flag
    if (!child) return
    try {
      child.stdin.write(JSON.stringify({ cmd: paused ? 'pause' : 'resume' }) + '\n')
      state = paused ? 'paused' : 'listening'
      pushStatus()
    } catch { /* ignore */ }
  }

  function listDevices() {
    if (!isSupported()) return Promise.resolve([])
    const studioExe = findStudioExe()
    return new Promise((resolve) => {
      const proc = spawn(studioExe, ['devices'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      let done = false
      const finish = (rows) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(rows)
      }
      const timer = setTimeout(() => { try { proc.kill() } catch { /* ignore */ }; finish([]) }, 3000)
      proc.stdout.on('data', (chunk) => { out += String(chunk) })
      proc.once('error', () => finish([]))
      proc.once('close', () => {
        for (const line of out.split(/\r?\n/)) {
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'devices') {
              const rows = (Array.isArray(msg.microphones) ? msg.microphones : [])
                .filter((m) => m?.id && m?.name)
                .map((m) => ({ id: String(m.id), name: String(m.name), virtual: false }))
              if (msg.cableId && msg.cable) {
                rows.push({ id: String(msg.cableId), name: `${msg.cable}（需開啟收音降噪）`, virtual: true })
              }
              return finish(rows)
            }
          } catch { /* ignore */ }
        }
        finish([])
      })
    })
  }

  function shutdown() {
    downloadCtrl?.abort()
    enabled = false
    stopProcess()
  }

  return { install, remove, applyConfig, setPaused, listDevices, shutdown, status: snapshot, isInstalled }
}

module.exports = { createWakeWord, buildKeywordsText, splitPinyin, DEFAULT_KEYWORD, DEFAULT_THRESHOLD }
