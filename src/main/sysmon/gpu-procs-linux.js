'use strict'

/**
 * Linux：每個程式用了多少 GPU 與顯示記憶體（處理程序表的 GPU／VRAM 兩欄）。
 *
 * - AMD／Intel／nouveau：核心把用量寫在 `/proc/<pid>/fdinfo/<fd>`（drm-engine-*、drm-resident-*），
 *   只讀得到自己帳號的程式。哪些 fd 開著 /dev/dri 每 10 秒找一次，中間只讀那幾個檔。
 * - NVIDIA 專屬驅動不寫 fdinfo：開一顆常駐的 `nvidia-smi pmon`，取樣停了就跟著收。
 *
 * 輸出跟 Windows probe 同樣的 G（引擎累計時間）與 V（顯示記憶體）列，差值照舊由 metrics.diffSamples 算。
 */

const fs = require('fs')
const { spawn } = require('child_process')

const RESCAN_MS = 10_000
/** 這麼久沒人來拿資料就收掉 pmon（沒人看時取樣是 30 秒一次） */
const PMON_IDLE_MS = 12_000
const PMON_RETRY_MS = 60_000
const UNIT = { KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }

/**
 * 一份 fdinfo。同一個 client 會被好幾個 fd 開著，呼叫端用 `client` 去重。
 * @param {string} text
 */
function parseFdinfo(text) {
  /** @type {Map<string, string>} */
  const f = new Map()
  for (const line of text.split('\n')) {
    const i = line.indexOf(':')
    if (line.startsWith('drm-') && i > 0) f.set(line.slice(0, i), line.slice(i + 1).trim())
  }
  const client = f.get('drm-client-id')
  if (!client) return null
  const engines = []
  let dedicated = 0
  let shared = 0
  // 新核心同一塊記憶體有 total／resident／memory 三種寫法，只能取一種，不然會重複加
  const sizes = [...f.keys()].filter((k) => !k.startsWith('drm-total-cycles'))
  const memory = ['drm-resident-', 'drm-memory-', 'drm-total-'].find((p) => sizes.some((k) => k.startsWith(p)))
  for (const [key, value] of f) {
    const [amount, unit] = value.split(/\s+/)
    if (key.startsWith('drm-engine-') && !key.startsWith('drm-engine-capacity-')) {
      engines.push({ name: key.slice(11), busy: Number(amount) / 100, total: null }) // ns → 100ns
    } else if (key.startsWith('drm-cycles-')) {
      const total = Number((f.get(`drm-total-cycles-${key.slice(11)}`) || '').split(/\s+/)[0])
      if (total > 0) engines.push({ name: key.slice(11), busy: Number(amount), total })
    } else if (memory && key.startsWith(memory) && !key.startsWith('drm-total-cycles')) {
      const bytes = (Number(amount) || 0) * (UNIT[unit] || 1)
      if (/^(vram|local)/.test(key.slice(memory.length))) dedicated += bytes
      else shared += bytes
    }
  }
  return { client, card: f.get('drm-pdev') || f.get('drm-driver') || '0', engines, dedicated, shared }
}

/** @param {{ root?: string }} [opts] */
function createFdinfoReader({ root = '/proc' } = {}) {
  let scannedAt = 0
  /** @type {Array<{ pid: number, files: string[] }>} */
  let known = []

  function scan() {
    known = []
    for (const ent of fs.readdirSync(root)) {
      if (!/^\d+$/.test(ent)) continue
      let fds
      try { fds = fs.readdirSync(`${root}/${ent}/fd`) } catch { continue /* 別的帳號或已結束 */ }
      const files = fds.filter((fd) => {
        try { return fs.readlinkSync(`${root}/${ent}/fd/${fd}`).startsWith('/dev/dri/') } catch { return false }
      }).map((fd) => `${root}/${ent}/fdinfo/${fd}`)
      if (files.length) known.push({ pid: Number(ent), files })
    }
  }

  return (now, ts100) => {
    if (now - scannedAt >= RESCAN_MS) { scannedAt = now; scan() }
    const rows = []
    for (const { pid, files } of known) {
      const seen = new Set()
      for (const file of files) {
        let info
        try { info = parseFdinfo(fs.readFileSync(file, 'utf8')) } catch { continue }
        if (!info || seen.has(`${info.card}|${info.client}`)) continue
        seen.add(`${info.card}|${info.client}`)
        const name = `pid_${pid}_luid_${info.card}_phys_0_eng_${info.client}_engtype_`
        for (const e of info.engines) rows.push(`G|${name}${e.name}|${Math.floor(e.busy)}|${e.total ?? ts100}`)
        rows.push(`V|${name}mem|${info.dedicated}|${info.shared}`)
      }
    }
    return rows
  }
}

