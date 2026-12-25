'use strict'

/**
 * 送滑鼠訊號的小程式（`axondeck-probe pointer`）：手勢開著時常駐一支，關掉就結束。
 * 它自己的 stdin 一斷就放開所有按鍵並結束，所以 App 被強制關掉也不會卡住滑鼠左鍵。
 */

const { spawn } = require('child_process')

const READY_TIMEOUT_MS = 5000
const STOP_TIMEOUT_MS = 1000

/**
 * @param {{ exe: string, onReal: () => void, onEscape: () => void, onExit: () => void }} options
 *   onReal＝使用者碰了真的滑鼠；onExit＝不是我們叫它停、它自己掛了
 * @returns {Promise<{ send: (line: string) => void, stop: () => Promise<void> }>}
 */
function startPointer({ exe, onReal, onEscape, onExit }) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['pointer'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    let ready = false
    let stopping = false
    let buffer = ''
    const timer = setTimeout(() => { stopping = true; child.kill(); reject(new Error('pointer: no READY')) }, READY_TIMEOUT_MS)

    function stop() {
      stopping = true
      if (child.exitCode !== null) return Promise.resolve()
      return new Promise((done) => {
        const force = setTimeout(() => { child.kill(); done() }, STOP_TIMEOUT_MS)
        child.once('exit', () => { clearTimeout(force); done() })
        child.stdin.end()
      })
    }

    const HANDLERS = {
      READY: () => {
        ready = true
        clearTimeout(timer)
        resolve({ send: (line) => { if (child.stdin.writable) child.stdin.write(`${line}\n`) }, stop })
      },
      M: onReal,
      E: onEscape
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) HANDLERS[line.trim()]?.()
    })
    const ended = (error) => {
      clearTimeout(timer)
      if (!ready) reject(error instanceof Error ? error : new Error(`pointer exit ${error}`))
      else if (!stopping) onExit()
      stopping = true
    }
    child.on('error', ended)
    child.on('exit', ended)
    // 對方剛好結束時寫進去會丟 EPIPE；結束本身由 exit 處理
    child.stdin.on('error', () => {})
  })
}

module.exports = { startPointer }
