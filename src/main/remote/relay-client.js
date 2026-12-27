'use strict'

/**
 * 電腦連到中繼站的那條線：登記自己的房間、斷了自己重連、把每支手機的封包分開。
 * 約定跟 `native/axondeck-relay/src/wire.rs` 一致。
 */

const crypto = require('crypto')
const net = require('net')

const KIND = { hello: 1, host: 2, join: 3, ready: 4, linked: 5, waiting: 6, open: 7, data: 8, close: 9, ping: 10, pong: 11, error: 15 }
const MAX_FRAME = 65535 + 16
const PING_MS = 30 * 1000
/** 這麼久沒收到任何東西（連 PONG 都沒有）就當它斷了 */
const SILENT_MS = 75 * 1000
const CONNECT_MS = 12 * 1000
const RETRY_MIN_MS = 1000
const RETRY_MAX_MS = 60 * 1000

function frame(kind, ...parts) {
  const size = 1 + parts.reduce((sum, part) => sum + part.length, 0)
  const head = Buffer.alloc(5)
  head.writeUInt32BE(size)
  head[4] = kind
  return Buffer.concat([head, ...parts])
}

/** 把收到的位元組切回一框一框 @param {(kind: number, body: Buffer) => void} onFrame */
function createSplitter(onFrame) {
  let rest = Buffer.alloc(0)
  return (chunk) => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk
    while (rest.length >= 4) {
      const size = rest.readUInt32BE()
      if (size < 1 || size > MAX_FRAME) throw new Error('BAD_FRAME')
      if (rest.length < 4 + size) return
      const whole = rest.subarray(4, 4 + size)
      rest = rest.subarray(4 + size)
      onFrame(whole[0], whole.subarray(1))
    }
  }
}

const roomOf = (publicRaw) => crypto.createHash('sha256').update(publicRaw).digest().subarray(0, 16)

/** @param {Buffer} seed Ed25519 種子（32 位元組） */
function hostKey(seed) {
  const secret = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
  const publicRaw = crypto.createPublicKey(secret).export({ format: 'der', type: 'spki' }).subarray(-32)
  return { secret, public: publicRaw, room: roomOf(publicRaw) }
}

function register(key, relayKey, nonce) {
  const signature = crypto.sign(null, Buffer.concat([Buffer.from('axon-relay-host-v1'), nonce]), key.secret)
  const mac = crypto.createHmac('sha256', relayKey).update('axon-relay-key-v1').update(nonce).update(key.public).digest()
  return frame(KIND.host, key.public, signature, mac)
}

/**
 * @param {{ host: string, port: number, relayKey: string, key: ReturnType<typeof hostKey>,
 *   onOpen: (chan: number) => void, onData: (chan: number, bytes: Buffer) => void, onClose: (chan: number) => void,
 *   onState: (state: 'connecting' | 'ready' | 'offline' | 'denied') => void }} options
 */
function connectRelay({ host, port, relayKey, key, onOpen, onData, onClose, onState }) {
  let socket = null
  let stopped = false
  let retry = RETRY_MIN_MS
  let timer = null
  let ping = null
  let heard = 0
  const open = new Set()

  const write = (bytes) => { if (socket?.writable) socket.write(bytes) }

  function handle(kind, body) {
    heard = Date.now()
    if (kind === KIND.hello) return write(register(key, relayKey, body))
    if (kind === KIND.ready) {
      retry = RETRY_MIN_MS
      return onState('ready')
    }
    if (kind === KIND.error) {
      // 通行碼不對：重試也沒用得太勤，等久一點
      retry = RETRY_MAX_MS
      return onState('denied')
    }
    if (kind === KIND.pong) return undefined
    const chan = body.length >= 4 ? body.readUInt32BE() : -1
    if (kind === KIND.open) { open.add(chan); onOpen(chan) }
    if (kind === KIND.data && open.has(chan)) onData(chan, body.subarray(4))
    if (kind === KIND.close && open.delete(chan)) onClose(chan)
    return undefined
  }

  function lost() {
    clearInterval(ping)
    clearTimeout(timer)
    socket?.destroy()
    socket = null
    for (const chan of open) onClose(chan)
    open.clear()
    if (stopped) return
    if (retry < RETRY_MAX_MS) onState('offline')
    timer = setTimeout(connect, retry * (0.8 + Math.random() * 0.4))
    retry = Math.min(retry * 2, RETRY_MAX_MS)
  }

  function connect() {
    if (stopped) return
    onState('connecting')
    const mine = net.connect({ host, port })
    socket = mine
    heard = Date.now()
    mine.setNoDelay(true)
    const split = createSplitter(handle)
    const slow = setTimeout(() => mine.destroy(), CONNECT_MS)
    mine.once('connect', () => clearTimeout(slow))
    mine.on('data', (chunk) => {
      try { split(chunk) } catch { mine.destroy() }
    })
    mine.on('error', () => {})
    mine.once('close', () => { clearTimeout(slow); if (socket === mine) lost() })
    ping = setInterval(() => {
      if (Date.now() - heard > SILENT_MS) mine.destroy()
      else write(frame(KIND.ping))
    }, PING_MS)
  }

  connect()
  return {
    send: (chan, bytes) => { const head = Buffer.alloc(4); head.writeUInt32BE(chan); write(frame(KIND.data, head, bytes)) },
    kick: (chan) => { if (!open.delete(chan)) return; const head = Buffer.alloc(4); head.writeUInt32BE(chan); write(frame(KIND.close, head)) },
    /** 電腦剛睡醒：舊的連線多半已經死了，不等逾時直接重連 */
    refresh: () => { retry = RETRY_MIN_MS; if (socket) socket.destroy(); else { clearTimeout(timer); connect() } },
    stop: () => {
      stopped = true
      clearInterval(ping)
      clearTimeout(timer)
      open.clear()
      socket?.destroy()
      socket = null
    }
  }
}

module.exports = { KIND, MAX_FRAME, frame, createSplitter, hostKey, roomOf, connectRelay }
