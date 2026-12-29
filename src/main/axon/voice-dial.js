'use strict'

/**
 * 撥即時語音：同時撥幾條，誰先設定完成就用誰，其餘收掉；有一條失敗就馬上補撥。
 *
 * 為什麼要這樣：OpenRouter 的 `gemini-4-live` 約一半的連線剛接上就被 Google 踢掉（1007），
 * 跟我們送什麼無關（2026-12-29 實測，換四種送法都一樣）。一條一條撥、失敗再等會拖到 7～15 秒。
 * 沒送聲音的連線不計費，只會暫時押住餘額；每把金鑰每分鐘最多撥 20 次，所以要數。
 */

const { WebSocket } = require('undici')

const WIDTH = 3
const MAX_DIALS = 10
/** 一條都沒接上（金鑰錯、沒網路）就不用一直試 */
const MAX_REFUSED = 6
/** 連門都沒進去（網路晃一下、金鑰錯）隔一下再試；被踢掉的不用等 */
const REFUSED_MS = 700
const TIMEOUT_MS = 15000
const MINUTE_MS = 60 * 1000
/** 每分鐘上限 20，留兩次給別的裝置 */
const PER_MINUTE = 18
/** 剩這麼多就不再同時撥好幾條 */
const TIGHT = 6
const DENIED = new Set([1008, 4001, 4003])

/** 最近一分鐘撥過的時間 @type {number[]} */
let dialed = []

function room() {
  const now = Date.now()
  dialed = dialed.filter((at) => now - at < MINUTE_MS)
  return PER_MINUTE - dialed.length
}

const shut = (socket) => {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) return
  try { socket.close(1000, 'done') } catch { /* 已經關了 */ }
}

/**
 * @param {{ url: string, headers: Record<string, string>, race: boolean, payload: (compat: boolean) => any,
 *   onReady: (socket: WebSocket) => void, onMessage: (data: any) => void, onClose: (code: number) => void, onFail: (error: Error & { authDenied?: boolean }) => void }} options
 *   `onReady`／`onFail` 只會叫其中一個、只叫一次；接通之後的訊息與斷線才走 `onMessage`／`onClose`
 * @returns {() => void} 不撥了
 */
function dial({ url, headers, race, payload, onReady, onMessage, onClose, onFail }) {
  /** @type {Set<WebSocket>} */
  const trying = new Set()
  let count = 0
  let opened = 0
  let over = false
  let denied = false
  let refill = null

  function end() {
    over = true
    clearTimeout(timer)
    clearTimeout(refill)
    for (const socket of trying) shut(socket)
    trying.clear()
  }

  function fail(message) {
    if (over) return
    end()
    onFail(Object.assign(new Error(message), { authDenied: denied }))
  }

  const timer = setTimeout(() => fail('語音連線逾時，請檢查網路或模型設定。'), TIMEOUT_MS)

  function lost(socket, code) {
    if (over || !trying.delete(socket)) return
    denied ||= DENIED.has(code)
    if (denied) { fail('金鑰或模型權限被拒，請檢查 OpenRouter API Key（需為 Global 區域）與模型設定。'); return }
    if (opened) top()
    else if (!trying.size) refill = setTimeout(top, REFUSED_MS)
  }

  /** 補到該有的條數；次數快用完時一次只撥一條 */
  function top() {
    clearTimeout(refill)
    const free = room()
    const width = race && free > TIGHT ? WIDTH : 1
    const most = opened ? MAX_DIALS : MAX_REFUSED
    while (trying.size < width && count < most && room() > 0) open()
    if (trying.size) return
    if (count >= most) fail('連不上即時語音模型，請檢查設定 → 模型設定的網址、金鑰與模型名稱。')
    else refill = setTimeout(top, 1000)
  }

  function open() {
    count += 1
    dialed.push(Date.now())
    let compat = false
    let won = false
    const socket = new WebSocket(url, { headers })
    trying.add(socket)
    // 接上就要立刻送設定：上游只認第一句，晚了會先套用它自己的預設
    const setup = () => { try { socket.send(JSON.stringify(payload(compat))) } catch { lost(socket, 0) } }
    socket.addEventListener('open', () => { opened += 1; if (over) shut(socket); else setup() })
    socket.addEventListener('message', ({ data }) => {
      if (won) { onMessage(data); return }
      if (over) return
      let event
      try { event = JSON.parse(String(data)) } catch { return }
      if (event.type === 'session.updated') {
        won = true
        trying.delete(socket)
        end()
        onReady(socket)
      } else if (event.type === 'error' && !race) {
        // 不是 OpenRouter 的，可能不認得比較新的欄位：拿掉再送一次
        if (compat) { shut(socket); lost(socket, 0) } else { compat = true; setup() }
      } else if (event.type === 'error') {
        shut(socket)
        lost(socket, 0)
      }
    })
    socket.addEventListener('error', () => { if (!won) lost(socket, 0) })
    socket.addEventListener('close', ({ code }) => { if (won) onClose(Number(code) || 0); else lost(socket, Number(code) || 0) })
  }

  top()
  return () => { if (!over) end() }
}

module.exports = { dial }
