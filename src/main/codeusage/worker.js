'use strict'

/**
 * 用量統計的執行緒。掃描要 stat 上千個檔、解析幾 MB 的 JSON、同步讀 SQLite，
 * 放在主程序做時整個 App 會一下一下地停住（實測一次最長 160ms）；主程序只透過 service.js 傳訊息進來。
 */

const { parentPort, workerData } = require('worker_threads')

// 打包後找原生掃描程式要靠它，執行緒裡沒有這個值
if (workerData.resourcesPath) process.resourcesPath ||= workerData.resourcesPath

const codeusage = require('./index')

codeusage.configure({
  userDataPath: workerData.userDataPath,
  onCorrupt: (backup) => parentPort.postMessage({ corrupt: backup })
})

const METHODS = { stats: codeusage.stats, sync: codeusage.sync }

parentPort.on('message', async ({ id, method, args }) => {
  try {
    parentPort.postMessage({ id, data: await METHODS[method](...args) })
  } catch (error) {
    parentPort.postMessage({ id, error: { message: String(error?.message || error), code: error?.code, userMessage: error?.userMessage } })
  }
})
