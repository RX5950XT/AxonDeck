'use strict'

/**
 * Noise_IKpsk2_25519_AESGCM_SHA256：手機與電腦之間的端到端加密（中繼站只看得到密文）。
 *
 * - IK：手機掃 QR 時就拿到電腦的公鑰，第一則訊息就認得出是哪支手機、也只有這台電腦解得開。
 * - psk2：每支手機各有一把 32 位元組的共用密鑰，來自 QR；就算有人偷看到公鑰也進不來。
 * - 用 AES-GCM 是因為 Electron 的加密庫沒有 ChaCha20-Poly1305。
 *
 * 照規格 https://noiseprotocol.org/noise.html 寫，手機那份是 `Noise.kt`；改任何一邊都要跑 `test-remote-noise.js`。
 */

const crypto = require('crypto')

const NAME = 'Noise_IKpsk2_25519_AESGCM_SHA256'
const PROLOGUE = Buffer.from('axondeck-link-v1')
const KEY = 32
const TAG = 16
/** 一則 Noise 訊息最長（含標籤） */
const MAX_MESSAGE = 65535
const EMPTY = Buffer.alloc(0)

const PUBLIC_DER = Buffer.from('302a300506032b656e032100', 'hex')
const PRIVATE_DER = Buffer.from('302e020100300506032b656e04220420', 'hex')
const publicKey = (raw) => crypto.createPublicKey({ key: Buffer.concat([PUBLIC_DER, raw]), format: 'der', type: 'spki' })
const privateKey = (raw) => crypto.createPrivateKey({ key: Buffer.concat([PRIVATE_DER, raw]), format: 'der', type: 'pkcs8' })

/** @param {Buffer} [secret] @returns {{ secret: Buffer, public: Buffer }} */
function keyPair(secret = crypto.randomBytes(KEY)) {
  const der = crypto.createPublicKey(privateKey(secret)).export({ format: 'der', type: 'spki' })
  return { secret, public: der.subarray(-KEY) }
}

const dh = (pair, remote) => crypto.diffieHellman({ privateKey: privateKey(pair.secret), publicKey: publicKey(remote) })
const hash = (...parts) => parts.reduce((sum, part) => sum.update(part), crypto.createHash('sha256')).digest()
const hmac = (key, ...parts) => parts.reduce((sum, part) => sum.update(part), crypto.createHmac('sha256', key)).digest()

/** @returns {Buffer[]} */
function hkdf(chaining, input, count) {
  const temp = hmac(chaining, input)
  const out = []
  for (let index = 1; index <= count; index++) out.push(hmac(temp, out.at(-1) || EMPTY, Buffer.from([index])))
  return out
}

function nonceOf(count) {
  const nonce = Buffer.alloc(12)
  nonce.writeBigUInt64BE(count, 4)
  return nonce
}

/** 一個方向的加密狀態；計數器每則加一，重送或漏掉都解不開 */
class Cipher {
  constructor(key) {
    this.key = key
    this.count = 0n
  }

  encrypt(plain, ad = EMPTY) {
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, nonceOf(this.count++))
    cipher.setAAD(ad)
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
  }

  decrypt(sealed, ad = EMPTY) {
    if (sealed.length < TAG) throw new Error('NOISE_SHORT')
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, nonceOf(this.count), { authTagLength: TAG })
    decipher.setAAD(ad)
    decipher.setAuthTag(sealed.subarray(-TAG))
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, -TAG)), decipher.final()])
    this.count++
    return plain
  }
}

/** 握手途中的雜湊與金鑰 */
class Symmetric {
  constructor(prologue) {
    this.h = Buffer.from(NAME)
    this.ck = this.h
    this.cipher = null
    this.mixHash(prologue)
  }

  mixHash(data) { this.h = hash(this.h, data) }

  mixKey(input) {
    const [ck, key] = hkdf(this.ck, input, 2)
    this.ck = ck
    this.cipher = new Cipher(key)
  }

  mixKeyAndHash(input) {
    const [ck, mix, key] = hkdf(this.ck, input, 3)
    this.ck = ck
    this.mixHash(mix)
    this.cipher = new Cipher(key)
  }

  /** psk 模式下，握手送出的臨時公鑰也要混進金鑰 */
  mixEphemeral(raw) {
    this.mixHash(raw)
    this.mixKey(raw)
  }

  seal(plain) {
    const sealed = this.cipher.encrypt(plain, this.h)
    this.mixHash(sealed)
    return sealed
  }

  open(sealed) {
    const plain = this.cipher.decrypt(sealed, this.h)
    this.mixHash(sealed)
    return plain
  }

  split() {
    const [first, second] = hkdf(this.ck, EMPTY, 2)
    return [new Cipher(first), new Cipher(second)]
  }
}

/**
 * 電腦這端（回應者）。先讀第一則，認出是哪支手機後才拿得到它的 psk 去寫第二則。
 * `extra` 只有測試用：官方測試向量的前言、臨時金鑰與附帶內容都不一樣。
 * @param {{ secret: Buffer, public: Buffer }} own
 * @param {Buffer} message @returns {{ phone: Buffer, reply: (psk: Buffer) => { message: Buffer, send: Cipher, receive: Cipher } }}
 */
function answer(own, message, extra = {}) {
  if (message.length < KEY + KEY + TAG + TAG) throw new Error('NOISE_SHAPE')
  const state = new Symmetric(extra.prologue || PROLOGUE)
  state.mixHash(own.public)
  const theirs = message.subarray(0, KEY)
  state.mixEphemeral(theirs)
  state.mixKey(dh(own, theirs))
  const phone = state.open(message.subarray(KEY, KEY + KEY + TAG))
  state.mixKey(dh(own, phone))
  state.open(message.subarray(KEY + KEY + TAG))
  return {
    phone,
    reply(psk) {
      const ephemeral = extra.ephemeral || keyPair()
      state.mixEphemeral(ephemeral.public)
      state.mixKey(dh(ephemeral, theirs))
      state.mixKey(dh(ephemeral, phone))
      state.mixKeyAndHash(psk)
      const sealed = state.seal(extra.payload || EMPTY)
      const [receive, send] = state.split()
      return { message: Buffer.concat([ephemeral.public, sealed]), send, receive }
    }
  }
}

/**
 * 手機那端（發起者）；App 用的是 Kotlin 版，這份給測試與除錯用。
 * @param {{ secret: Buffer, public: Buffer }} own @param {Buffer} remote 電腦的公鑰 @param {Buffer} psk
 */
function start(own, remote, psk, extra = {}) {
  const ephemeral = extra.ephemeral || keyPair()
  const state = new Symmetric(extra.prologue || PROLOGUE)
  state.mixHash(remote)
  state.mixEphemeral(ephemeral.public)
  state.mixKey(dh(ephemeral, remote))
  const sealedKey = state.seal(own.public)
  state.mixKey(dh(own, remote))
  const message = Buffer.concat([ephemeral.public, sealedKey, state.seal(extra.payload || EMPTY)])
  return {
    message,
    finish(reply) {
      if (reply.length < KEY + TAG) throw new Error('NOISE_SHAPE')
      const theirs = reply.subarray(0, KEY)
      state.mixEphemeral(theirs)
      state.mixKey(dh(ephemeral, theirs))
      state.mixKey(dh(own, theirs))
      state.mixKeyAndHash(psk)
      state.open(reply.subarray(KEY))
      const [send, receive] = state.split()
      return { send, receive }
    }
  }
}

module.exports = { KEY, TAG, MAX_MESSAGE, NAME, keyPair, answer, start }
