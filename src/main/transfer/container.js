'use strict'

/**
 * 備份檔的外殼：壓縮（zstd）後切成 1 MB 一塊，每塊各自用 AES-256-GCM 加密，金鑰由使用者的密碼算出（scrypt）。
 *
 * 檔頭：`AXONDECK-BACKUP 1\n`＋鹽 16＋隨機前綴 7。每塊：長度 4＋密文＋驗證碼 16。
 * 第幾塊、是不是最後一塊都算進驗證裡：搬動、重複、截斷都會被發現（STREAM 做法）。
 */

const crypto = require('crypto')
const zlib = require('zlib')
const { Transform } = require('stream')
const { fail } = require('../user-error')

const MAGIC = Buffer.from('AXONDECK-BACKUP 1\n')
const HEAD_BYTES = MAGIC.length + 16 + 7
const CHUNK = 1024 * 1024
const TAG = 16
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const MIN_PASSWORD = 8

const badPassword = () => fail('BAD_PASSWORD', '密碼不對')
const damaged = () => fail('DAMAGED', '這個檔案不完整或壞掉了')

const keyOf = (password, salt) => new Promise((resolve, reject) => {
  crypto.scrypt(String(password).normalize('NFC'), salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key)))
})

function nonceOf(prefix, index, last) {
  const nonce = Buffer.alloc(12)
  prefix.copy(nonce)
  nonce.writeUInt32BE(index, 7)
  nonce[11] = last ? 1 : 0
  return nonce
}

/** 把進來的資料湊成固定大小；最後一塊（可能是空的）另外交給 `last` */
function chunker(size, each) {
  let held = Buffer.alloc(0)
  return new Transform({
    transform(data, _encoding, done) {
      held = held.length ? Buffer.concat([held, data]) : data
      // 留一塊在手上：要等到結束才知道它是不是最後一塊
      while (held.length > size) {
        this.push(each(held.subarray(0, size), false))
        held = held.subarray(size)
      }
      done()
    },
    flush(done) { this.push(each(held, true)); done() }
  })
}

/** @returns {Promise<{ head: Buffer, streams: import('stream').Transform[] }>} 先寫檔頭，再把內容依序接過這幾段 */
async function createWriter(password) {
  if (String(password || '').length < MIN_PASSWORD) throw fail('SHORT_PASSWORD', `密碼至少 ${MIN_PASSWORD} 個字`)
  const salt = crypto.randomBytes(16)
  const prefix = crypto.randomBytes(7)
  const head = Buffer.concat([MAGIC, salt, prefix])
  const key = await keyOf(password, salt)
  let index = 0
  const seal = chunker(CHUNK, (plain, last) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonceOf(prefix, index++, last))
    cipher.setAAD(head)
    const body = Buffer.concat([cipher.update(plain), cipher.final()])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(body.length)
    return Buffer.concat([size, body, cipher.getAuthTag()])
  })
  const zip = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } })
  return { head, streams: [zip, seal] }
}

/** 解密：一塊的長度讀到了、整塊到齊了才解；檔案在這裡結束的那塊一定要標成最後一塊 */
function opener(key, head) {
  const prefix = head.subarray(MAGIC.length + 16)
  let held = Buffer.alloc(0)
  let index = 0
  const open = (frame, last) => {
    const body = frame.subarray(0, -TAG)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonceOf(prefix, index, last))
    decipher.setAAD(head)
    decipher.setAuthTag(frame.subarray(-TAG))
    try {
      const plain = Buffer.concat([decipher.update(body), decipher.final()])
      index += 1
      return plain
    } catch { throw index || (last && body.length === CHUNK) ? damaged() : badPassword() }
  }
  const need = () => (held.length < 4 ? Infinity : 4 + held.readUInt32BE(0) + TAG)
  return new Transform({
    transform(data, _encoding, done) {
      try {
        held = held.length ? Buffer.concat([held, data]) : data
        if (held.length >= 4 && held.readUInt32BE(0) > CHUNK) throw damaged()
        while (held.length > need()) {
          const size = need()
          this.push(open(held.subarray(4, size), false))
          held = held.subarray(size)
          if (held.length >= 4 && held.readUInt32BE(0) > CHUNK) throw damaged()
        }
        done()
      } catch (error) { done(error) }
    },
    flush(done) {
      try {
        if (held.length !== need()) throw damaged()
        this.push(open(held.subarray(4), true))
        done()
      } catch (error) { done(error) }
    }
  })
}

/** @param {Buffer} head 檔案最前面 `HEAD_BYTES` 個位元組 */
async function createReader(password, head) {
  if (head.length !== HEAD_BYTES || !head.subarray(0, MAGIC.length).equals(MAGIC)) throw fail('NOT_BACKUP', '這不是 AxonDeck 的備份檔')
  return [opener(await keyOf(password, head.subarray(MAGIC.length, MAGIC.length + 16)), head), zlib.createZstdDecompress()]
}

module.exports = { HEAD_BYTES, MIN_PASSWORD, createReader, createWriter, damaged }
