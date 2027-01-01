'use strict'

/**
 * macOS 原生系統監控取樣器（Windows 是 axondeck-probe sysmon）。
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
const { resolveProbeExe } = require('../native-probe')

const INTERVALS = Object.freeze({ fast: 1000, normal: 2000, slow: 5000 })
const DEFAULT_INTERVAL_KEY = 'normal'
const IDLE_INTERVAL_MS = 30_000

function execText(file, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    // 語系固定：小數點與日期的寫法會跟著系統語言變，下面的解析會認不得
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } },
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
 * 把 `axondeck-probe proc-io` 的執行緒、記憶體與讀寫量補進程序清單（純函式）。
 * 系統不給看別的帳號的程式，那些維持 `ps` 的數字。
 * @param {Array<any>} processes
 * @param {string} text
 * @param {Map<number, { read: number, write: number }>} prev 上一輪的累計量
 * @param {number} elapsedSec 0＝還沒有上一輪
 */
function mergeProcIo(processes, text, prev, elapsedSec) {
  const io = new Map()
  for (const line of String(text || '').split('\n')) {
    const [pid, threads, memory, read, write] = line.trim().split(' ').map(Number)
    if (pid > 0 && Number.isFinite(write)) io.set(pid, { threads, memory, read, write })
  }
  return {
    io,
    processes: processes.map((p) => {
      const now = io.get(p.pid)
      if (!now) return p
      const before = prev.get(p.pid)
      const rate = (key) => (before && elapsedSec > 0 ? Math.max(0, (now[key] - before[key]) / elapsedSec) : 0)
      const memory = now.memory || p.memory
      return { ...p, threads: now.threads, memory, privateMemory: memory, diskRead: rate('read'), diskWrite: rate('write') }
    })
  }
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

/**
 * `ioreg -r -d 1 -w 0 -c IOAccelerator` → 每顆 GPU 的使用率（純函式）。
 * Apple Silicon 與 Intel／AMD 的驅動都在 PerformanceStatistics 報 "Device Utilization %"，不需要 sudo。
 * @param {string} text
 * @returns {Record<string, number>}
 */
function parseIoregGpu(text) {
  const out = {}
  const hits = String(text || '').match(/"Device Utilization %"\s*=\s*(\d+)/g) || []
  hits.forEach((hit, i) => {
    const pct = Number(hit.match(/(\d+)$/)[1])
    if (Number.isFinite(pct)) out[`gpu${i}`] = Math.min(100, Math.max(0, pct))
  })
  return out
}

/**
 * `ioreg -c IOBlockStorageDriver -r -w 0 -d 2` → 每顆實體磁碟開機以來累計讀寫位元組（純函式）。
 * @param {string} text
 * @returns {Array<{ name: string, read: number, write: number }>}
 */
function parseIoregDisks(text) {
  const blocks = String(text || '').split(/\+-o IOBlockStorageDriver/).slice(1)
  const out = []
  blocks.forEach((block, i) => {
    const read = block.match(/"Bytes \(Read\)"\s*=\s*(\d+)/)
    const write = block.match(/"Bytes \(Write\)"\s*=\s*(\d+)/)
    if (!read || !write) return
    const bsd = block.match(/"BSD Name"\s*=\s*"(disk\d+)"/)
    out.push({ name: bsd ? bsd[1] : `disk${i}`, read: Number(read[1]), write: Number(write[1]) })
  })
  return out
}

/**
 * `sysctl a b c` 的 `名稱: 值` 列（這台沒有的項目 sysctl 會直接略過；純函式）。
 * @param {string} text
 * @returns {Record<string, number>}
 */
function parseSysctl(text) {
  const out = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const hit = /^([\w.]+):\s*(\d+)\s*$/.exec(line)
    if (hit) out[hit[1]] = Number(hit[2])
  }
  return out
}

const firstJson = (raw, key) => {
  try { return JSON.parse(String(raw || '{}'))[key] || [] } catch { return [] }
}

/**
 * `system_profiler SPHardwareDataType -json` → 機型與韌體（純函式）。序號不收：畫面用不到又是個資。
 * @param {string} raw
 */
function parseHardwareJson(raw) {
  const hw = firstJson(raw, 'SPHardwareDataType')[0] || {}
  return {
    name: String(hw.machine_name || ''),
    model: String(hw.machine_model || hw.model_number || ''),
    chip: String(hw.chip_type || hw.cpu_type || ''),
    firmware: String(hw.boot_rom_version || '')
  }
}

/**
 * `system_profiler SPStorageDataType -json` → 實體磁碟（同一顆碟上的多個卷宗合併；純函式）。
 * @param {string} raw
 */
