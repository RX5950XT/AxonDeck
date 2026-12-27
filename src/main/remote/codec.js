'use strict'

/**
 * 加密通道裡的一則訊息：JSON（太長就壓縮），切成好幾段再各自加密。
 * 段＝旗標（1 位元組）＋內容。手機那份是 `Codec.kt`。
 */

const zlib = require('zlib')

const MORE = 1
const PACKED = 2
const CHUNK = 48 * 1024
const PACK_OVER = 512
/** 一則完整訊息的上限：手機傳來的檔案是分段送的，不會有更大的 */
const MAX_WHOLE = 24 * 1024 * 1024

const fromBytes = (value) => ({ $b64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') })
/** 圖片這類位元組改用 base64 帶過去；Buffer 自己的 toJSON 會先跑，所以要看原本的欄位 */
function replacer(key, value) {
  const raw = this[key]
  return ArrayBuffer.isView(raw) ? fromBytes(raw) : value
}

/** @param {any} message @returns {Buffer[]} */
function pack(message) {
  const plain = Buffer.from(JSON.stringify(message, replacer))
  const packed = plain.length > PACK_OVER
  const body = packed ? zlib.deflateRawSync(plain, { level: 4 }) : plain
  const out = []
  for (let at = 0; at < body.length; at += CHUNK) {
    const last = at + CHUNK >= body.length
    out.push(Buffer.concat([Buffer.from([(last ? 0 : MORE) | (packed ? PACKED : 0)]), body.subarray(at, at + CHUNK)]))
  }
  return out
}

/** 一段一段餵進來，湊齊了才回整則 */
function createUnpacker() {
  let parts = []
  let size = 0
  return (segment) => {
    if (!segment.length) throw new Error('EMPTY_SEGMENT')
    size += segment.length - 1
    if (size > MAX_WHOLE) throw new Error('TOO_BIG')
    parts.push(segment.subarray(1))
    if (segment[0] & MORE) return undefined
    const body = Buffer.concat(parts)
    parts = []
    size = 0
    const plain = segment[0] & PACKED ? zlib.inflateRawSync(body, { maxOutputLength: MAX_WHOLE }) : body
    return JSON.parse(plain.toString('utf8'))
  }
}

module.exports = { pack, createUnpacker }
