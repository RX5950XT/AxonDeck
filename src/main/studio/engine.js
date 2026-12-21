'use strict'

/**
 * 看著一支 axondeck-studio 子程序：起動、一行一個 JSON 講話、當掉自動重開、好好收掉。
 * 它自己的 stdin 一斷就會結束，所以 App 就算被強制關掉也不會留孤兒。
 */

const { spawn } = require('child_process')

const RESTART_DELAYS_MS = [1000, 3000, 10_000, 30_000]
/** 活過這麼久就當作穩定了，下次當掉從頭算 */
const STABLE_MS = 60_000
const STOP_TIMEOUT_MS = 3000
const MAX_LINE = 4 * 1024 * 1024

/**
 * @param {{ name: string, exe: () => string, args: () => string[], onReady: () => void,
 *           onMessage: (message: any) => void, onExit: (willRetry: boolean) => void }} options
 */
function createEngine({ name, exe, args, onReady, onMessage, onExit }) {
  let child = null
  let wanted = false
  let failures = 0
  let timer = null

  function read(current) {
    let buffer = ''
    current.stdout.setEncoding('utf8')
    current.stdout.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > MAX_LINE) buffer = ''
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        if (current !== child) return
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.type === 'ready') onReady()
        else onMessage(message)
      }
    })
    current.stderr.setEncoding('utf8')
    current.stderr.on('data', (text) => console.warn(`[studio:${name}]`, String(text).trim().slice(0, 500)))
  }

  function launch() {
    const startedAt = Date.now()
    const current = spawn(exe(), args(), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    child = current
    let ended = false
    const finish = () => {
      if (ended) return
      ended = true
      if (current !== child) return
      child = null
      if (Date.now() - startedAt > STABLE_MS) failures = 0
      const delay = RESTART_DELAYS_MS[failures]
      failures += 1
      if (delay) timer = setTimeout(launch, delay)
      else wanted = false
      onExit(Boolean(delay))
    }
    current.on('error', finish)
    current.on('exit', finish)
    // 對方剛好結束時寫進去會丟 EPIPE；結束本身由 exit 處理
    current.stdin.on('error', () => {})
    read(current)
  }

  return {
    get running() { return wanted },
    start() {
      if (wanted) return
      wanted = true
      failures = 0
      launch()
    },
    send(command) {
      if (child?.stdin.writable) child.stdin.write(`${JSON.stringify(command)}\n`)
    },
    /** 關掉 stdin 讓它自己收尾（要先把虛擬鏡頭拿掉、關鏡頭燈），真的不走才砍 */
    stop() {
      wanted = false
      clearTimeout(timer)
      const current = child
      child = null
      if (!current || current.exitCode !== null) return Promise.resolve()
      return new Promise((resolve) => {
        const force = setTimeout(() => { current.kill(); resolve() }, STOP_TIMEOUT_MS)
        current.once('exit', () => { clearTimeout(force); resolve() })
        current.stdin.end()
      })
    }
  }
}

module.exports = { createEngine }
