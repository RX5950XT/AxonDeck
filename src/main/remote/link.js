'use strict'

/**
 * 一支手機的一條加密連線：握手、收發訊息、控制送出的量。
 *
 * 訊息（JSON）：
 * - 手機問電腦 `{ i, m, a }` → `{ i, v }` 或 `{ i, x: { code, message } }`
 * - 電腦問手機 `{ r, t, a }` → `{ r, v }` 或 `{ r, x }`
 * - 電腦通知手機 `{ e, p }`；手機通知電腦 `{ n, p }`
 * - 手機回報收到多少位元組 `{ k }`
 */

const crypto = require('crypto')
const noise = require('./noise')
const { pack, createUnpacker } = require('./codec')

/** 手機還沒說收到的，最多先送這麼多；中繼站替每條連線留的位置有限 */
const WINDOW = 512 * 1024
/** 排隊等送的超過這麼多，終端機畫面就先不送了，等清空再請手機重抓一次 */
const CROWDED = 1024 * 1024
const HANDSHAKE_MS = 15 * 1000
const MAX_CALLS = 64

/**
 * @param {{ own: { secret: Buffer, public: Buffer }, pskOf: (phone: Buffer) => { psk: Buffer, pairing: boolean } | null,
 *   write: (bytes: Buffer) => void, drop: () => void, onOpen: (link: any, info: { phone: Buffer, psk: Buffer, pairing: boolean, hello: any }) => any,
 *   onCall: (link: any, method: string, args: any[]) => Promise<any>, onNote: (link: any, name: string, payload: any) => void }} options
 */
function createLink({ own, pskOf, write, drop, onOpen, onCall, onNote }) {
  let stage = 'hello'
  let send = null
  let receive = null
  let info = null
  let running = 0
  let sent = 0
  let heard = 0
  /** @type {Buffer[]} */
  let queue = []
  let queued = 0
  /** @type {Map<string, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  const asked = new Map()
  const drains = new Set()
  const unpack = createUnpacker()
  const timer = setTimeout(() => { if (stage !== 'open') close() }, HANDSHAKE_MS)

  function pump() {
    while (queue.length && sent - heard < WINDOW) {
      const segment = /** @type {Buffer} */ (queue.shift())
      queued -= segment.length
      sent += segment.length
      write(send.encrypt(segment))
    }
    if (!queue.length) {
      for (const done of drains) done()
      drains.clear()
    }
  }

  function push(message) {
    if (stage !== 'open') return
    for (const segment of pack(message)) {
      queue.push(segment)
      queued += segment.length
    }
    pump()
  }

  async function serve({ i, m, a }) {
    if (running >= MAX_CALLS) return push({ i, x: { code: 'BUSY', message: '電腦忙不過來，等一下再試' } })
    running++
    try {
      push({ i, v: await onCall(link, m, Array.isArray(a) ? a : []) })
    } catch (error) {
      push({ i, x: { code: error?.code || 'FAILED', message: error?.userMessage || '電腦那邊沒做成，再試一次' } })
    } finally { running-- }
  }

  function take(message) {
    if (!message || typeof message !== 'object') throw new Error('BAD_MESSAGE')
    if (typeof message.k === 'number') { heard = Math.min(sent, Math.max(heard, message.k)); pump(); return }
    if (typeof message.m === 'string') { void serve(message); return }
    if (typeof message.n === 'string') { onNote(link, message.n, message.p); return }
    const waiting = asked.get(message.r)
    if (!waiting) return
    asked.delete(message.r)
    if (message.x) waiting.reject(Object.assign(new Error('PHONE_REFUSED'), { code: String(message.x.code || 'PHONE'), userMessage: String(message.x.message || '手機沒做成') }))
    else waiting.resolve(message.v)
  }

  function shake(bytes) {
    const reading = noise.answer(own, bytes)
    const found = pskOf(reading.phone)
    if (!found) throw new Error('UNKNOWN_PHONE')
    const done = reading.reply(found.psk)
    send = done.send
    receive = done.receive
    info = { phone: reading.phone, ...found }
    stage = 'proof'
    write(done.message)
  }

  /** 握手後的第一則解得開，才證明手機真的有那把密鑰（第一則握手訊息是可以被錄下來重放的） */
  function prove(message) {
    if (typeof message?.hello !== 'object') throw new Error('NO_HELLO')
    stage = 'open'
    clearTimeout(timer)
    push({ welcome: onOpen(link, { ...info, hello: message.hello }) })
  }

  function close() {
    if (stage === 'closed') return
    stage = 'closed'
    clearTimeout(timer)
    queue = []
    queued = 0
    for (const waiting of asked.values()) waiting.reject(Object.assign(new Error('PHONE_GONE'), { code: 'PHONE_GONE', userMessage: '手機斷線了' }))
    asked.clear()
    drop()
  }

  const link = {
    feed(bytes) {
      try {
        if (stage === 'closed') return
        if (stage === 'hello') { shake(bytes); return }
        const message = unpack(receive.decrypt(bytes))
        if (message === undefined) return
        if (stage === 'proof') prove(message)
        else take(message)
      } catch (error) {
        console.warn(`[remote] 手機的連線在「${stage}」中斷：`, error?.code || error?.message)
        close()
      }
    },
    /** @param {string} name @param {any} payload */
    event: (name, payload) => push({ e: name, p: payload }),
    ask(tool, args, timeoutMs = 60000) {
      if (stage !== 'open') return Promise.reject(Object.assign(new Error('PHONE_GONE'), { code: 'PHONE_GONE', userMessage: '手機沒有連線' }))
      const r = crypto.randomUUID()
      return new Promise((resolve, reject) => {
        const late = setTimeout(() => {
          asked.delete(r)
          reject(Object.assign(new Error('PHONE_TIMEOUT'), { code: 'PHONE_TIMEOUT', userMessage: '手機太久沒有回應' }))
        }, timeoutMs)
        const settle = (done) => (value) => { clearTimeout(late); done(value) }
        asked.set(r, { resolve: settle(resolve), reject: settle(reject) })
        push({ r, t: tool, a: args })
      })
    },
    crowded: () => queued > CROWDED,
    whenDrained: (done) => { drains.add(done) },
    close,
    get open() { return stage === 'open' }
  }
  return link
}

module.exports = { createLink }
