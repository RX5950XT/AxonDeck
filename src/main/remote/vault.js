'use strict'

/**
 * 手機連線的設定（`<userData>/remote.json`）：這台電腦的金鑰、中繼站、配對過的手機。
 * 金鑰與中繼站通行碼用系統的加密保護（Windows 是 DPAPI），檔案被抄走也用不了。
 */

const crypto = require('crypto')
const { createSerialStore } = require('../serial-store')
const { fail } = require('../user-error')

const { getStore, withStore } = createSerialStore('remote')
const MAX_DEVICES = 16
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)*$/i

function seal(text) {
  const { safeStorage } = require('electron')
  return safeStorage.isEncryptionAvailable() ? `s:${safeStorage.encryptString(text).toString('base64')}` : `p:${text}`
}

function unseal(value) {
  if (typeof value !== 'string') return ''
  if (value.startsWith('p:')) return value.slice(2)
  try { return require('electron').safeStorage.decryptString(Buffer.from(value.slice(2), 'base64')) } catch { return '' }
}

const secretOf = (value) => {
  const raw = Buffer.from(unseal(value), 'base64')
  return raw.length === 32 ? raw : null
}

/** 這台電腦的兩把金鑰：一把給加密通道、一把向中繼站證明房間是自己的。解不開（換了 Windows 帳號）就重做 */
function identity() {
  return withStore(async () => {
    const store = await getStore()
    let link = secretOf(store.get('linkKey'))
    let room = secretOf(store.get('roomKey'))
    if (!link || !room) {
      link = crypto.randomBytes(32)
      room = crypto.randomBytes(32)
      store.set({ linkKey: seal(link.toString('base64')), roomKey: seal(room.toString('base64')), devices: [] })
    }
    return { link, room }
  })
}

/** @returns {Promise<{ enabled: boolean, host: string, port: number, relayKey: string }>} */
async function settings() {
  const store = await getStore()
  return { enabled: store.get('enabled') === true, host: String(store.get('host') || ''), port: Number(store.get('port')) || 21130, relayKey: unseal(store.get('relayKey')) }
}

/** @param {{ enabled?: boolean, address?: string, relayKey?: string }} patch 通行碼留空＝沿用原本的 */
function configure(patch) {
  return withStore(async () => {
    const store = await getStore()
    const next = {}
    if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled
    if (typeof patch?.address === 'string') {
      const [, host, port] = patch.address.trim().match(/^(?:tcp:\/\/)?([^:/\s]+)(?::(\d{1,5}))?\/?$/) || []
      const number = Number(port || 21130)
      if (!host || !HOST_RE.test(host) || number < 1 || number > 65535) throw fail('BAD_RELAY', '中繼站位址不對，格式像 relay.example.com:21130')
      Object.assign(next, { host, port: number })
    }
    if (typeof patch?.relayKey === 'string' && patch.relayKey.trim()) {
      if (patch.relayKey.trim().length < 24 || patch.relayKey.length > 200) throw fail('BAD_RELAY_KEY', '中繼站通行碼至少要 24 個字')
      next.relayKey = seal(patch.relayKey.trim())
    }
    if (Object.keys(next).length) store.set(next)
  })
}

const clean = (value, size) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, size)

/** @returns {Promise<Array<{ id: string, key: string, psk: string, name: string, model: string, android: string, app: string, pairedAt: number, seenAt: number }>>} */
async function devices() {
  const rows = (await getStore()).get('devices')
  return Array.isArray(rows) ? rows : []
}

const update = (change) => withStore(async () => {
  const store = await getStore()
  store.set('devices', change(Array.isArray(store.get('devices')) ? store.get('devices') : []))
})

/** 同一支手機重新配對就蓋掉舊的 */
function addDevice({ key, psk, hello }) {
  const row = {
    id: crypto.randomUUID(), key: key.toString('base64'), psk: seal(psk.toString('base64')), install: clean(hello.install, 64),
    name: clean(hello.name, 60) || '手機', model: clean(hello.model, 60), android: clean(hello.android, 20), app: clean(hello.app, 20),
    pairedAt: Date.now(), seenAt: Date.now()
  }
  return update((rows) => [row, ...rows.filter((old) => old.key !== row.key && (!row.install || old.install !== row.install))].slice(0, MAX_DEVICES)).then(() => row)
}

const noteSeen = (id, hello) => update((rows) => rows.map((row) => (row.id === id
  ? { ...row, seenAt: Date.now(), ...(hello ? { android: clean(hello.android, 20), app: clean(hello.app, 20) } : {}) } : row)))
const renameDevice = (id, name) => update((rows) => rows.map((row) => (row.id === id ? { ...row, name: clean(name, 60) || row.name } : row)))
const removeDevice = (id) => update((rows) => rows.filter((row) => row.id !== id))

module.exports = { identity, settings, configure, devices, addDevice, noteSeen, renameDevice, removeDevice, secretOf }
