'use strict'

/**
 * 使用者離開電腦（鎖定螢幕或睡眠）：鏡頭該關、不該再動滑鼠。
 * Electron 的 lock-screen 只有 Windows 與 macOS 會發；Linux 改聽 systemd-logind 的 LockedHint（GNOME、KDE 鎖定時都會改它）。
 */

const { spawn } = require('child_process')
const { isLinux } = require('./index')

/** `gdbus monitor` 印的一行 → 鎖上了沒；不是在講這件事回 null */
function lockedHint(line) {
  const found = /'LockedHint': <(true|false)>/.exec(line)
  return found ? found[1] === 'true' : null
}

/** 沒有 gdbus 或 logind 的系統就收不到，照樣能用 @returns {() => void} 不聽了 */
function watchLinuxLock(onLocked) {
  const child = spawn('gdbus', ['monitor', '--system', '--dest', 'org.freedesktop.login1'], { stdio: ['ignore', 'pipe', 'ignore'] })
  child.on('error', (error) => console.warn('[away] gdbus:', error?.code || error))
  let rest = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop().slice(-4096)
    for (const line of lines) {
      const locked = lockedHint(line)
      if (locked !== null) onLocked(locked)
    }
  })
  const stop = () => child.kill()
  process.once('exit', stop)
  return () => {
    process.removeListener('exit', stop)
    stop()
  }
}

/** @param {(away: boolean) => void} onChange 只在真的變了才叫 @returns {() => void} 不聽了 */
function watchAway(onChange) {
  const { powerMonitor } = require('electron')
  // 分開記：先鎖定再睡眠的話，醒來時還停在鎖定畫面，鏡頭不能先開
  let state = { asleep: false, locked: false }
  const set = (patch) => {
    const before = state.asleep || state.locked
    state = { ...state, ...patch }
    const now = state.asleep || state.locked
    if (now !== before) onChange(now)
  }
  const events = [['suspend', { asleep: true }], ['resume', { asleep: false }], ['lock-screen', { locked: true }], ['unlock-screen', { locked: false }]]
    .map(([name, patch]) => [name, () => set(patch)])
  for (const [name, listener] of events) powerMonitor.on(name, listener)
  const unwatch = isLinux ? watchLinuxLock((locked) => set({ locked })) : () => {}
  return () => {
    unwatch()
    for (const [name, listener] of events) powerMonitor.removeListener(name, listener)
  }
}

module.exports = { watchAway }
