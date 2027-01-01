'use strict'

/**
 * AxonDeck — 系統監控服務門面。
 *
 * renderer 拿不到任何路徑、指令或 SQL：它只能送「開始／停止」「換取樣間隔」「結束這個 pid」，
 * 其餘（PowerShell 腳本、nvidia-smi 參數、taskkill 參數、測速目錄）全部固定在這一層。
 *
 * 常駐的三顆（probe、nvidia-smi、感測器）與磁碟掃描那顆都要記得收。
 * `before-quit` 少收一顆就會留在工作管理員裡。
 */

const os = require('os')
const { spawn } = require('child_process')
const { createSampler, INTERVALS } = require('./sampler')
const { createGpuFeed } = require('./gpu')
const { runDiskBench, cancelDiskBench, clampSizeMb } = require('./bench')
const { createSensorBridge, PAWNIO_URL } = require('./sensors')
const { createLinuxSensorBridge } = require('./sensors-linux')
const linuxLogin = require('./linux-login')
const { createStressRunner } = require('./stress')
const { createFanEngine } = require('./fans')
const { createOcEngine } = require('./oc')
const { createLinuxOcEngine } = require('./oc-linux')
const pawnio = require('./pawnio')
const metrics = require('./metrics')
const { createProcessIcons } = require('./process-icons')
const { processNetworkRate } = require('./process-network')
const { annotate, blockReason, withDescendants } = require('./process-rules')
const { createDiskTree } = require('./disktree')
const { resolveProbeExe } = require('../native-probe')
const { fail: killError } = require('../user-error')

const INTERVAL_KEYS = Object.freeze(Object.keys(INTERVALS))
const KILL_TIMEOUT_MS = 10_000
// UAC 視窗要等使用者按，給寬一點
const ELEVATED_KILL_TIMEOUT_MS = 120_000
const UAC_CANCELLED = 1223
const MAX_KILL_PIDS = 256
/** 一次最多問幾個 pid 的來歷 */
const MAX_INFO_PIDS = 600
/** 離開系統監控頁且未開風扇／超頻時，多久後自動收掉 .NET 感測器 sidecar */
const SENSOR_IDLE_STOP_MS = 2 * 60 * 1000

/** @param {unknown} input 一個 pid 或 pid 陣列（IPC 邊界，當不可信） @returns {number[]} */
function validateKillPids(input) {
  const list = Array.isArray(input) ? input : [input]
  if (list.length === 0 || list.length > MAX_KILL_PIDS) {
    throw killError('SYSMON_BAD_PID', '無效的處理程序 ID')
  }
  const pids = list.map((pid) => {
    const check = metrics.validateKillPid(pid)
    if (!check.ok) throw killError('SYSMON_BAD_PID', check.reason)
    if (check.pid === process.pid) throw killError('SYSMON_SELF', '不能從這裡結束 AxonDeck 自己')
    return check.pid
  })
  return [...new Set(pids)]
}

/** EPERM 代表程序在、只是摸不到（例如系統管理員身分跑的） */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

/**
 * 用系統管理員跑 taskkill，回傳它的 exit code；UAC 被取消回 1223。
 * args 只有驗過的整數 pid 與固定旗標，沒有使用者字串會進到這段 PowerShell。
 * @param {string[]} args
 */
function elevatedKillScript(args) {
  return `try { $p = Start-Process -FilePath 'taskkill.exe' -ArgumentList '${args.join(' ')}' `
    + `-Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode } catch { exit ${UAC_CANCELLED} }`
}

