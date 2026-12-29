'use strict'

/**
 * 匯入的後半：App 剛啟動、什麼設定都還沒讀的時候，把暫存區的東西換上去。
 * 換掉的舊檔一律先收進 `transfer-old`，要反悔找得回來。做到一半斷電也沒關係，下次啟動接著做。
 */

const path = require('path')
const fs = require('../raw-fs')
const { removeTreeSync } = require('../safe-rm')

const STAGE = 'transfer-in'
const OLD = 'transfer-old'
const RESULT = 'transfer-result.json'
const LATE = 'transfer-late.json'

const stageOf = (userData) => path.join(userData, STAGE)

/** 瀏覽器的資料庫是一整個資料夾才算一份，新舊混在一起會壞掉 */
const isUnit = (dir) => /(?:leveldb|\.blob)$/.test(dir) || path.basename(path.dirname(dir)) === 'Local Extension Settings'

/** 上一份 App 剛關，背景程式可能還抓著檔案一下子 */
function rename(from, to) {
  for (let tries = 0; ; tries += 1) {
    try { return fs.renameSync(from, to) } catch (error) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || tries >= 4) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200 * (tries + 1))
    }
  }
}

function move(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  try { rename(from, to) } catch (error) {
    if (error.code !== 'EXDEV') throw error
    // 不在同一顆硬碟（文件夾搬去 D 槽）
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true })
    removeTreeSync(from)
  }
}

function replace(from, to, old) {
  const had = fs.existsSync(to)
  if (had) move(to, old)
  for (const tail of ['-wal', '-shm']) if (/\.(?:db|sqlite)$/.test(to) && fs.existsSync(to + tail)) move(to + tail, old + tail)
  try { move(from, to) } catch (error) {
    if (had && !fs.existsSync(to)) move(old, to)
    throw error
  }
}

function merge(from, to, old, failed) {
  try {
    const here = fs.statSync(to, { throwIfNoEntry: false })
    if (here?.isDirectory() && fs.lstatSync(from).isDirectory() && !isUnit(to)) {
      for (const name of fs.readdirSync(from)) merge(path.join(from, name), path.join(to, name), path.join(old, name), failed)
    } else replace(from, to, old)
  } catch (error) { failed.push({ path: to, code: error?.code || 'FAILED' }) }
}

function link(row, roots, failed) {
  const at = path.join(roots[row.root], row.path)
  const to = path.join(roots[row.to.root], row.to.path)
  try {
    if (fs.lstatSync(at, { throwIfNoEntry: false }) || !fs.existsSync(to)) return
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.symlinkSync(to, at, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) { failed.push({ path: at, code: error?.code || 'FAILED' }) }
}

/**
 * @param {{ home: string, userData: string, documents: string }} roots
 * @param {{ onlyUserData?: boolean }} [options] 預覽版不碰真的家目錄與文件
 * @returns {boolean} 這次有沒有換東西
 */
function applyPending(roots, { onlyUserData = false } = {}) {
  const stage = stageOf(roots.userData)
  if (!fs.existsSync(stage)) return false
  let ready
  // 沒有 ready.json＝上次解到一半就關掉，或只剩殘留
  try { ready = JSON.parse(fs.readFileSync(path.join(stage, 'ready.json'), 'utf8')) } catch { removeTreeSync(stage); return false }
  const old = path.join(roots.userData, OLD, new Date().toISOString().replace(/[:.]/g, '-'))
  const failed = []
  const names = onlyUserData ? ['userData'] : ['userData', 'documents', 'home']
  for (const name of names) {
    const from = path.join(stage, name)
    if (fs.existsSync(from)) merge(from, roots[name], path.join(old, name), failed)
  }
  for (const row of ready.links) if (names.includes(row.root) && names.includes(row.to.root)) link(row, roots, failed)
  const result = { at: Date.now(), from: ready.from, createdAt: ready.createdAt, files: ready.files, failed, old: fs.existsSync(old) ? old : '' }
  fs.writeFileSync(path.join(roots.userData, LATE), JSON.stringify(onlyUserData ? { cookies: ready.late.cookies, relay: ready.late.relay } : ready.late), { mode: 0o600 })
  fs.writeFileSync(path.join(roots.userData, RESULT), JSON.stringify(result))
  removeTreeSync(stage)
  return true
}

module.exports = { LATE, RESULT, applyPending, stageOf }
