'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { createSerialStore } = require('../serial-store')
const { fail } = require('../user-error')
const { removeTreeSync } = require('../safe-rm')
const { sanitizeCalibration } = require('./gaze-map')

/**
 * 頻道、分類、收藏、排程與設定的清單（`<userData>/axon.json`）。
 * 對話內容是 Pi 寫的檔，在 `<userData>/axon/threads/<代號>/`。
 * 「主對話」（id＝daily）固定一條、不能刪；每個頻道本身就是一條獨立的持續對話＋專屬工作資料夾。
 */

const DAILY = 'daily'
const MAIN_TITLE = '主對話'
const THINKING = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
const DEFAULTS = Object.freeze({ model: '', imageModel: '', voiceModel: '', voiceName: '', thinking: 'low', overlayHotkey: '', screenGlow: true, wakeWordEnabled: false, wakeWordPhrase: 'Hey Axon', wakeWordDevice: '', remindVoice: true, gazeEnabled: false, gazeCamera: '', gazeCalibration: null, offMcp: [], offSkills: [], searchKeys: {} })
const HOTKEY_RE = /^[A-Za-z0-9+_`[\];',./=-]{0,60}$/
const MAX_TITLE = 60
const MAX_DIR_SLUG = 48
const MAX_BOOKMARKS = 500
const MAX_BOOKMARK_CHARS = 60_000
const PREVIEW_CHARS = 240

const cleanTitle = (raw) => String(raw || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE)
const names = (list) => (Array.isArray(list) ? [...new Set(list.filter((name) => typeof name === 'string' && name.length <= 200))].slice(0, 500) : [])

/** 只留英文、數字與連字號；不合規或純中文就自動產生簡短英文代號 */
function toAsciiSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_DIR_SLUG)
}

/** 決定不撞名的英文資料夾路徑（一定落在 channelsDir 裡） */
function allocateChannelDir(channelsDir, name, customDirName, existingDirs) {
  const custom = toAsciiSlug(customDirName)
  const base = custom || toAsciiSlug(name) || `ch-${crypto.randomBytes(3).toString('hex')}`
  const used = new Set(existingDirs.map((dir) => path.resolve(dir).toLowerCase()))
  let candidate = base
  let index = 2
  while (true) {
    const full = path.join(channelsDir, candidate)
    const taken = used.has(path.resolve(full).toLowerCase()) || fs.existsSync(full)
    if (!taken) return full
    candidate = `${base}-${index++}`
  }
}

/** 只收認得的欄位；畫面送來的一律不可信 */
function cleanPatch(patch, current) {
  const next = { ...current }
  if (typeof patch.model === 'string' && patch.model.length <= 300) next.model = patch.model
  if (typeof patch.imageModel === 'string' && patch.imageModel.length <= 300) next.imageModel = patch.imageModel
  if (typeof patch.voiceModel === 'string' && patch.voiceModel.length <= 300) next.voiceModel = patch.voiceModel
  if (typeof patch.voiceName === 'string' && /^[A-Za-z0-9_-]{0,48}$/.test(patch.voiceName.trim())) next.voiceName = patch.voiceName.trim()
  if (THINKING.includes(patch.thinking)) next.thinking = patch.thinking
  if (typeof patch.overlayHotkey === 'string' && HOTKEY_RE.test(patch.overlayHotkey.trim())) next.overlayHotkey = patch.overlayHotkey.trim()
  if (typeof patch.screenGlow === 'boolean') next.screenGlow = patch.screenGlow
  if (typeof patch.wakeWordEnabled === 'boolean') next.wakeWordEnabled = patch.wakeWordEnabled
  if (typeof patch.wakeWordPhrase === 'string') next.wakeWordPhrase = patch.wakeWordPhrase.trim().slice(0, 120) || 'Hey Axon'
  if (typeof patch.wakeWordDevice === 'string' && patch.wakeWordDevice.length <= 200) next.wakeWordDevice = patch.wakeWordDevice.trim()
  if (typeof patch.remindVoice === 'boolean') next.remindVoice = patch.remindVoice
  if (typeof patch.gazeEnabled === 'boolean') next.gazeEnabled = patch.gazeEnabled
  if (typeof patch.gazeCamera === 'string' && patch.gazeCamera.length <= 256) next.gazeCamera = patch.gazeCamera.trim()
  if (Object.hasOwn(patch, 'gazeCalibration')) next.gazeCalibration = patch.gazeCalibration ? sanitizeCalibration(patch.gazeCalibration) : null
  if (patch.offMcp) next.offMcp = names(patch.offMcp)
  if (patch.offSkills) next.offSkills = names(patch.offSkills)
  for (const name of ['exa', 'tavily', 'firecrawl']) {
    const key = patch.searchKeys?.[name]
    if (typeof key === 'string' && /^[\x21-\x7e]{0,200}$/.test(key.trim())) next.searchKeys = { ...next.searchKeys, [name]: key.trim() }
  }
  return next
}

/** @param {{ root: string, mainDir: string, channelsDir: string }} deps root＝`<userData>/axon` */
function createLibrary({ root, mainDir, channelsDir }) {
  const { getStore, withStore } = createSerialStore('axon')
  const sessionDir = (id) => path.join(root, 'threads', id)

  async function read() {
    const store = await getStore()
    return {
      settings: { ...DEFAULTS, ...store.get('settings') },
      categories: store.get('categories', []),
      channels: store.get('channels', []),
      bookmarks: store.get('bookmarks', []),
      schedules: store.get('schedules', [])
    }
  }

  const change = (fn) => withStore(async () => {
    const next = fn(await read())
    ;(await getStore()).set(next)
    return next
  })

  /** 對話與它做事的資料夾；沒有就建立（預設路徑都在 Documents/Axon 底下） */
  async function find(id) {
    if (id === DAILY) {
      fs.mkdirSync(mainDir, { recursive: true })
      return { id, name: MAIN_TITLE, categoryId: '', cwd: mainDir }
    }
    const { channels } = await read()
    const channel = channels.find((row) => row.id === id)
    if (!channel) throw fail('NO_THREAD', '找不到這個頻道')
    if (!fs.existsSync(channel.dir)) {
      const rel = path.relative(channelsDir, channel.dir)
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) fs.mkdirSync(channel.dir, { recursive: true })
      else throw fail('NO_FOLDER', `頻道資料夾不見了：${channel.dir}`)
    }
    return { ...channel, cwd: channel.dir }
  }

  async function createChannel({ name, categoryId = '', dirName = '', dir = '' } = {}) {
    const title = cleanTitle(name)
    if (!title) throw fail('EMPTY_NAME', '請輸入頻道名稱')
    const id = crypto.randomUUID()
    let targetDir = ''
    await change((data) => {
      const cat = data.categories.some((row) => row.id === categoryId) ? categoryId : ''
      if (dir && typeof dir === 'string' && path.isAbsolute(dir) && fs.existsSync(dir)) {
        targetDir = dir
      } else {
        targetDir = allocateChannelDir(channelsDir, title, dirName, data.channels.map((row) => row.dir))
      }
      fs.mkdirSync(targetDir, { recursive: true })
      const row = { id, name: title, categoryId: cat, dir: targetDir, at: Date.now() }
      return { ...data, channels: [...data.channels, row] }
    })
    return id
  }

  async function updateChannel(id, patch = {}) {
    if (id === DAILY) throw fail('PROTECTED', '主對話不能修改')
    await change((data) => {
      const target = data.channels.find((row) => row.id === id)
      if (!target) throw fail('NO_THREAD', '找不到這個頻道')
      const updated = { ...target }
      if (patch.name !== undefined) {
        const title = cleanTitle(patch.name)
        if (title) updated.name = title
      }
      if (patch.categoryId !== undefined) {
        updated.categoryId = data.categories.some((cat) => cat.id === patch.categoryId) ? patch.categoryId : ''
      }
      if (typeof patch.dir === 'string' && path.isAbsolute(patch.dir) && fs.existsSync(patch.dir)) {
        updated.dir = patch.dir
      }
      if (patch.beforeId !== undefined) {
        const rest = data.channels.filter((row) => row.id !== id)
        const at = patch.beforeId ? rest.findIndex((row) => row.id === patch.beforeId) : -1
        const nextChannels = at >= 0 ? [...rest.slice(0, at), updated, ...rest.slice(at)] : [...rest, updated]
        return { ...data, channels: nextChannels }
      }
      return { ...data, channels: data.channels.map((row) => (row.id === id ? updated : row)) }
    })
  }

  const touch = (id) => change((data) => ({
    ...data,
    channels: data.channels.map((row) => (row.id === id ? { ...row, at: Date.now() } : row))
  }))

  /** 只刪頻道與對話紀錄、排程；實體工作資料夾與檔案不碰 */
  async function removeChannel(id) {
    if (id === DAILY) throw fail('PROTECTED', '主對話不能刪除')
    const { channels } = await read()
    if (!channels.some((row) => row.id === id)) throw fail('NO_THREAD', '找不到這個頻道')
    await change((data) => ({
      ...data,
      channels: data.channels.filter((row) => row.id !== id),
      schedules: data.schedules.filter((row) => row.threadId !== id)
    }))
    removeTreeSync(sessionDir(id))
  }

  async function createCategory(name) {
    const title = cleanTitle(name)
    if (!title) throw fail('EMPTY_NAME', '請輸入分類名稱')
    const id = crypto.randomUUID()
    await change((data) => ({ ...data, categories: [...data.categories, { id, name: title }] }))
    return id
  }

  async function renameCategory(id, name) {
    const title = cleanTitle(name)
    if (!title) return
    await change((data) => ({
      ...data,
      categories: data.categories.map((row) => (row.id === id ? { ...row, name: title } : row))
    }))
  }

  /** 刪分類時，底下的頻道不刪，直接移回未分類 */
  async function removeCategory(id) {
    await change((data) => ({
      ...data,
      categories: data.categories.filter((row) => row.id !== id),
      channels: data.channels.map((row) => (row.categoryId === id ? { ...row, categoryId: '' } : row))
    }))
  }

  async function toggleBookmark({ threadId, itemKey, text } = {}) {
    const tid = String(threadId || '')
    const key = String(itemKey || '')
    if (!tid || !key) throw fail('BAD_BOOKMARK', '無法收藏這則回應')
    let bookmarked = false
    const next = await change((data) => {
      const exists = data.bookmarks.some((row) => row.threadId === tid && row.itemKey === key)
      if (exists) {
        bookmarked = false
        return { ...data, bookmarks: data.bookmarks.filter((row) => !(row.threadId === tid && row.itemKey === key)) }
      }
      const clean = String(text || '').trim().slice(0, MAX_BOOKMARK_CHARS)
      if (!clean) throw fail('EMPTY_BOOKMARK', '這則回應沒有可收藏的文字')
      bookmarked = true
      const preview = clean.replace(/\s+/g, ' ').slice(0, PREVIEW_CHARS)
      const entry = { id: crypto.randomUUID(), threadId: tid, itemKey: key, text: clean, preview, createdAt: Date.now() }
      return { ...data, bookmarks: [entry, ...data.bookmarks].slice(0, MAX_BOOKMARKS) }
    })
    return { bookmarked, bookmarks: next.bookmarks }
  }

  async function removeBookmark(bookmarkId) {
    const id = String(bookmarkId || '')
    const next = await change((data) => ({ ...data, bookmarks: data.bookmarks.filter((row) => row.id !== id) }))
    return { bookmarks: next.bookmarks }
  }

  const configure = (patch) => change((data) => ({ ...data, settings: cleanPatch(patch || {}, data.settings) }))

  /** @param {(rows: any[]) => any[]} fn */
  const setSchedules = (fn) => change((data) => ({ ...data, schedules: fn(data.schedules) }))

  return {
    read, find, sessionDir, touch,
    createChannel, updateChannel, removeChannel,
    createCategory, renameCategory, removeCategory,
    toggleBookmark, removeBookmark,
    configure, setSchedules
  }
}

module.exports = { DAILY, MAIN_TITLE, createLibrary, cleanTitle, toAsciiSlug }
