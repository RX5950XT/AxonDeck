'use strict'

/** 匯出與匯入的主程序入口：選檔、開執行緒、取消、重新啟動。清單見 catalog.js，格式見 container.js。 */

const os = require('os')
const path = require('path')
const { Worker } = require('worker_threads')
const fs = require('../raw-fs')
const { removeTreeSync } = require('../safe-rm')
const { fail } = require('../user-error')
const { pick } = require('./catalog')
const { MIN_PASSWORD } = require('./container')
const { RESULT, stageOf } = require('./apply')

const FILTERS = [{ name: 'AxonDeck 備份', extensions: ['axondeck'] }]
const MESSAGES = { ENOSPC: '硬碟空間不夠', EACCES: '這個位置不能寫，換一個資料夾', EPERM: '這個位置不能寫，換一個資料夾', EROFS: '這個位置不能寫，換一個資料夾' }

/**
 * @param {{ roots: { home: string, userData: string, documents: string }, version: string, dialog: any, shell: any, session: any,
 *   window: () => any, onProgress: (state: { done: number, total: number }) => void, restart: () => void }} deps
 */
function createTransfer({ roots, version, dialog, shell, session, window, onProgress, restart }) {
  const stage = stageOf(roots.userData)
  const resultFile = path.join(roots.userData, RESULT)
  /** 正在跑的那件事 @type {{ stop: () => Promise<void> } | null} */
  let running = null
  /** 選好的備份檔與打得開它的密碼 */
  let chosen = { file: '', password: '' }
  let exported = ''

  function work(kind, job) {
    const thread = new Worker(path.join(__dirname, 'worker.js'), { workerData: { kind, job } })
    const done = new Promise((resolve, reject) => {
      thread.on('message', ({ progress, data, error }) => {
        if (progress) return onProgress(progress)
        if (error) return reject(fail(error.code, error.userMessage || MESSAGES[error.code]))
        return resolve(data)
      })
      thread.on('error', reject)
      thread.on('exit', () => reject(fail('CANCELLED', '已取消')))
    })
    return { done, stop: async () => { await thread.terminate() } }
  }

  /** 一次只做一件大的；不管成功、失敗、取消，暫存都要收乾淨 */
  async function exclusive(kind, job, cleanup) {
    if (running) throw fail('BUSY', '上一個還沒做完')
    const task = work(kind, job)
    running = task
    try { return await task.done } catch (error) {
      await task.stop()
      cleanup(true)
      throw error
    } finally {
      running = null
      cleanup(false)
    }
  }

  const readResult = () => { try { return JSON.parse(fs.readFileSync(resultFile, 'utf8')) } catch { return null } }

  async function exportTo(ids, password) {
    if (String(password || '').length < MIN_PASSWORD) throw fail('SHORT_PASSWORD', `密碼至少 ${MIN_PASSWORD} 個字`)
    const day = new Date().toLocaleDateString('sv-SE')
    const { canceled, filePath } = await dialog.showSaveDialog(window(), { title: '匯出到', defaultPath: path.join(roots.documents, `AxonDeck ${day}.axondeck`), filters: FILTERS })
    if (canceled || !filePath) return null
    const items = pick(ids).map((item) => item.id)
    const tmpDir = fs.mkdtempSync(path.join(roots.userData, 'transfer-tmp-'))
    const late = await require('./late').collect({ session, userData: roots.userData, ids: items })
    const about = { createdAt: Date.now(), version, platform: process.platform, host: os.hostname(), roots }
    const result = await exclusive('pack', { roots, ids: items, late, about, password, file: filePath, tmpDir }, (failed) => {
      removeTreeSync(tmpDir)
      if (failed) fs.rmSync(`${filePath}.part`, { force: true })
    })
    exported = filePath
    return { name: path.basename(filePath), bytes: result.bytes, files: result.files, skipped: result.skipped }
  }

  async function choose() {
    const { canceled, filePaths } = await dialog.showOpenDialog(window(), { title: '選擇備份檔', properties: ['openFile'], filters: FILTERS })
    if (canceled || !filePaths?.[0]) return null
    chosen = { file: filePaths[0], password: '' }
    return { name: path.basename(chosen.file), bytes: fs.statSync(chosen.file).size }
  }

  async function inspect(password) {
    if (!chosen.file) throw fail('NO_FILE', '先選一個備份檔')
    const about = await work('inspect', { file: chosen.file, password: String(password || '') }).done
    chosen = { ...chosen, password: String(password) }
    return about
  }

  async function importFrom(ids) {
    if (!chosen.password) throw fail('NO_FILE', '先選一個備份檔')
    if (running) throw fail('BUSY', '上一個還沒做完')
    removeTreeSync(stage)
    const result = await exclusive('unpack', { ...chosen, ids: pick(ids).map((item) => item.id), stage, roots }, (failed) => { if (failed) removeTreeSync(stage) })
    chosen = { file: '', password: '' }
    return result
  }

  /** 停掉正在做的，或丟掉已經解好、還沒套用的 */
  async function cancel() {
    if (running) await running.stop()
    else removeTreeSync(stage)
  }

  /** 換下來的舊檔：看完可以整包刪掉 */
  function clearOld() {
    const result = readResult()
    if (result?.old && path.dirname(path.dirname(result.old)) === roots.userData) removeTreeSync(result.old)
    fs.rmSync(resultFile, { force: true })
  }

  return {
    status: () => {
      const result = readResult()
      return {
        ready: fs.existsSync(path.join(stage, 'ready.json')),
        busy: Boolean(running),
        result: result && { from: result.from, at: result.at, files: result.files, failed: result.failed.map((row) => row.path), hasOld: Boolean(result.old && fs.existsSync(result.old)) }
      }
    },
    scan: () => work('scan', { roots }).done,
    exportTo, choose, inspect, importFrom, cancel, clearOld,
    reveal: () => { if (exported) shell.showItemInFolder(exported) },
    openOld: async () => { const old = readResult()?.old; if (old) await shell.openPath(old) },
    restart: () => { if (fs.existsSync(path.join(stage, 'ready.json'))) restart() },
    shutdown: async () => { if (running) await running.stop() }
  }
}

module.exports = { createTransfer }
