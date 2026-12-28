'use strict'

/**
 * 用量統計在主程序的入口：把 `stats`／`sync` 轉給 worker.js 的執行緒，主程序一點都不算。
 * 用到才開，閒置一陣子就關掉（資料都在檔案裡，關掉只是把記憶體還回去）。
 */

const path = require('path')
const { Worker } = require('worker_threads')
const { notifyCorrupt } = require('../serial-store')

const IDLE_MS = 2 * 60_000

/** @param {{ userDataPath: string }} deps */
function createCodeUsageService({ userDataPath }) {
  /** @type {Worker | null} */
  let worker = null
  let nextId = 0
  let idleTimer = null
  /** @type {Map<number, { resolve: (data: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map()

  function open() {
    const thread = new Worker(path.join(__dirname, 'worker.js'), {
      workerData: { userDataPath, resourcesPath: process.resourcesPath }
    })
    /** 執行緒沒了：等著的全部回報失敗，下一次呼叫再開新的 */
    const lost = (reason) => {
      if (worker !== thread) return
      worker = null
      console.warn(`[codeusage] 執行緒中斷：${reason}`)
      for (const { reject } of pending.values()) reject(new Error('CODE_USAGE_WORKER_LOST'))
      pending.clear()
    }
    thread.on('message', ({ id, data, error, corrupt }) => {
      if (corrupt) {
        notifyCorrupt(corrupt)
        return
      }
      const waiter = pending.get(id)
      pending.delete(id)
      if (!pending.size) idleTimer = setTimeout(close, IDLE_MS)
      if (error) waiter?.reject(Object.assign(new Error(error.message), { code: error.code, userMessage: error.userMessage }))
      else waiter?.resolve(data)
    })
    thread.on('error', (error) => lost(error?.message))
    thread.on('exit', (code) => lost(`exit ${code}`))
    return thread
  }

  function close() {
    const thread = worker
    worker = null
    void thread?.terminate()
  }

  /** @param {'stats' | 'sync'} method @param {unknown[]} args */
  function run(method, ...args) {
    clearTimeout(idleTimer)
    worker ||= open()
    const id = ++nextId
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      worker.postMessage({ id, method, args })
    })
  }

  return { stats: (query) => run('stats', query), sync: () => run('sync') }
}

module.exports = { createCodeUsageService }
