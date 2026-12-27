'use strict'

/**
 * 手機連線的加密：官方測試向量（cacophony）、配對密鑰不對要被擋、訊息被動過要解不開、切段與壓縮還原得回來。
 * 執行：node scripts/test-remote-noise.js
 */

const assert = require('assert')
const { keyPair, answer, start } = require('../src/main/remote/noise')
const { pack, createUnpacker } = require('../src/main/remote/codec')

const hex = (value) => Buffer.from(value, 'hex')

/** https://github.com/haskell-cryptography/cacophony/blob/master/vectors/cacophony.txt 的 Noise_IKpsk2_25519_AESGCM_SHA256 */
function vectors() {
  const prologue = hex('4a6f686e2047616c74')
  const psk = hex('54686973206973206d7920417573747269616e20706572737065637469766521')
  const phone = keyPair(hex('e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1'))
  const desk = keyPair(hex('4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893'))
  assert.equal(desk.public.toString('hex'), '31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62')
  const first = start(phone, desk.public, psk, {
    prologue, payload: hex('4c756477696720766f6e204d69736573'), ephemeral: keyPair(hex('893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a'))
  })
  assert.equal(first.message.toString('hex'), 'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79445a1baf339186d7867062b0dd31f5de322d370165d217939b2b7ed9e2bae7840458ea65c2ce1554e0e8077fe7334c4bd514c658fd04d97b86d216f58f59714a7e24144155045c8f36bed85a2cb0fd9af7')
  const second = answer(desk, first.message, {
    prologue, payload: hex('4d757272617920526f746862617264'), ephemeral: keyPair(hex('bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b'))
  })
  assert.deepEqual(second.phone, phone.public)
  const host = second.reply(psk)
  assert.equal(host.message.toString('hex'), '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088432fe8d675e949799d2a968211a66cc7ba2b0f4cad8eda3c2bd37eae737bbf88')
  const client = first.finish(host.message)
  assert.equal(client.send.encrypt(hex('462e20412e20486179656b')).toString('hex'), '38cbf3835c78b7802df0dd0d9640ff8575debd0cb61cfb52590da1')
  assert.equal(host.send.encrypt(hex('4361726c204d656e676572')).toString('hex'), 'ffc365ff6955fc66c5d809b31ac995f812c5770bd29f0df12f0ffd')
}

function refuses() {
  const phone = keyPair()
  const desk = keyPair()
  const psk = Buffer.alloc(32, 7)
  const good = start(phone, desk.public, psk)
  assert.throws(() => answer(keyPair(), good.message), '別台電腦不該讀得懂')
  // 沒有對的配對密鑰：電腦的回覆手機解不開，手機後面送的電腦也解不開
  assert.throws(() => good.finish(answer(desk, good.message).reply(Buffer.alloc(32, 8)).message))
  const again = start(phone, desk.public, psk)
  const host = answer(desk, again.message).reply(psk)
  const client = again.finish(host.message)
  const sealed = client.send.encrypt(Buffer.from('ls'))
  const broken = Buffer.from(sealed)
  broken[0] ^= 1
  assert.throws(() => host.receive.decrypt(broken))
  assert.equal(host.receive.decrypt(sealed).toString(), 'ls')
  assert.throws(() => host.receive.decrypt(sealed), '同一則重送要被擋')
}

function codec() {
  const unpack = createUnpacker()
  const big = { text: '中文🙂'.repeat(60000), noise: require('crypto').randomBytes(120000).toString('hex'), bytes: new Uint8Array([1, 2, 255]) }
  for (const message of [{ a: 1 }, big, { a: 2 }]) {
    const segments = pack(message)
    const results = segments.map(unpack)
    assert.ok(results.slice(0, -1).every((row) => row === undefined))
    const expected = message.bytes ? { ...message, bytes: { $b64: 'AQL/' } } : message
    assert.deepEqual(results.at(-1), expected)
  }
  assert.ok(pack(big).length > 1)
}

vectors()
refuses()
codec()
console.log('手機連線加密：通過')
