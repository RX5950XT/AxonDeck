'use strict'

/** 匯出匯入的執行緒：讀寫幾 GB、壓縮加密都在這裡，畫面不會卡。一件事開一個，做完就關。 */

const { parentPort, workerData } = require('worker_threads')

const JOBS = {
  scan: (job) => require('./pack').scan(job),
  pack: (job, report) => require('./pack').pack(job, report),
  inspect: (job) => require('./unpack').inspect(job),
  unpack: (job, report) => require('./unpack').unpack(job, report)
}

let sentAt = 0
/** 每秒最多回報十次 */
function report(state) {
  if (Date.now() - sentAt < 100) return
  sentAt = Date.now()
  parentPort.postMessage({ progress: { done: state.done, total: state.total } })
}

JOBS[workerData.kind](workerData.job, report)
  .then((data) => parentPort.postMessage({ data }))
  .catch((error) => parentPort.postMessage({ error: { code: error?.code || 'TRANSFER_FAILED', userMessage: error?.userMessage } }))