function parseStorageJson(raw) {
  const byName = new Map()
  for (const vol of firstJson(raw, 'SPStorageDataType')) {
    const drive = vol?.physical_drive
    if (!drive?.device_name) continue
    const prev = byName.get(drive.device_name)
    const size = Number(vol.size_in_bytes) || 0
    if (prev) { prev.size = Math.max(prev.size, size); continue }
    byName.set(drive.device_name, {
      id: String(byName.size),
      name: String(drive.device_name),
      mediaType: String(drive.medium_type || '').toUpperCase(),
      busType: String(drive.protocol || ''),
      size
    })
  }
  return [...byName.values()]
}

/**
 * `networksetup -listallhardwareports` → 裝置名（en0）對應的介面名稱（Wi-Fi；純函式）。
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseHardwarePorts(text) {
  const out = {}
  for (const block of String(text || '').split(/\n\s*\n/)) {
    const port = /Hardware Port:\s*(.+)/.exec(block)?.[1]?.trim()
    const device = /Device:\s*(\S+)/.exec(block)?.[1]
    if (port && device) out[device] = port
  }
  return out
}

/**
 * 目前的網路卡（Windows NIC 列的形狀）：有 IPv4、非 loopback 的介面算已連線。
 * @param {Record<string, string>} hwPorts
 * @param {ReturnType<typeof os.networkInterfaces>} [ifaces]
 */