/** 跑一支指令等它結束，回 exit code；起不來或逾時丟結構化錯誤 */
function runKill(spawnFn, file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child
    try {
      // stdio 全部 ignore：留著 stdin 管線會讓子程序等一個永遠不來的 EOF（AGY 那條教訓）
      child = spawnFn(file, args, { windowsHide: true, stdio: 'ignore' })
    } catch {
      reject(killError('SYSMON_KILL_FAILED', '無法結束這個處理程序'))
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已經結束了 */ }
      reject(killError('SYSMON_KILL_TIMEOUT', '結束處理程序逾時'))
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      reject(killError('SYSMON_KILL_FAILED', '無法結束這個處理程序'))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/**
 * 沒權限的那幾個用系統管理員身分強制結束：macOS 跳系統密碼框，Linux 走 pkexec。
 * @param {Function} spawnFn
 * @param {number[]} pids 已驗證的正整數
 */
async function elevatedPosixKill(spawnFn, pids) {
  const args = ['-9', ...pids.map(String)]
  const [file, argv] = process.platform === 'darwin'
    ? ['/usr/bin/osascript', ['-e', `do shell script "/bin/kill ${args.join(' ')}" with administrator privileges`]]
    : ['pkexec', ['/bin/kill', ...args]]
  const code = await runKill(spawnFn, file, argv, ELEVATED_KILL_TIMEOUT_MS)
  if (code === 0) return
  // 輸入密碼的期間自己結束的 pid 也會讓 kill 回失敗：還活著才算
  if (pids.some(isPidAlive)) throw killError('SYSMON_KILL_CANCELLED', '結束失敗：系統管理員授權被取消或執行失敗')
}

/**
 * 每台螢幕的桌面配置。`electron` 在單元測試裡不一定 require 得到，失敗就當作沒有。
 * @returns {Array<object>}
 */
function readDisplays() {
  try {
    const { screen } = require('electron')
    const primaryId = screen.getPrimaryDisplay().id
    return screen.getAllDisplays().map((d) => ({
      id: String(d.id),
      label: d.label || '',
      width: d.size.width,
      height: d.size.height,
      refreshHz: Math.round(d.displayFrequency || 0),
      scale: d.scaleFactor,
      colorDepth: d.colorDepth,
      rotation: d.rotation,
      internal: Boolean(d.internal),
      primary: d.id === primaryId
    }))
  } catch {
    return []
  }
}

function createSysmonService(deps = {}) {
  const spawnFn = deps.spawnFn || spawn
  const sampler = createSampler(deps.samplerDeps)
  const gpu = createGpuFeed(deps.gpuDeps)
  // Linux：hwmon／thermal 免權限直讀，介面同 sidecar 橋接（測試注入 supportsWinNative 時仍走管道版）
  const useLinuxSensors = process.platform === 'linux' && deps.sensorDeps?.supportsWinNative !== true
  const sensors = useLinuxSensors
    ? createLinuxSensorBridge({ ...deps.sensorDeps, readGpuCards: () => gpu.read().cards || [] })
    : createSensorBridge(deps.sensorDeps)
  const icons = createProcessIcons(deps.iconDeps)
  const stress = createStressRunner()
  const fans = createFanEngine({ sensors })
  // Linux：cpufreq／RAPL／amdgpu／nvidia-smi 走自己的引擎（介面同 oc.js，另有 authorize）
  const oc = useLinuxSensors
    ? createLinuxOcEngine({
      sensors,
      readGpuCards: () => gpu.read().cards || [],
      sysfsRoot: deps.sensorDeps?.sysfsRoot,
      procRoot: deps.sensorDeps?.procRoot,
      ...deps.ocDeps
    })
    : createOcEngine({ sensors })
  const disks = createDiskTree({
    exe: Object.hasOwn(deps, 'diskTreeExe') ? deps.diskTreeExe : resolveProbeExe(),
    emit: (payload) => emit(payload),
    spawnFn: deps.diskTreeSpawn,
    statFn: deps.diskTreeStat
  })

  /** @type {(payload: any) => void} */
  let emit = () => {}
  let intervalKey = 'normal'
  /** 最近一筆取樣，效能調整儀表拿 CPU% 與 nvidia-smi 補 sidecar 還沒到的欄位 */
  let lastFeed = null
  /** 沒合併同名的程序清單（有 parentPid）：額度條的「資源」靠它找 App 的子程序 */
  let lastRaw = { at: 0, list: [] }
  let storeRef = null
  let viewing = false
  /** @type {NodeJS.Timeout | null} */
  let sensorIdleTimer = null
  const sensorIdleStopMs = Number.isFinite(deps.sensorIdleStopMs) ? Number(deps.sensorIdleStopMs) : SENSOR_IDLE_STOP_MS

  /** 這次進頁的時間：nvidia-smi 剛叫起來要一兩秒才有第一筆 */
  let viewedAt = 0
  const GPU_WARMUP_MS = 5000

  /** 沒人在看時 nvidia-smi 是停的，沿用最後一筆，切回來才不會先閃一下「沒有顯示卡」 */
  function readGpu() {
    const current = gpu.read()
    if (current.available || !lastFeed) return current
    return !viewing || Date.now() - viewedAt < GPU_WARMUP_MS ? lastFeed.gpu : current
  }

  function clearSensorIdleTimer() {
    if (!sensorIdleTimer) return
    clearTimeout(sensorIdleTimer)
    sensorIdleTimer = null
  }

  /** 風扇接管、超頻套用或壓力測試進行中，感測器不可閒置停止 */
  function sensorsPinned() {
    if (fans.isEnabled()) return true
    if (!useLinuxSensors) {
      const ocSt = oc.status()
      if (ocSt && ocSt.applied === true) return true
    }
    const st = stress.status()
    return Boolean(st?.cpu?.running || st?.memory?.running)
  }

  function scheduleSensorIdleStop() {
    if (useLinuxSensors || sensorIdleStopMs <= 0) return
    clearSensorIdleTimer()
    if (viewing || sensorsPinned()) return
    const st = sensors.status().state
    if (st !== 'on' && st !== 'starting') return
    sensorIdleTimer = setTimeout(() => {
      sensorIdleTimer = null
      if (viewing || sensorsPinned()) return
      Promise.resolve(sensors.stop()).catch(() => undefined)
    }, sensorIdleStopMs)
    if (typeof sensorIdleTimer.unref === 'function') sensorIdleTimer.unref()
  }

  sampler.setSampleHandler((sample) => {
    const network = sensors.read().processNetwork
    const processes = annotate((sample.processes || []).map((p) => ({
      ...p, network: processNetworkRate(network, p)
    })), { selfPid: process.pid })
    lastRaw = { at: Date.now(), list: processes }
    const data = {
      ...sample,
      processes: metrics.mergeProcesses(processes).map((p) => ({ ...p, icon: icons.read(p.exePath) })),
      processNetwork: { available: Boolean(network), t: network?.t || 0, source: 'etw' },
      gpu: readGpu(),
      // 帶上 status 是為了讓畫面能自己更新提示：裝了 PawnIO 之後 `Computer.Open()`
      // 要載一堆核心模組，第一筆讀數實測約 10 秒才到，中間得有話講
      sensors: { ...sensorStatus(), groups: sensors.read().groups },
      totalMemory: os.totalmem()
    }
    lastFeed = data
    emit({ type: 'sample', data })
  })
  sampler.setErrorHandler((error) => {
    // 這裡的訊息全是我們自己寫死的字串，沒有夾帶系統錯誤內容
    emit({ type: 'error', data: error })
  })

  /** 感測器狀態＋「核心驅動裝了沒」——按鈕要靠它決定是「安裝驅動」還是「啟用」 */
  function sensorStatus() {
    return { ...sensors.status(), pawnIoInstalled: pawnio.isInstalled() }
  }

  /**
   * 儀表用的即時讀數：sidecar 的 o 是牆與每核時脈，nvidia-smi／probe 補負載與 GPU 功耗。
   * @param {any} snap
   */
  function withOcFeed(snap) {
    const cards = lastFeed?.gpu?.cards || gpu.read().cards || []
    return {
      ...snap,
      feed: {
        cpuTotal: lastFeed?.cpu?.total ?? null,
        gpu: cards[0] || null,
        gpus: cards
      }
    }
  }

  /** @param {any} snap 同步值或 Promise（Linux 引擎） */
  function ocFeed(snap) {
    return snap && typeof snap.then === 'function' ? snap.then(withOcFeed) : withOcFeed(snap)
  }

  async function ensureLoginUnit() {
    try {
      if (process.platform !== 'linux') return
      await linuxLogin.install({
        env: process.env,
        argv: process.argv,
        execPath: process.execPath
      })
    } catch { /* 登入單元失敗不擋風扇接管 */ }
  }

  /** 靜默把感測器拉起來（見門面的 ensureSensors） */
  async function ensureSensors() {
    const result = await sensors.enable({ elevate: false })
    if (fans.isEnabled() && result.state === 'on') {
      await fans.setEnabled(true)
      await ensureLoginUnit()
    }
    return result
  }

  /** @param {unknown} key */
  function normalizeInterval(key) {
    return INTERVAL_KEYS.includes(String(key)) ? String(key) : 'normal'
  }

  return {
    /** @param {(payload: any) => void} fn */
    setEmitter(fn) { emit = typeof fn === 'function' ? fn : () => {} },

    /**
     * @param {unknown} key
     * @param {{ background?: boolean }} [opts] 開機常駐那一次：沒人在看，直接用背景間隔；
     *   頁面已經先叫起來的話不去動它（開機流程跟 renderer 進頁誰先到不一定）
     */
    start(key, opts = {}) {
      intervalKey = normalizeInterval(key)
      // nvidia-smi 的輪詢最小單位是秒，取樣 1 秒時它也給 1 秒
      // Linux 的風扇與調校引擎靠它讀顯示卡溫度，背景也要開；Windows 走感測器 sidecar，只有頁面需要
      if (!opts.background || useLinuxSensors) gpu.start(Math.max(1, Math.round(INTERVALS[intervalKey] / 1000)))
      if (opts.background) {
        if (!sampler.isRunning()) {
          sampler.start(intervalKey)
          sampler.idle()
        }
        if (typeof oc.ensureApplied === 'function') {
          oc.ensureApplied().then((res) => {
            if (res && res.applied) return ensureLoginUnit()
            return undefined
          }).catch(() => undefined)
        }
        return { running: true, intervalKey }
      }
      if (!viewing) viewedAt = Date.now()
      viewing = true
      clearSensorIdleTimer()
      if (!useLinuxSensors && storeRef?.get?.('sysmonSensors') !== false && sensors.status().state === 'off') {
        ensureSensors().catch(() => undefined)
      }
      sampler.start(intervalKey)
      // 取樣器常駐：進頁時立刻把上一筆再送一次，畫面不必等下一輪 tick。
      // gpu／sensors 各自有自己的子程序，順便用當下的讀數蓋過取樣當下那一格。
      if (lastFeed) {
        const gpuNow = gpu.read()
        const networkFresh = Boolean(sensors.read().processNetwork)
          && Date.now() - lastFeed.processNetwork.t < 5000
        lastFeed = {
          ...lastFeed,
          processes: lastFeed.processes.map((p) => ({
            ...p,
            network: networkFresh ? p.network : null,
            members: networkFresh ? p.members : p.members.map((m) => ({ ...m, network: null })),
            icon: icons.read(p.exePath)
          })),
          processNetwork: { ...lastFeed.processNetwork, available: networkFresh },
          gpu: gpuNow.available ? gpuNow : lastFeed.gpu,
          sensors: { ...sensorStatus(), groups: sensors.read().groups }
        }
        emit({ type: 'sample', data: lastFeed })
      }
      return { running: true, intervalKey }
    },

    stop() {
      viewing = false
      sampler.stop()
      gpu.stop()
      scheduleSensorIdleStop()
      return { running: false, intervalKey }
    },

    /** 離開系統監控頁／視窗看不到：取樣器留著，只放慢（見 sampler 的 IDLE_INTERVAL_MS） */
    idle() {
      viewing = false
      if (!useLinuxSensors) gpu.stop()
      sampler.idle()
      scheduleSensorIdleStop()
      return { running: sampler.isRunning(), intervalKey }
    },

    rawProcesses: () => lastRaw,

    /** 最近一次取樣（跟監控頁收到的同一份）；還沒取樣回 null */
    latest: () => lastFeed,

    status() {
      return {
        running: sampler.isRunning(),
        intervalKey,
        intervals: INTERVALS,
        logicalCores: os.cpus().length,
        totalMemory: os.totalmem(),
        hostname: os.hostname(),
        gpuFeed: gpu.read().available,
        sensors: sensorStatus()
      }
    },

    /**
     * 一次性硬體清單；取樣器還沒回報就回 null，renderer 顯示「偵測中」。
     * 桌面配置（每台螢幕的解析度／更新率／縮放）走 Electron 的 `screen`——
     * `Win32_VideoController` 只講得出主顯示器那一組。
     */
    inventory() {
      const stat = sampler.getStatic()
      if (!stat) return null
      // 健康度判定放在這裡而不是 renderer：renderer 是 ESM、載不動 CJS 的 metrics.js，
      // 複製一份判準過去就等於留了兩套會各自漂移的規則
      const smart = (stat.smart || []).map((s) => ({ ...s, health: metrics.smartHealth(s) }))
      // macOS 沒有 WMI 的 VOL 列：卷宗容量（總覽與測速選單）每次現查，外接碟插拔才會跟上
      if (process.platform === 'darwin') {
        // macOS 沒有 WMI 的 VOL／NIC 列：卷宗容量（總覽與測速選單）與網路卡每次現查，插拔外接碟、換網路才會跟上
        const volumes = require('../platform/darwin').listVolumes().map((v) => ({
          drive: v.path, label: v.label, size: v.totalBytes, free: v.freeBytes, fileSystem: v.fs, diskId: ''
        }))
        const nics = require('./darwin-probe').darwinNics(stat.hwPorts)
        return { ...stat, smart, volumes, nics, displays: readDisplays() }
      }
      return { ...stat, smart, displays: readDisplays() }
    },

    /** @param {unknown} pid */
    detail(pid) {
      const check = metrics.validateKillPid(pid)
      if (!check.ok) return Promise.resolve(null)
      return sampler.detail(check.pid)
    },

    /** 一批 pid 的指令列、說明與服務。指令列可能夾帶金鑰：只給主視窗，不進取樣資料（Axon 會讀那份）。 */
    async processInfo(pids) {
      const valid = (Array.isArray(pids) ? pids : []).filter((pid) => Number.isInteger(pid) && pid > 0).slice(0, MAX_INFO_PIDS)
      return valid.length ? (await sampler.about(valid)) || [] : []
    },

    /**
     * 結束工作。不強制＝請程式自己關（送關閉訊息，能存檔）；強制＝直接終止。
     * `tree` 才連子程序：從檔案總管開的程式全是它的子程序，預設就連坐會整桌一起關掉。
     * 強制結束時一般權限砍不掉的（系統管理員身分跑的程式），跳一次 UAC 用系統管理員再砍；
     * 合併的那組（chrome ×30）一次送進來，才不會一個 pid 跳一次 UAC。
     * @param {unknown} pidOrPids 一個 pid 或 pid 陣列
     * @param {unknown} force
     * @param {unknown} [tree]
     */
    async killProcess(pidOrPids, force, tree) {
      const asked = validateKillPids(pidOrPids)
      const forced = force === true
      const whole = forced && tree === true
      const blocked = blockReason(lastRaw.list, asked, whole, process.pid)
      if (blocked) throw killError('SYSMON_PROTECTED', blocked)
      const pids = whole && process.platform !== 'win32' ? withDescendants(lastRaw.list, asked) : asked
      const flags = forced ? ['/F', ...(whole ? ['/T'] : [])] : []
      const result = { pid: pids[0], pids, forced, elevated: false }
      if (process.platform !== 'win32') {
        const sig = forced ? 'SIGKILL' : 'SIGTERM'
        const eperm = []
        for (const pid of pids) {
          try { process.kill(pid, sig) } catch (err) {
            if (err && err.code === 'EPERM') eperm.push(pid)
            else if (err && err.code !== 'ESRCH') throw killError('SYSMON_KILL_FAILED', '無法結束這個處理程序')
          }
        }
        if (eperm.length === 0) return result
        if (!forced) throw killError('SYSMON_KILL_DENIED', '結束失敗：權限不足，可改用「強制結束」以管理員權限終止')
        await elevatedPosixKill(spawnFn, eperm)
        return { ...result, elevated: true }
      }
      const args = pids.flatMap((pid) => ['/PID', String(pid)]).concat(flags)
      const code = await runKill(spawnFn, 'taskkill.exe', args, KILL_TIMEOUT_MS)
      if (code === 0) return result
      if (!forced) {
        throw killError('SYSMON_KILL_DENIED', '結束失敗：程式沒有回應關閉要求，可以改用「強制結束」')
      }
      // /T 帶走的子程序、早就結束的 pid 都會讓 exit code 不是 0：看還活著的才需要提升權限
      // （TerminateProcess 是非同步的，剛砍的要等一下才會真的不在）
      await new Promise((r) => setTimeout(r, 300))
      const alive = pids.filter(isPidAlive)
      if (alive.length === 0) return result
      const elevatedArgs = alive.flatMap((pid) => ['/PID', String(pid)]).concat(flags)
      const elevatedCode = await runKill(spawnFn, 'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', elevatedKillScript(elevatedArgs)], ELEVATED_KILL_TIMEOUT_MS)
      if (elevatedCode === UAC_CANCELLED) {
        throw killError('SYSMON_KILL_CANCELLED', '結束失敗：系統管理員授權被取消')
      }
      if (alive.some(isPidAlive)) {
        throw killError('SYSMON_KILL_DENIED', '結束失敗：用系統管理員權限也結束不了（可能是受保護的系統處理程序）')
      }
      return { ...result, elevated: true }
    },

    /**
     * CPU 壓力測試。renderer 只送「開／關」與執行緒數，上限夾在 stress.js 裡。
     * @param {unknown} run @param {unknown} threads
     */
    cpuStress(run, threads) { return stress.cpu(run === true, threads) },

    /** 記憶體壓力測試。目標容量會被目前可用記憶體的七成夾住。 */
    memStress(run, gb) { return stress.memory(run === true, gb) },

    stressStatus: () => stress.status(),

    /**
     * @param {{ dir: string, sizeMb?: unknown }} req  dir 由 IPC 層走系統對話框取得並驗過
     */
    diskBench(req) {
      return runDiskBench(
        { dir: req?.dir, sizeMb: clampSizeMb(req?.sizeMb) },
        (progress) => emit({ type: 'benchProgress', data: progress })
      )
    },
    cancelDiskBench,

    /** 掃一顆磁碟或一個資料夾。路徑在 disktree.js 裡驗過才會真的啟動。 */
    diskTree(rootPath) { return disks.scan(rootPath) },
    diskTreeCancel() { disks.cancel(); return true },

    /**
     * 設定與路徑注入。`packaged` 決定能不能安裝「免 UAC 啟動」的排程工作
     * （開發版的執行檔在可寫目錄，註冊成提權工作等於留後門）。
     * @param {{ store?: any, userDataPath?: string, packaged?: boolean }} options
     */
    configure(options = {}) {
      storeRef = options.store || null
      sensors.configure({
        userDataPath: options.userDataPath,
        packaged: options.packaged,
        // sidecar 死掉時僅在有人看頁或風扇／超頻接管中才自動重拉
        onLost: () => {
          if (viewing || sensorsPinned()) ensureSensors().catch(() => undefined)
        }
      })
      fans.configure({ store: options.store })
      oc.configure({ store: options.store })
    },

    /** 提權感測器（CPU／主機板／硬碟溫度、風扇、電壓） */
    enableSensors: () => sensors.enable({ elevate: true }).then(async () => {
      // 感測器一上線就把風扇接管接回去——使用者上次開著的設定不該因為重開 App 就失效
      if (fans.isEnabled()) await fans.setEnabled(true)
      return sensorStatus()
    }),
    sensorStatus,

    // ---- 風扇控制 ----
    /**
     * 開機自啟動時的接管：`fanControl.enabled` 為真才會去拉感測器 sidecar。
     * **不必開系統監控頁**——風扇要在使用者還沒點任何東西之前就歸我們管。
     */
    /**
     * 開機預設把感測器靜默拉起來（有排程工作就不跳 UAC、也沒有主控台視窗）。
     * `sysmonSensors === false` 才略過。sidecar 中途死掉時 `onLost` 也走這條，
     * 所以風扇接管要在這裡接回去。
     */
    ensureSensors,
    async ensureFanControl() {
      if (!fans.isEnabled()) return { enabled: false, started: false }
      const result = await sensors.enable({ elevate: false })
      if (result.state !== 'on') return { enabled: true, started: false, state: result.state }
      await fans.setEnabled(true)
      await ensureLoginUnit()
      return { enabled: true, started: true }
    },

    fanList: () => fans.list(),
    /** @param {unknown} on */
    fanEnable(on) {
      if (on === true) clearSensorIdleTimer()
      if (on === true && sensors.status().state !== 'on') {
        // 感測器沒起來就沒有通道可控；先把它拉起來（會走一次 UAC 或排程工作）
        return sensors.enable({ elevate: true }).then(async () => {
          const res = await fans.setEnabled(true)
          await ensureLoginUnit()
          return res
        })
      }
      const res = fans.setEnabled(on === true)
      if (on === true) {
        return Promise.resolve(res).then(async (value) => {
          await ensureLoginUnit()
          return value
        })
      }
      return Promise.resolve(res).then((value) => {
        if (!viewing) scheduleSensorIdleStop()
        return value
      })
    },
    /** @param {unknown} id @param {any} patch */
    fanSetChannel: (id, patch) => fans.setChannel(id, patch),
    /** @param {unknown} id */
    fanIdentify: (id) => fans.identify(id),
    fanResetAll: () => fans.resetAll(),
    fanTaskStatus: () => sensors.taskStatus(),
    fanTaskInstall: () => sensors.taskInstall(),

    // Linux 引擎是 async（讀 sysfs）；Windows 照舊同步回傳
    ocStatus: () => ocFeed(oc.status()),
    ocSetDraft: (patch) => ocFeed(oc.setDraft(patch)),
    /** @param {{ confirmed?: boolean }} [opts] 只有 Linux 看 confirmed（有風險的變更二次確認） */
    ocApply: (opts) => {
      clearSensorIdleTimer()
      return Promise.resolve(ocFeed(useLinuxSensors ? oc.apply({ confirmed: opts?.confirmed === true }) : oc.apply())).then((st) => {
        if (st && st.applied) ensureLoginUnit()
        return st
      })
    },
    ocReset: () => Promise.resolve(ocFeed(oc.reset())).then((st) => {
      if (!viewing) scheduleSensorIdleStop()
      return st
    }),
    /** Linux：一次性 pkexec 授權（安裝 udev 規則）；Windows 沒有這一步 */
    async ocAuthorize() {
      if (!useLinuxSensors || typeof oc.authorize !== 'function') {
        const err = new Error('unsupported')
        err.code = 'SYSMON_OC_UNSUPPORTED'
        err.userMessage = '這個平台不需要授權效能調整。'
        throw err
      }
      const result = await oc.authorize()
      return { ...result, status: withOcFeed(result.status) }
    },

    /**
     * 代裝 PawnIO 核心驅動（CPU／主機板那一整組感測器的前提）。
     * 已經在跑的 sidecar 是在「沒有驅動」的狀態下 Open 的，裝完要重開才吃得到，
     * 所以這裡順手收掉並重新啟用（會再走一次 UAC——兩個提權動作本來就分開）。
     */
    async installPawnIo() {
      const result = await pawnio.install()
      if (!result.already) {
        await sensors.stop()
        await sensors.enable({ elevate: true })
      }
      return { ...result, sensors: sensorStatus() }
    },

    /** 只開這一個固定網址；renderer 傳不進任何字串 */
    openPawnIoPage() {
      const { shell } = require('electron')
      return shell.openExternal(PAWNIO_URL).then(() => true)
    },

    /**
     * before-quit 用：常駐的三顆，外加磁碟掃描那顆。
     * **風扇與效能調整都要排在 sensors.stop() 之前**——先斷線就交不回去。
     * @returns {Promise<void>}
     */
    shutdown() {
      clearSensorIdleTimer()
      viewing = false
      oc.shutdown()
      fans.shutdown()
      sampler.stop()
      gpu.stop()
      stress.shutdown()
      disks.stop()
      cancelDiskBench()
      return Promise.resolve(sensors.stop()).catch(() => undefined)
    }
  }
}

module.exports = { createSysmonService, INTERVAL_KEYS }