/** pmon 的欄位隨驅動版本增減，看 `# gpu pid type sm …` 那行決定位置 */
function parsePmonLine(line, header) {
  const cells = line.trim().split(/\s+/)
  if (cells[0] === '#') return { header: cells[1] === 'gpu' ? cells.slice(1) : header, row: null }
  const at = (key) => cells[header.indexOf(key)]
  const pid = Number(at('pid'))
  if (!header.length || !(pid > 0)) return { header, row: null }
  return { header, row: { gpu: at('gpu'), pid, sm: Number(at('sm')) || 0, fb: Number(at('fb')) || 0 } }
}

/** @param {{ spawnFn?: typeof spawn }} [deps] */
function createPmonReader({ spawnFn = spawn } = {}) {
  let child = null
  let retryAt = 0
  let idleTimer = null
  let header = []
  let batch = new Map()
  /** 上一輪完整的一批；`gpu` 編號變小就是新的一輪開始 */
  let latest = new Map()
  /** pmon 給的是百分比，換成跟其他來源一樣的累計時間 */
  let busy = new Map()
  let lastTs = 0

  function stop() {
    clearTimeout(idleTimer)
    const dying = child
    child = null
    header = []
    batch = new Map(); latest = new Map(); busy = new Map()
    lastTs = 0
    dying?.kill()
  }

  function start(now) {
    let proc
    try { proc = spawnFn('nvidia-smi', ['pmon', '-s', 'um', '-d', '2'], { stdio: ['ignore', 'pipe', 'ignore'] }) }
    catch { retryAt = now + PMON_RETRY_MS; return }
    child = proc
    let buf = ''
    let lastKey = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      if (child !== proc) return
      buf += chunk
      let end
      while ((end = buf.indexOf('\n')) >= 0) {
        const parsed = parsePmonLine(buf.slice(0, end), header)
        buf = buf.slice(end + 1)
        header = parsed.header
        if (!parsed.row) continue
        const key = `${parsed.row.gpu}|${parsed.row.pid}`
        // 同一輪裡照 gpu、pid 遞增；倒退了就是下一輪
        const [g, p] = lastKey.split('|').map(Number)
        if (lastKey && (Number(parsed.row.gpu) < g || (Number(parsed.row.gpu) === g && parsed.row.pid <= p))) {
          latest = batch
          batch = new Map()
        }
        lastKey = key
        batch.set(key, parsed.row)
      }
    })
    const gone = () => {
      if (child !== proc) return
      stop()
      retryAt = Date.now() + PMON_RETRY_MS // 沒有 NVIDIA 卡、或這張卡不支援 pmon：正常路徑
    }
    proc.on('error', gone)
    proc.on('close', gone)
  }

  function read(now, ts100) {
    if (!child && now >= retryAt) start(now)
    if (!child) return []
    clearTimeout(idleTimer)
    idleTimer = setTimeout(stop, PMON_IDLE_MS)
    idleTimer.unref?.()
    const rows = []
    const dt = lastTs ? ts100 - lastTs : 0
    lastTs = ts100
    const now100 = new Map()
    for (const [key, row] of latest.size ? latest : batch) {
      const total = (busy.get(key) || 0) + dt * Math.min(100, row.sm) / 100
      now100.set(key, total)
      const name = `pid_${row.pid}_luid_nvidia${row.gpu}_phys_0_eng_0_engtype_`
      rows.push(`G|${name}sm|${Math.floor(total)}|${ts100}`, `V|${name}mem|${row.fb * UNIT.MiB}|0`)
    }
    busy = now100
    return rows
  }

  return { read, stop }
}

function createGpuProcs(deps = {}) {
  const fdinfo = createFdinfoReader(deps)
  const pmon = createPmonReader(deps)
  return {
    /** @param {number} now 毫秒 @param {number} ts100 同一輪取樣的 100ns 時間戳 */
    rows(now, ts100) {
      return [...fdinfo(now, ts100), ...pmon.read(now, ts100)]
    },
    stop: pmon.stop
  }
}

module.exports = { createGpuProcs, parseFdinfo, parsePmonLine }
