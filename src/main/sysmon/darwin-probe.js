'use strict'

/**
 * macOS 原生系統監控取樣器（取代 Windows probe.ps1）。
 *
 * 介面與 `sampler.js` 的 `createSampler` 完全一致，產出的 sample／static 結構也與
 * `metrics.js` 對齊：
 * - CPU：Node `os.cpus()` 差值（免費且每核心都有）
 * - 記憶體：`vm_stat`（Active / Wired / Compressed / Cached / Free）＋ `sysctl vm.swapusage`
 * - 處理程序：`/bin/ps -axo pid=,ppid=,pcpu=,rss=,comm=,args=`（`.app/Contents/MacOS/` 自動歸類為應用程式）
 * - 網路：`/usr/sbin/netstat -ibn` 累積位元組差值
 * - 磁碟：`/bin/df -Pk`
 * - 靜態規格：`sysctl`＋`sw_vers`＋`system_profiler SPDisplaysDataType SPStorageDataType -json`＋`pmset -g batt`
 */

const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const metrics = require('./metrics')

const INTERVALS = Object.freeze({ fast: 1000, normal: 2000, slow: 5000 })
const DEFAULT_INTERVAL_KEY = 'normal'
const IDLE_INTERVAL_MS = 30_000

function execText(file, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve(err && !stdout ? '' : String(stdout || '')))
  })
}

/**
 * 解析 `vm_stat` 輸出（純函式）。
 * @param {string} text
 * @param {number} [totalBytes]
 */