function darwinNics(hwPorts = {}, ifaces = os.networkInterfaces()) {
  const out = []
  for (const [name, addrs] of Object.entries(ifaces || {})) {
    const list = (addrs || []).filter((a) => !a.internal)
    const v4 = list.filter((a) => a.family === 'IPv4' || a.family === 4)
    if (!v4.length) continue
    const v6 = list.filter((a) => a.family === 'IPv6' || a.family === 6)
    out.push({
      connection: hwPorts[name] || name,
      name,
      mac: list[0]?.mac || '',
      status: '已連線',
      ips: v4.map((a) => a.address).join(', '),
      subnet: v4[0]?.netmask || '',
      ipv6: v6.map((a) => a.address).join(', '),
      gateway: '',
      speed: 0
    })
  }
  return out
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
  let prevDisks = null
  let prevProcIo = new Map()
  let prevAt = 0
  let staticInfo = null
  let staticLoading = false

  let onSample = () => {}
  let onError = () => {}

  async function loadStatic() {
    if (staticInfo || staticLoading) return
    staticLoading = true
    try {
      const [brand, prodVer, buildVer, dispJson, battRaw, ctlRaw, hwJson, storageJson, portsRaw] = await Promise.all([
        execFn('/usr/sbin/sysctl', ['-n', 'machdep.cpu.brand_string']),
        execFn('/usr/bin/sw_vers', ['-productVersion']),
        execFn('/usr/bin/sw_vers', ['-buildVersion']),
        execFn('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], 10_000),
        execFn('/usr/bin/pmset', ['-g', 'batt']),
        // perflevel0＝效能核心那一組（Apple Silicon）；Intel 沒有，用 hw.l2cachesize
        execFn('/usr/sbin/sysctl', ['hw.physicalcpu', 'hw.l1dcachesize', 'hw.l1icachesize', 'hw.perflevel0.l2cachesize', 'hw.l2cachesize',
          'hw.l3cachesize', 'kern.hv_support', 'kern.hv_vmm_present']),
        execFn('/usr/sbin/system_profiler', ['SPHardwareDataType', '-json'], 10_000),
        execFn('/usr/sbin/system_profiler', ['SPStorageDataType', '-json'], 10_000),
        execFn('/usr/sbin/networksetup', ['-listallhardwareports'])
      ])
      const gpus = parseDisplaysJson(dispJson)
      const batt = parsePmsetBatt(battRaw)
      const hw = parseHardwareJson(hwJson)
      const ctl = parseSysctl(ctlRaw)
      const apple = process.arch === 'arm64'
      const cores = ctl['hw.physicalcpu'] || cpusFn().length
      const cpus = cpusFn()
      const version = prodVer.trim() || os.release()
      // 欄位對齊 Windows 的 metrics.parseInventory：畫面（sysmon-page.js）只認那一套名字
      staticInfo = {
        platform: 'darwin',
        os: {
          caption: `macOS ${version}`,
          version,
          build: buildVer.trim(),
          arch: apple ? 'ARM64 (Apple Silicon)' : 'x64 (Intel)',
          languages: Intl.DateTimeFormat().resolvedOptions().locale,
          systemDrive: '/',
          bootedAt: Date.now() - os.uptime() * 1000
        },
        timeZone: { caption: Intl.DateTimeFormat().resolvedOptions().timeZone },
        system: { hostname: os.hostname(), systemType: hw.model || hw.name, vendor: 'Apple', model: hw.name, user: os.userInfo().username, hypervisor: ctl['kern.hv_vmm_present'] === 1 },
        cpus: [{
          name: brand.trim() || hw.chip || cpus[0]?.model || 'Apple Silicon',
          cores,
          enabledCores: cores,
          threads: cpus.length,
          maxClockMhz: apple ? 0 : cpus[0]?.speed || 0, // Apple Silicon 回報的是假的固定值
          arch: apple ? 'ARM64' : 'x64',
          addressWidth: 64,
          l2CacheKb: Math.round((ctl['hw.perflevel0.l2cachesize'] || ctl['hw.l2cachesize'] || 0) / 1024),
          l3CacheKb: Math.round((ctl['hw.l3cachesize'] || 0) / 1024),
          virtualization: ctl['kern.hv_support'] === 1,
          vendor: apple ? 'Apple' : 'Intel'
        }],
        caches: ctl['hw.l1dcachesize'] ? [{ level: 1, sizeKb: Math.round((ctl['hw.l1dcachesize'] + (ctl['hw.l1icachesize'] || 0)) / 1024) }] : [],
        memory: { total: os.totalmem(), modules: [] },
        gpus: gpus.map((g) => ({
          name: g.name,
          vendor: g.vendor,
          driver: g.metal || 'Metal',
          source: 'macOS IOKit',
          processor: g.cores ? `${g.cores} 核心` : '',
          vram: 0,
          cores: g.cores
        })),
        board: { vendor: 'Apple', product: hw.name || 'Mac', version: hw.model, serial: '' },
        bios: { vendor: 'Apple', version: hw.firmware },
        physicalDisks: parseStorageJson(storageJson),
        hwPorts: parseHardwarePorts(portsRaw),
        disks: [],
        smart: [],
        batteries: batt ? [{ name: '內建電池', charge: batt.percent, status: batt.ac ? 2 : 1 }] : []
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
      const probeExe = resolveProbeExe()
      const [vmRaw, swapRaw, netRaw, psRaw, gpuRaw, diskRaw, procIoRaw] = await Promise.all([
        execFn('/usr/bin/vm_stat', []),
        execFn('/usr/sbin/sysctl', ['vm.swapusage']),
        execFn('/usr/sbin/netstat', ['-ibn']),
        execFn('/bin/ps', ['-axwwo', 'pid=,ppid=,pcpu=,rss=,comm=']),
        execFn('/usr/sbin/ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']),
        execFn('/usr/sbin/ioreg', ['-c', 'IOBlockStorageDriver', '-r', '-w', '0', '-d', '2']),
        probeExe ? execFn(probeExe, ['proc-io']) : ''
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
      const { io, processes } = mergeProcIo(parsePsDarwin(psRaw, cpus.length), procIoRaw, prevProcIo, elapsedSec)
      // 磁碟只有開機以來的累計量：跟上一輪相減才是速度
      const currDisks = parseIoregDisks(diskRaw)
      const prevDiskMap = new Map((prevDisks || []).map((d) => [d.name, d]))
      const disks = currDisks.map((d) => {
        const before = prevDiskMap.get(d.name)
        const rate = (key) => (before && elapsedSec > 0 ? Math.max(0, (d[key] - before[key]) / elapsedSec) : 0)
        return { name: d.name, read: rate('read'), write: rate('write') }
      })
      if (disks.length) {
        disks.push({ name: '_Total', read: disks.reduce((n, d) => n + d.read, 0), write: disks.reduce((n, d) => n + d.write, 0) })
      }
      const hadPrev = Boolean(prevCpus)
      prevCpus = cpus
      prevNets = currNets
      prevDisks = currDisks
      prevProcIo = io
      prevAt = now

      onSample({
        tMs: now,
        countersReady: hadPrev,
        cpu,
        memory: {
          total: mem.total,
          available: mem.available,
          used: mem.used,
          cache: mem.cached,
          commitLimit: mem.total + swap.total,
          committed: mem.used + swap.used
        },
        processes,
        disks,
        driveTemps: [],
        nets,
        gpuAdapterUtil: parseIoregGpu(gpuRaw),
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
      prevDisks = null
      prevProcIo = new Map()
      prevAt = 0
    },
    isRunning: () => running,
    getStatic: () => staticInfo,
    async about(pids) {
      const raw = await execFn('/bin/ps', ['-ww', '-p', pids.join(','), '-o', 'pid=,args='])
      return raw.split(/\r?\n/).map((line) => line.trim().match(/^(\d+)\s+(.+)$/)).filter(Boolean).map((m) => ({
        pid: Number(m[1]), startedAt: 0, company: '', description: '', services: '', command: m[2].slice(0, 2000)
      }))
    },
    async detail(pid) {
      const n = Math.trunc(Number(pid))
      if (!Number.isInteger(n) || n <= 0) return null
      const raw = await execFn('/bin/ps', ['-ww', '-p', String(n), '-o', 'pid=,ppid=,user=,lstart=,comm='])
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
  mergeProcIo,
  parsePmsetBatt,
  parseDisplaysJson,
  parseIoregGpu,
  parseIoregDisks,
  parseSysctl,
  parseHardwareJson,
  parseStorageJson,
  parseHardwarePorts,
  darwinNics
}
