'use strict'

/**
 * macOS 前景視窗與使用者閒置時間觀測器（Windows 是 axondeck-probe observer）。
 *
 * - 前景 App：透過 JXA `NSWorkspace.sharedWorkspace.frontmostApplication` 取得名稱、bundle 執行檔路徑與 PID（免輔助使用權限即可讀前景 App！）。
 * - 閒置毫秒數：讀取 `ioreg -c IOHIDSystem` 的 `HIDIdleTime`（奈秒 → 毫秒）。
 */

const { execFile } = require('node:child_process')

const FRONTMOST_JXA = `
ObjC.import('AppKit');
var app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
if (app) {
  var name = ObjC.unwrap(app.localizedName) || '';
  var url = app.executableURL;
  var p = url ? ObjC.unwrap(url.path) : '';
  var pid = Number(app.processIdentifier) || 0;
  JSON.stringify({ name: name, path: p, pid: pid });
} else {
  '';
}
`

function execText(file, args, timeoutMs = 2500) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (err, stdout) => resolve(err && !stdout ? '' : String(stdout || '')))
  })
}

/**
 * 從 `ioreg -c IOHIDSystem` 解析 `HIDIdleTime` 轉毫秒（純函式）。
 * @param {string} stdout
 * @returns {number}
 */
function parseHidIdleMs(stdout) {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(String(stdout || ''))
  if (!m) return 0
  const ns = Number(m[1])
  if (!Number.isFinite(ns) || ns < 0) return 0
  return Math.round(ns / 1e6)
}

/**
 * 解析 JXA 前景 App JSON（純函式）。
 * @param {string} raw
 */
function parseFrontmost(raw) {
  const text = String(raw || '').trim()
  if (!text.startsWith('{')) return null
  try {
    const row = JSON.parse(text)
    if (!row || typeof row !== 'object') return null
    return {
      name: String(row.name || ''),
      path: String(row.path || ''),
      pid: Number(row.pid) || 0
    }
  } catch {
    return null
  }
}

function createDarwinObserver(deps = {}) {
  const onTick = deps.onTick || (() => {})
  const execFn = deps.execFn || execText
  // 每次都要另開一支 osascript，3 秒看一次就好；實際隔多久由 seconds 帶出去，時長不會少算
  const intervalMs = Number(deps.intervalMs) > 0 ? Number(deps.intervalMs) : 3000
  let lastAt = 0
  let timer = null
  let running = false
  let inFlight = false

  async function tick() {
    if (!running || inFlight) return
    inFlight = true
    try {
      const [appRaw, hidRaw] = await Promise.all([
        execFn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', FRONTMOST_JXA]),
        execFn('/usr/sbin/ioreg', ['-c', 'IOHIDSystem'])
      ])
      const front = parseFrontmost(appRaw)
      const now = Date.now()
      // 睡眠醒來會隔很久：那段不算；第一次還沒有上一次可比，算 1 秒
      const seconds = lastAt ? Math.max(1, Math.min(intervalMs * 2, now - lastAt) / 1000) : 1
      lastAt = now
      if (front && front.name) {
        onTick({
          name: front.name,
          path: front.path,
          pid: front.pid,
          idleMs: parseHidIdleMs(hidRaw),
          seconds
        })
      }
    } catch { /* 單輪略過 */ } finally {
      inFlight = false
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer)
    timer = null
    if (!running) return
    timer = setTimeout(() => {
      void tick().finally(schedule)
    }, intervalMs)
    timer.unref?.()
  }

  return {
    start() {
      if (running) return
      running = true
      lastAt = 0
      void tick().finally(schedule)
    },
    stop() {
      running = false
      if (timer) clearTimeout(timer)
      timer = null
    },
    get running() { return running }
  }
}

module.exports = {
  createDarwinObserver,
  parseHidIdleMs,
  parseFrontmost
}