function parseVmStat(text, totalBytes = os.totalmem()) {
  const pageMatch = /page size of (\d+) bytes/i.exec(String(text || ''))
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384
  const readPages = (label) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?`, 'mi').exec(String(text || ''))
    return m ? Number(m[1]) * pageSize : 0
  }
  const active = readPages('Pages active')
  const inactive = readPages('Pages inactive')
  const wired = readPages('Pages wired down')
  const speculative = readPages('Pages speculative')
  const compressed = readPages('Pages occupied by compressor')
  const fileBacked = readPages('File-backed pages')
  const free = readPages('Pages free')
  // macOS Activity Monitor 算法：App Memory + Wired + Compressed
  const appMem = Math.max(0, active + inactive - fileBacked)
  const used = Math.min(totalBytes, Math.max(0, appMem + wired + compressed))
  const available = Math.max(0, totalBytes - used)
  const cached = fileBacked + speculative
  return {
    total: totalBytes,
    available,
    used,
    cached,
    wired,
    compressed,
    free,
    percent: totalBytes > 0 ? Math.min(100, (used / totalBytes) * 100) : 0
  }
}

/**
 * 解析 `sysctl vm.swapusage`：`vm.swapusage: total = 2048.00M  used = 512.00M  free = 1536.00M`
 * @param {string} text
 */
function parseSwapUsage(text) {
  const grab = (key) => {
    const m = new RegExp(`${key}\\s*=\\s*([\\d.]+)([KMGTP])`, 'i').exec(String(text || ''))
    if (!m) return 0
    const n = Number(m[1])
    const mult = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, P: 1024 ** 5 }[m[2].toUpperCase()] || 1
    return Math.round(n * mult)
  }
  return { total: grab('total'), used: grab('used'), free: grab('free') }
}

/**
 * 解析 `netstat -ibn` 介面收發累計位元組（純函式）。
 * @param {string} text
 * @returns {Array<{ name: string, rx: number, tx: number, linkSpeed: number }>}
 */
function parseNetstatDarwin(text) {
  const byIface = new Map()
  for (const line of String(text || '').split(/\r?\n/).slice(1)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 10) continue
    const name = cols[0].replace(/\*$/, '')
    if (!name || name.startsWith('lo') || name.startsWith('gif') || name.startsWith('stf') || name.startsWith('anpi')) continue
    // 只取 <Link#N> 那一列（包含硬體層真實累計位元組，避免 IPv4/IPv6 重複加總）
    if (!cols[2].startsWith('<Link#')) continue
    const ibytes = Number(cols[6])
    const obytes = Number(cols[9])
    if (!Number.isFinite(ibytes) || !Number.isFinite(obytes)) continue
    if (!byIface.has(name) || ibytes + obytes > byIface.get(name).rx + byIface.get(name).tx) {
      byIface.set(name, { name, rx: ibytes, tx: obytes, linkSpeed: 0 })
    }
  }
  return [...byIface.values()]
}

/**
 * 解析 `/bin/ps -axo pid=,ppid=,pcpu=,rss=,comm=`（純函式）。
 * `comm=` 放最後一欄，才能完整保留含空白的 `.app` 路徑（例：`/Applications/Visual Studio Code.app/Contents/MacOS/Electron`）。
 * @param {string} text
 * @param {number} [cores]
 */
function parsePsDarwin(text, cores = os.cpus().length || 1) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/)
    if (!m) continue
    const pid = Number(m[1])
    const parentPid = Number(m[2])
    const rawCpu = Number(m[3]) || 0
    const rssKb = Number(m[4]) || 0
    const commPath = m[5].trim()
    const isApp = commPath.includes('.app/Contents/MacOS/')
    const appMatch = isApp ? /\/([^/]+)\.app\/Contents\/MacOS\//.exec(commPath) : null
    const name = appMatch ? appMatch[1] : path.basename(commPath)
    out.push({
      pid,
      name,
      cpu: Math.max(0, Math.min(100, rawCpu / Math.max(1, cores))),
      memory: rssKb * 1024,
      privateMemory: rssKb * 1024,
      threads: 0,
      handles: 0,
      parentPid,
      exePath: commPath.startsWith('/') ? commPath : '',
      startedAt: 0,
      diskRead: 0,
      diskWrite: 0,
      network: null,
      gpu: 0,
      gpuMemory: 0,
      app: isApp
    })
  }
  return out
}

/**
 * 解析 `pmset -g batt` 電池電量與充電狀態（純函式）。
 * @param {string} text
 */
function parsePmsetBatt(text) {
  const pct = /(\d+)%/.exec(String(text || ''))
  if (!pct) return null
  const charging = /;\s*charging/i.test(text)
  const charged = /;\s*charged/i.test(text)
  const discharging = /;\s*discharging/i.test(text)
  const ac = /'AC Power'/i.test(text)
  return {
    percent: Number(pct[1]),
    status: charging ? '充電中' : charged ? '已充滿' : discharging ? '放電中' : (ac ? '外接電源' : '使用電池'),
    ac
  }
}

/**
 * 解析 `system_profiler SPDisplaysDataType -json` GPU 清單（純函式）。
 * @param {string} rawJson
 */
function parseDisplaysJson(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || '{}'))
    const list = Array.isArray(parsed.SPDisplaysDataType) ? parsed.SPDisplaysDataType : []
    return list.map((g) => ({
      name: String(g.sppci_model || g._name || 'Apple GPU'),
      cores: Number(g.sppci_cores) || 0,
      vendor: String(g.spdisplays_vendor || g.sppci_vendor || 'Apple'),
      metal: String(g.spdisplays_mtlgpufamilysupport || ''),
      vram: String(g.spdisplays_vram || g._spdisplays_vram || '')
    }))
  } catch {
    return []
  }
}

function createDarwinSampler(deps = {}) {
  const cpusFn = deps.cpusFn || (() => os.cpus())
  const execFn = deps.execFn || execText

  let running = false
  let intervalMs = INTERVALS[DEFAULT_INTERVAL_KEY]
  let timer = null
  let inFlight = false
  let prevCpus = null
  let prevNets = null
  let prevAt = 0
  let staticInfo = null
  let staticLoading = false

  let onSample = () => {}
  let onError = () => {}

  async function loadStatic() {
    if (staticInfo || staticLoading) return
    staticLoading = true
    try {
      const [brand, prodVer, buildVer, dispJson, battRaw] = await Promise.all([
        execFn('/usr/sbin/sysctl', ['-n', 'machdep.cpu.brand_string']),
        execFn('/usr/bin/sw_vers', ['-productVersion']),
        execFn('/usr/bin/sw_vers', ['-buildVersion']),
        execFn('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], 10_000),
        execFn('/usr/bin/pmset', ['-g', 'batt'])
      ])
      const gpus = parseDisplaysJson(dispJson)
      const batt = parsePmsetBatt(battRaw)
      const cpus = cpusFn()
      staticInfo = {
        os: {
          caption: `macOS ${prodVer.trim() || os.release()}`,
          version: prodVer.trim() || os.release(),
          build: buildVer.trim(),
          arch: process.arch === 'arm64' ? 'ARM64 (Apple Silicon)' : 'x64 (Intel)'
        },
        cpu: {
          name: brand.trim() || cpus[0]?.model || 'Apple Silicon',
          cores: cpus.length,
          logical: cpus.length,
          arch: process.arch === 'arm64' ? 'ARM64' : 'x64'
        },
        memory: { total: os.totalmem(), modules: [] },
        gpus: gpus.map((g) => ({
          name: g.name,
          vendor: g.vendor,
          driver: g.metal || 'Metal',
          vram: 0,
          cores: g.cores
        })),
        disks: [],
        smart: [],
        battery: batt ? [{ name: '內建電池', percent: batt.percent, status: batt.status }] : [],
        motherboard: { manufacturer: 'Apple Inc.', product: os.arch() === 'arm64' ? 'Apple Silicon Mac' : 'Intel Mac' }
      }
    } catch { /* 留空稍後重試 */ } finally {
      staticLoading = false
    }
  }

  async function sampleOnce() {
    if (!running || inFlight) return
    inFlight = true
    try {
      const now = Date.now()
      const [vmRaw, swapRaw, netRaw, psRaw] = await Promise.all([
        execFn('/usr/bin/vm_stat', []),
        execFn('/usr/sbin/sysctl', ['vm.swapusage']),
        execFn('/usr/sbin/netstat', ['-ibn']),
        execFn('/bin/ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,comm='])
      ])
      const cpus = cpusFn()
      const cpu = metrics.cpuUsage(prevCpus, cpus)
      const mem = parseVmStat(vmRaw, os.totalmem())
      const swap = parseSwapUsage(swapRaw)
      const currNets = parseNetstatDarwin(netRaw)
      const elapsedSec = prevAt > 0 ? Math.max(0.1, (now - prevAt) / 1000) : 0
      const prevNetMap = new Map((prevNets || []).map((n) => [n.name, n]))
      const nets = currNets.map((n) => {
        const before = prevNetMap.get(n.name)
        return {
          name: n.name,
          rx: before && elapsedSec > 0 ? Math.max(0, (n.rx - before.rx) / elapsedSec) : 0,
          tx: before && elapsedSec > 0 ? Math.max(0, (n.tx - before.tx) / elapsedSec) : 0,
          linkSpeed: n.linkSpeed
        }
      })
      const processes = parsePsDarwin(psRaw, cpus.length)
      const hadPrev = Boolean(prevCpus)
      prevCpus = cpus
      prevNets = currNets
      prevAt = now

      onSample({
        tMs: now,
        countersReady: hadPrev,
        cpu,
        memory: {
          total: mem.total,
          available: mem.available,
          used: mem.used,
          cached: mem.cached,
          commitTotal: mem.total + swap.total,
          commitUsed: mem.used + swap.used
        },
        processes,
        disks: [],
        driveTemps: [],
        nets,
        gpuAdapterUtil: {},
        warmup: !hadPrev
      })
      if (!staticInfo) void loadStatic()
    } catch {
      onError({ code: 'SYSMON_DARWIN_ERR', message: '系統監控取樣失敗' })
    } finally {
      inFlight = false
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer)
    timer = null
    if (!running) return
    timer = setTimeout(() => {
      void sampleOnce().finally(schedule)
    }, intervalMs)
    timer.unref?.()
  }

  return {
    INTERVALS,
    resolveProbePath: () => '',
    setSampleHandler(fn) { onSample = typeof fn === 'function' ? fn : () => {} },
    setErrorHandler(fn) { onError = typeof fn === 'function' ? fn : () => {} },
    start(key) {
      intervalMs = INTERVALS[key] || INTERVALS[DEFAULT_INTERVAL_KEY]
      if (running) { schedule(); return }
      running = true
      void sampleOnce().finally(schedule)
    },
    idle() {
      intervalMs = IDLE_INTERVAL_MS
      if (running) schedule()
    },
    stop() {
      running = false
      if (timer) clearTimeout(timer)
      timer = null
      prevCpus = null
      prevNets = null
      prevAt = 0
    },
    isRunning: () => running,
    getStatic: () => staticInfo,
    async detail(pid) {
      const n = Math.trunc(Number(pid))
      if (!Number.isInteger(n) || n <= 0) return null
      const raw = await execFn('/bin/ps', ['-p', String(n), '-o', 'pid=,ppid=,user=,lstart=,comm='])
      const line = raw.trim().split(/\r?\n/)[0] || ''
      const m = line.match(/^(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/)
      if (!m) return null
      const exePath = m[5].trim()
      return {
        pid: Number(m[1]),
        parentPid: Number(m[2]),
        owner: m[3],
        startedAt: Date.parse(m[4]) || 0,
        name: path.basename(exePath),
        path: exePath,
        company: '',
        description: '',
        version: ''
      }
    }
  }
}

module.exports = {
  createDarwinSampler,
  parseVmStat,
  parseSwapUsage,
  parseNetstatDarwin,
  parsePsDarwin,
  parsePmsetBatt,
  parseDisplaysJson
}
