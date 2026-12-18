'use strict'

/**
 * 「刪不掉」的原因（Main Process）：哪個檔案、被誰抓著、還是沒有權限。
 *
 * 只在刪除**已經失敗**之後才查。Windows 由 `axondeck-probe who-locks` 找出抓著檔案／資料夾的程式
 * （含「某個程式的工作目錄在裡面」）；沒有原生檔或別的平台就照系統錯誤碼講。
 */

const path = require('path')
const { execFile } = require('./proc-broker')
const { resolveProbeExe } = require('./native-probe')
const { fail } = require('./user-error')
const fsp = require('./raw-fs').promises

/** 原生那邊自己 8 秒收工，多留一點給它寫結果 */
const TIMEOUT_MS = 12_000
const MAX_NAMES = 3
/** 操作中心的訊息上限 160 字，路徑太長就只留尾巴 */
const MAX_PATH_CHARS = 60

const text = (value) => (typeof value === 'string' ? value : '')

/**
 * @param {string} full
 * @returns {Promise<{ locks: Array<{ path: string, pid: number, name: string }>, busy: string, denied: string } | null>} 查不了回 null
 */
function whoLocks(full) {
  const exe = process.platform === 'win32' ? resolveProbeExe() : ''
  if (!exe) return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(exe, ['who-locks', full], { windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve(null)
      try {
        const raw = JSON.parse(stdout)
        const locks = (Array.isArray(raw.locks) ? raw.locks : [])
          .map((row) => ({ path: text(row?.path), pid: Number(row?.pid) || 0, name: text(row?.name) }))
        resolve({ locks, busy: text(raw.busy), denied: text(raw.denied) })
      } catch {
        resolve(null)
      }
    })
  })
}

/** 還開在裡面的 AxonDeck 終端機名稱；問不到就當沒有，交給程式名稱講 */
async function terminalsUnder(full) {
  try {
    return (await require('./terminal/service').listRunningUnder({ path: full })).map((item) => item.title)
  } catch {
    return []
  }
}

/** 給人看的位置：從被刪的那一項（`name`）開始寫 */
function labelOf(root, target, name) {
  const rel = target ? path.relative(root, target) : ''
  const label = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? path.join(name, rel) : name
  return label.length > MAX_PATH_CHARS ? `…${label.slice(-MAX_PATH_CHARS)}` : label
}

const listNames = (names) => {
  const unique = [...new Set(names)]
  return unique.slice(0, MAX_NAMES).join('、') + (unique.length > MAX_NAMES ? ` 等 ${unique.length} 個` : '')
}

/**
 * 有程式正在用才回錯誤，沒有就回 null。
 * @param {string} full
 * @param {{ locks: Array<{ path: string, pid: number, name: string }>, busy: string } | null} report
 * @param {string} name
 */
async function inUseError(full, report, name) {
  const terminals = report?.locks.length ? await terminalsUnder(full) : []
  if (terminals.length) {
    return fail('IN_USE', `刪不掉：AxonDeck 的終端機「${listNames(terminals).slice(0, 60)}」還開在裡面，關掉它再刪`)
  }
  if (report?.locks.length) {
    const own = report.locks.every((lock) => lock.pid === process.pid)
    const where = labelOf(full, report.locks[0].path, name)
    return own
      ? fail('IN_USE', `刪不掉：AxonDeck 自己正開著「${where}」，先把它從專案清單移除或關掉分頁再刪`)
      : fail('IN_USE', `刪不掉：「${where}」正被 ${listNames(report.locks.map((lock) => lock.name || `程式 ${lock.pid}`))} 使用，關掉它再刪`)
  }
  if (report?.busy) return fail('IN_USE', `刪不掉：「${labelOf(full, report.busy, name)}」正被系統服務或其他使用者的程式使用`)
  return null
}

const CODE_TEXT = {
  EROFS: '這個磁碟是唯讀的',
  ENOTEMPTY: '有程式一直在裡面產生新檔案，關掉它再刪',
  ENAMETOOLONG: '路徑太長',
  ENOSPC: '磁碟空間不足',
  EIO: '磁碟讀寫錯誤，磁碟可能有問題'
}

async function parentWritable(full) {
  try {
    await fsp.access(path.dirname(full), require('fs').constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 刪除失敗 → 講得出原因的錯誤。
 * @param {string} full 想刪的那一項（絕對路徑）
 * @param {any} error 系統丟出來的錯誤
 * @param {string} [name] 這一項在畫面上叫什麼（回收筒裡的檔名是系統取的代號）
 * @returns {Promise<Error & { code: string, userMessage?: string }>}
 */
async function deleteError(full, error, name = path.basename(full)) {
  const report = await whoLocks(full)
  const inUse = await inUseError(full, report, name)
  if (inUse) return inUse
  const where = labelOf(full, report?.denied || error?.path, name)
  const code = text(error?.code)
  if (report?.denied || (process.platform !== 'win32' && (code === 'EACCES' || code === 'EPERM' || !await parentWritable(full)))) {
    return fail('DELETE_FAILED', `刪不掉：沒有權限刪除「${where}」，需要系統管理員權限，或這個檔案不屬於你`)
  }
  if (CODE_TEXT[code]) return fail('DELETE_FAILED', `刪不掉「${where}」：${CODE_TEXT[code]}`)
  if (['EBUSY', 'EPERM', 'EACCES'].includes(code)) {
    return fail('DELETE_FAILED', report
      ? `刪不掉「${where}」：剛才被別的程式占用，現在已經放開，再刪一次`
      : `刪不掉「${where}」：被其他程式使用中，或沒有權限`)
  }
  return fail('DELETE_FAILED', `刪不掉「${where}」：系統拒絕了${/^E[A-Z]+$/.test(code) ? `（${code}）` : '，沒有說明原因'}`)
}

/** 現在就有程式抓著的話回那個錯誤，沒有回 null（丟回收筒前判斷要不要再試別的辦法） */
const whoIsUsing = async (full) => inUseError(full, await whoLocks(full), path.basename(full))

module.exports = { deleteError, whoIsUsing }
