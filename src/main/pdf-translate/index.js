'use strict'

const path = require('path')
const appFs = require('fs')
const fs = require('../raw-fs').promises
const { app, dialog } = require('electron')
const { randomUUID } = require('crypto')
const { spawn, execFile } = require('child_process')
const { StringDecoder } = require('string_decoder')
const { removeTreeSync } = require('../safe-rm')
const models = require('../models')
const runtime = require('./runtime')
const cache = require('./cache')
const terms = require('./terms')
const { fail, validateOptions, publicProgress, warningsOf, splitText, MAX_PDF_BYTES, MAX_LINE_BYTES } = require('./protocol')

let store
let send = () => {}
let selected = null
let active = null
let latest = null
let saving = false
let selecting = false

function init(options) { store = options.store; send = options.send || send }
function rootDir() { return path.join(app.getPath('userData'), 'pdf-translate') }
function fileView() { return selected ? { fileId: selected.fileId, name: selected.name, size: selected.size, kind: selected.kind } : null }
function assertIdle() { if (active || saving || selecting) throw fail('BUSY', 'PDF 正在處理，請先停止或等待完成') }
function publish(job, values) {
  job.view = { ...job.view, ...values }
  send('pdfTranslate:progress', { ...job.view })
}

async function timed(action, milliseconds = 15000) {
  let timer
  try {
    return await Promise.race([action, new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail('FILE_TIMEOUT', '檔案讀取逾時，請確認磁碟可以使用')), milliseconds)
      timer.unref()
    })])
  } finally { clearTimeout(timer) }
}

async function inspect(filename) {
  assertIdle()
  selecting = true
  try { return await selectInput(filename) } finally { selecting = false }
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff'])

function kindOf(filename) {
  const ext = path.extname(filename).toLowerCase()
  if (ext === '.pdf') return 'pdf'
  return IMAGE_EXTS.has(ext) ? 'image' : ''
}

function imageExtOf(header) {
  if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return '.png'
  if (header.length >= 3 && header[0] === 0xFF && header[1] === 0xD8 && header[2] === 0xFF) return '.jpg'
  if (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  if (header.length >= 2 && header[0] === 0x42 && header[1] === 0x4D) return '.bmp'
  if (header.length >= 4 && ((header[0] === 0x49 && header[1] === 0x49 && header[2] === 0x2A && header[3] === 0x00)
    || (header[0] === 0x4D && header[1] === 0x4D && header[2] === 0x00 && header[3] === 0x2A))) return '.tif'
  return ''
}

function magicKind(header) {
  if (header.includes(Buffer.from('%PDF-'))) return 'pdf'
  return imageExtOf(header) ? 'image' : ''
}

async function selectInput(filename) {
  if (typeof filename !== 'string' || filename.length > 32767 || filename.includes('\0')
    || !path.isAbsolute(filename) || !kindOf(filename)) {
    throw fail('INVALID_FILE', '請選擇 PDF 或圖片檔')
  }
  const resolved = await timed(fs.realpath(filename))
  const info = await timed(fs.stat(resolved))
  if (!info.isFile() || info.size < 8 || info.size > MAX_PDF_BYTES) {
    throw fail('INVALID_FILE', '檔案無效或超過 2 GB')
  }
  const handle = await timed(fs.open(resolved, 'r'))
  let kind = ''
  try {
    const header = Buffer.alloc(1024)
    const { bytesRead } = await timed(handle.read(header, 0, header.length, 0))
    kind = magicKind(header.subarray(0, bytesRead))
    if (!kind || kind !== kindOf(filename)) throw fail('INVALID_FILE', '檔案內容不是 PDF 或圖片')
  } finally { await handle.close() }
  if (selected?.clipboard) await fs.unlink(selected.path).catch(() => {})
  selected = { fileId: randomUUID(), name: path.basename(filename), size: info.size, kind,
    path: resolved, mtimeMs: info.mtimeMs }
  if (latest) cleanJob(latest)
  latest = null
  return fileView()
}

// 剪貼簿圖片沒有檔案路徑：只收 data: 圖片（防 SSRF，不收 renderer 給的網址），
// 副檔名由檔頭決定，暫存 App 自己的工作資料夾，換檔或關閉時刪掉。
const PASTE_PREFIX = /^data:image\/(png|jpe?g|webp|bmp|tiff?);base64,/

async function pasteImage(payload) {
  assertIdle()
  selecting = true
  let staged = null
  try {
    const prefix = typeof payload?.dataUrl === 'string' && payload.dataUrl.match(PASTE_PREFIX)
    if (!prefix) throw fail('INVALID_FILE', '剪貼簿沒有可用的圖片')
    const bytes = Buffer.from(payload.dataUrl.slice(prefix[0].length), 'base64')
    if (!bytes.length || bytes.length < 8 || bytes.length > MAX_PDF_BYTES) {
      throw fail('INVALID_FILE', '剪貼簿圖片無效或超過 2 GB')
    }
    const ext = imageExtOf(bytes.subarray(0, Math.min(bytes.length, 1024)))
    if (!ext) throw fail('INVALID_FILE', '剪貼簿圖片內容不是圖片')
    const base = String(payload?.name || '').split(/[\\/]/).pop()
      .replace(/[\0-\x1F\x7F]/g, '').replace(/\.[A-Za-z0-9]{1,5}$/, '').slice(0, 100) || '剪貼簿圖片'
    await timed(fs.mkdir(rootDir(), { recursive: true }))
    staged = path.join(rootDir(), `clipboard-${randomUUID()}${ext}`)
    await timed(fs.writeFile(staged, bytes))
    try {
      await selectInput(staged)
    } catch (error) {
      await fs.unlink(staged).catch(() => {})
      staged = null
      throw error
    }
    staged = null
    selected.clipboard = true
    selected.name = `${base}${ext}`
    return fileView()
  } finally { selecting = false }
}

async function pick() {
  assertIdle()
  selecting = true
  try {
    const result = await dialog.showOpenDialog({ title: '選擇要翻譯的檔案', properties: ['openFile'],
      filters: [{ name: '文件', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff'] }] })
    return result.canceled || !result.filePaths?.[0] ? null : await selectInput(result.filePaths[0])
  } finally { selecting = false }
}

/** 裝了 GPU 加速就用它（版面偵測走顯示卡）；沒裝用 CPU 版 */
function pdfRuntime() {
  return models.isDownloaded('pdfruntimegpu')
    ? { dir: models.modelDir('pdfruntimegpu'), device: 'gpu' }
    : { dir: models.modelDir('pdfruntime'), device: 'cpu' }
}

function missingModels() {
  const missing = ['unlimitedocr2q8', 'ppdoclayoutv3'].filter((key) => !models.isDownloaded(key))
  if (!['pdfruntime', 'pdfruntimegpu'].some((key) => models.isDownloaded(key))) missing.push('pdfruntime')
  if (!['llamaruntime', 'llamaruntimecuda'].some((key) => models.isDownloaded(key))) missing.push('llamaruntime')
  return missing.map((key) => models.MODELS[key]?.label || key)
}

function status() { const missing = missingModels(); return { job: latest?.view || null, file: fileView(), ready: !missing.length, missing } }

function translationStore() {
  const values = Object.fromEntries(['translator', 'localTranslateModel', 'translateProviderId', 'translateModelId', 'chatProviders', 'translateGlossary', 'translateGlossaryBuiltin']
    .map((key) => [key, structuredClone(store.get(key))]))
  values.fileLlm = values.translator === 'cloud'
    ? `cloud:${values.translateProviderId || ''}:${values.translateModelId || ''}`
    : `local:${require('../local-llm').resolveLocalTranslateModel(store)}`
  const snapshot = { get: (key, fallback) => values[key] ?? fallback }
  const choice = require('../model-scope').readLlm(snapshot, 'file')
  if (choice.mode === 'off' || (choice.mode === 'cloud' && (!choice.apiUrl || !choice.apiKey || !choice.modelId))) {
    throw fail('NOT_READY', '請先在翻譯頁選擇已設定好的翻譯模型')
  }
  if (choice.mode === 'local' && !models.isDownloaded(choice.modelKey)) throw fail('NOT_READY', '請先下載選定的翻譯模型')
  return { store: snapshot, local: choice.mode === 'local', cloud: choice.mode === 'cloud' ? choice : null }
}

function start(options) {
  assertIdle()
  const request = validateOptions(options)
  if (selected?.fileId !== request.fileId) throw fail('INVALID_FILE', '檔案選擇已變更，請重新選擇')
  if (missingModels().length) throw fail('NOT_INSTALLED', '請先到 Local SI 安裝 PDF 辨識模型與執行環境')
  const translator = translationStore()
  const jobId = randomUUID()
  const previous = latest
  const job = { jobId, file: { ...selected }, request, translator, controller: new AbortController(), child: null,
    dir: path.join(rootDir(), jobId), view: { jobId, state: 'running', page: 0, pages: 0, stage: 'opening', warnings: [] } }
  // 同步佔位，再開始任何 await，避免雙重工作或取消競態。
  active = job; latest = job
  job.promise = run(job, previous).catch((error) => {
    publish(job, { state: job.controller.signal.aborted ? 'cancelled' : 'failed',
      error: job.controller.signal.aborted ? '' : error.userMessage || 'PDF 翻譯失敗，請檢查檔案與模型後再試' })
  }).finally(async () => {
    await stopChild(job)
    if (job.engineHeld) await require('../engine').release('pdf').catch(() => {})
    if (!job.result) cleanJob(job)
    if (active === job) active = null
    if (job.result) publish(job, job.result)
  })
  publish(job, {})
  return { jobId }
}

function cleanJob(job) {
  try { removeTreeSync(job.dir) } catch { /* 可能仍被防毒占用，保留本機暫存供下次清理。 */ }
}

async function prepareInput(job) {
  const info = await timed(fs.stat(job.file.path))
  if (info.size !== job.file.size || info.mtimeMs !== job.file.mtimeMs) throw fail('STALE', 'PDF 已被修改，請重新選擇')
  await fs.mkdir(job.dir, { recursive: true })
  await timed(fs.copyFile(job.file.path, path.join(job.dir, 'input.pdf')), 120000)
  const current = await timed(fs.stat(job.file.path))
  if (current.size !== info.size || current.mtimeMs !== info.mtimeMs) throw fail('STALE', 'PDF 已被修改，請重新選擇')
  job.controller.signal.throwIfAborted()
}

async function prepareModels(job) {
  const hf = require('../hfmodels')
  hf.init({ userDataPath: app.getPath('userData'), store })
  await hf.writePresets()
  await hf.ensureRuntime()
  if (!(await hf.refreshModels()).some((row) => row.id === 'unlimitedocr2q8')) await hf.applyPresets()
  job.controller.signal.throwIfAborted()
  if (job.translator.local) {
    const engine = require('../engine')
    engine.setStore(store)
    const result = await engine.acquire('pdf', { asr: false, llm: true })
    if (!result.ok) throw fail('NOT_READY', '翻譯模型無法載入，請檢查 Local SI')
    job.engineHeld = true
  }
  job.controller.signal.throwIfAborted()
  const endpoint = hf.endpoint()
  if (!endpoint) throw fail('NOT_READY', 'PDF 辨識執行環境尚未啟動')
  return { baseUrl: `${endpoint.baseUrl.replace(/\/v1\/?$/, '')}/v1`, apiKey: endpoint.apiKey }
}

async function run(job, previous) {
  if (previous) cleanJob(previous)
  try { cache.open(app.getPath('userData')) } catch { console.error('[pdf-translate] 譯文快取無法開啟，這次不使用快取') }
  await prepareInput(job)
  const endpoint = await prepareModels(job)
  const worker = path.join(job.dir, 'worker.py')
  // Python 不能從 asar 執行；寫出 App 自己的 worker，來源 PDF 只讀。
  await fs.writeFile(worker, appFs.readFileSync(path.join(__dirname, 'worker.py')))
  const config = { inputPath: path.join(job.dir, 'input.pdf'), outputPath: path.join(job.dir, 'result.partial.pdf'),
    endpoint, ocrModel: 'unlimitedocr2q8', layoutDir: models.modelDir('ppdoclayoutv3'), ...job.request }
  job.runtime = pdfRuntime()
  config.layoutDevice = job.runtime.device
  const summary = await runWorker(job, worker, config)
  job.controller.signal.throwIfAborted()
  const bytes = (await fs.stat(config.outputPath)).size
  if (!bytes || !summary.pages) throw fail('EMPTY_RESULT', 'PDF 翻譯沒有產生有效檔案')
  job.outputPath = path.join(job.dir, 'result.pdf')
  await fs.rename(config.outputPath, job.outputPath)
  job.result = { state: 'done', page: summary.pages, pages: summary.pages,
    translatedBlocks: summary.translatedBlocks, warnings: warningsOf(summary.warnings), error: '' }
}

// 整份文件上千段，雲端偶爾限流（429）、暫時故障（5xx）、斷線或回空的；退避重試，不讓整份工作白做。
// 逾時一次就要等好幾分鐘，所以沒有狀態碼的那幾種只重試兩次。
async function withRetry(signal, action) {
  for (let attempt = 0; ; attempt++) {
    try { return await action() } catch (error) {
      const limit = error?.status === 429 || error?.status >= 500 ? 5 : error?.retryable ? 2 : 0
      if (signal.aborted || attempt >= limit) throw error
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, Math.min(30000, 2000 * 2 ** attempt))
        function stop() { clearTimeout(timer); reject(signal.reason) }
        signal.addEventListener('abort', stop, { once: true })
      })
    }
  }
}

function validateRequest(message) {
  const validId = (Number.isSafeInteger(message.id) && message.id >= 0)
    || (typeof message.id === 'string' && /^\d{1,6}:\d{1,6}$/.test(message.id))
  if (!validId || typeof message.text !== 'string'
    || !message.text.trim() || message.text.length > 100000
    || (message.reference !== undefined && (typeof message.reference !== 'string' || message.reference.length > 4000))
    || (message.line !== undefined && !(Number.isSafeInteger(message.line) && message.line >= 0))) {
    throw fail('WORKER_PROTOCOL', 'PDF 辨識回應格式錯誤')
  }
}

// 雲端整頁合併送翻：一頁約 30 段從 30 個請求變 1～2 個，模型也看得到整頁上下文
const BATCH_CHARS = 3000
const BATCH_SEGMENTS = 40

/** 快取 key：同一段原文在同一組模型、語言、術語、標題下的譯文 */
function cacheKey(job, parts) {
  const settings = job.translator.store
  return cache.keyOf([settings.get('fileLlm'), job.request.targetLang, job.request.sourceLang,
    settings.get('translateGlossary') ?? null, settings.get('translateGlossaryBuiltin') ?? null,
    job.document?.title || '', job.document?.terms || [], ...parts])
}

/** 先查快取，沒翻過的才送出去，翻好的存回去 */
async function translateBatch(job, messages) {
  messages.forEach(validateRequest)
  const keys = messages.map((message) => cacheKey(job, [message.text, message.reference || '']))
  const hits = keys.map((key) => cache.get(key))
  const fresh = await translateFresh(job, messages.filter((_, index) => hits[index] === null))
  const replies = new Map(fresh.map((reply) => [reply.id, reply]))
  return messages.map((message, index) => {
    if (hits[index] !== null) return { id: message.id, text: hits[index] }
    cache.set(keys[index], replies.get(message.id).text)
    return replies.get(message.id)
  })
}

function llmOptions(job, extra = {}) {
  return { mode: 'file', scope: 'file', signal: job.controller.signal,
    title: job.document?.title || '', docTerms: job.document?.entries, ...extra }
}

/** 同一頁的幾段合成一個請求；模型漏段、併段或原樣回傳的那幾段再個別翻 */
async function translateFresh(job, messages) {
  if (messages.length <= 1) return Promise.all(messages.map((message) => translateBlock(job, message)))
  const llm = require('../local-llm')
  llm.setStore(store)
  const texts = await withRetry(job.controller.signal, () => llm.translateSegments(job.translator.store,
    messages.map((message) => message.text), job.request.targetLang, llmOptions(job)))
  job.controller.signal.throwIfAborted()
  return Promise.all(messages.map((message, index) => (texts[index] && dropArtifacts(message.text, texts[index])
    ? { id: message.id, text: dropArtifacts(message.text, texts[index]) }
    : translateBlock(job, message))))
}

async function translateBlock(job, message) {
  const output = []
  const llm = require('../local-llm')
  llm.setStore(store)
  for (const text of splitText(message.text)) {
    job.controller.signal.throwIfAborted()
    const translated = await withRetry(job.controller.signal, () => llm.translate(job.translator.store, text,
      job.request.targetLang, llmOptions(job, { reference: message.reference })))
    if (typeof translated !== 'string' || !translated.trim()) throw fail('EMPTY_TRANSLATION', '翻譯模型回傳空白內容，已停止')
    output.push(translated)
  }
  job.controller.signal.throwIfAborted()
  // 整段只剩模型多吐的記號：保留原文，不送空白譯文
  return { id: message.id, text: dropArtifacts(message.text, output.join('')) || message.text }
}

// 原文沒有卻冒出來的記號：$＝模型把變數寫成 LaTeX（Yp→$Y_p$）；<<編號>>、<reference> 是我們 prompt 裡的標記
const ARTIFACTS = [/\$/g, /<<\s*\d+\s*>>/g, /<\/?reference>/gi]

function dropArtifacts(source, text) {
  return ARTIFACTS.reduce((output, pattern) => (source.match(pattern) ? output : output.replace(pattern, '')), text).trim()
}

/** 雲端先從原文抽術語（結果也進快取，重翻同一份文件不必再抽）；本地模型不抽 */
async function prepareDocument(job, sample) {
  if (!job.translator.cloud || !sample.trim()) return
  const cached = async (parts, make) => {
    const key = cacheKey(job, parts)
    const hit = cache.get(key)
    if (hit !== null) return hit
    const value = await make()
    cache.set(key, value)
    return value
  }
  const found = await terms.extract(sample, { cloud: job.translator.cloud, store: job.translator.store,
    targetLang: job.request.targetLang, signal: job.controller.signal, cached })
  // 譯文快取 key 含這份術語：術語不同，譯文就該重翻
  job.document = { ...job.document, terms: found.terms, entries: found.entries }
}

function runWorker(job, worker, config) {
  return new Promise((resolve, reject) => {
    let done = null, buffered = '', pending = 0, failed = false
    // 雲端並行省下往返等待；本地模型本來就排隊，多送也不會比較快。
    const queue = [], limit = job.translator.local ? 1 : 4
    const pageOf = (message) => String(message.id).split(':')[0]
    const nextBatch = () => {
      const batch = [queue.shift()]
      if (job.translator.local) return batch
      // worker 標 alone 的是被公式切開的片段：同一行的放進同一批，模型會在兩段間搬字
      //（「下列函數的 n 線性獨立性」），所以每一行在一批裡最多一段
      const lines = new Set(batch[0].alone ? [batch[0].line] : [])
      let chars = String(batch[0].text).length
      for (let index = 0; index < queue.length && batch.length < BATCH_SEGMENTS && pageOf(queue[index]) === pageOf(batch[0]);) {
        const message = queue[index]
        const size = String(message.text).length
        if ((message.alone && lines.has(message.line)) || chars + size > BATCH_CHARS) { index++; continue }
        if (message.alone) lines.add(message.line)
        chars += size
        batch.push(...queue.splice(index, 1))
      }
      return batch
    }
    const pump = () => {
      // 術語還沒抽好就先排隊：每一段都要帶同一份譯名
      while (!failed && job.document?.ready && pending < limit && queue.length) {
        pending++
        translateBatch(job, nextBatch()).then((replies) => {
          pending--
          if (!failed && !job.controller.signal.aborted) {
            for (const reply of replies) child.stdin.write(JSON.stringify(reply) + '\n')
          }
          pump()
        }).catch(stop)
      }
    }
    const decoder = new StringDecoder('utf8')
    const child = spawn(runtime.pythonExe(job.runtime.dir), ['-I', '-B', '-u', worker],
      // detached：不掛在主控台上。從終端機啟動 App 時，llama 收程序的 Ctrl-C 會連 worker 一起打掉。
      { windowsHide: true, shell: false, detached: process.platform === 'win32', stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
          AXONDECK_PDF_WORKER: '1', ...runtime.isolatedEnv(job.runtime.dir) } })
    job.child = child
    const abort = () => { reject(job.controller.signal.reason); void stopChild(job) }
    const stop = (error) => { if (failed) return; failed = true; reject(error); void stopChild(job) }
    job.controller.signal.addEventListener('abort', abort, { once: true })
    child.on('error', () => stop(fail('START_FAILED', 'PDF 執行環境無法啟動，請重新安裝')))
    child.stdin.on('error', () => stop(fail('WORKER_EXIT', 'PDF 執行環境已結束')))
    child.stdout.on('data', (bytes) => {
      buffered += decoder.write(bytes)
      if (Buffer.byteLength(buffered) > MAX_LINE_BYTES) return stop(fail('WORKER_PROTOCOL', 'PDF 辨識回應過大'))
      let newline
      while (!failed && (newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline); buffered = buffered.slice(newline + 1)
        let message
        try { message = JSON.parse(line) } catch { return stop(fail('WORKER_PROTOCOL', 'PDF 辨識回應格式錯誤')) }
        if (message.type === 'progress') publish(job, publicProgress(message))
        else if (message.type === 'done') {
          if (!Number.isSafeInteger(message.pages) || message.pages < 1 || !Number.isSafeInteger(message.translatedBlocks)
            || message.translatedBlocks < 0) return stop(fail('WORKER_PROTOCOL', 'PDF 辨識回應格式錯誤'))
          done = message
        } else if (message.type === 'document' && !job.document) {
          if (typeof message.title !== 'string' || message.title.length > 300
            || typeof message.sample !== 'string' || message.sample.length > 30000) return stop(fail('WORKER_PROTOCOL', 'PDF 辨識回應格式錯誤'))
          job.document = { title: message.title.trim() }
          prepareDocument(job, message.sample).then(() => { job.document.ready = true; pump() }, stop)
        } else if (message.type === 'translate' && job.document && queue.length < 10000) {
          queue.push(message)
        } else if (message.type === 'error' && message.code === 'PAGES') stop(fail('INVALID_PAGES', '頁碼範圍超出文件頁數'))
        else if (message.type === 'error') stop(fail('PDF_PARSE_FAILED', 'PDF 無法處理；請確認未加密、檔案完整且模型已安裝'))
        else return stop(fail('WORKER_PROTOCOL', 'PDF 辨識回應格式錯誤'))
      }
      // 這一批資料全部排進佇列才開始送，同一頁的段落才湊得成一批
      pump()
    })
    child.once('close', (code) => {
      job.controller.signal.removeEventListener('abort', abort)
      if (job.child === child) job.child = null
      if (!failed && !job.controller.signal.aborted && code === 0 && done && !pending && !queue.length && !buffered.trim()) resolve(done)
      else if (!failed) reject(fail('WORKER_EXIT', 'PDF 執行環境意外結束，未輸出不完整檔案'))
    })
    child.stdin.write(JSON.stringify(config) + '\n')
    if (job.controller.signal.aborted) abort()
  })
}

function stopChild(job) {
  if (job.stopping) return job.stopping
  const child = job.child
  if (!child?.pid || child.exitCode !== null) return Promise.resolve()
  job.stopping = new Promise((resolve) => {
    if (process.platform === 'win32') execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, () => { child.kill(); resolve() })
    else { child.once('close', resolve); child.kill('SIGKILL') }
  })
  return job.stopping
}

async function cancel(jobId) {
  if (!active || active.jobId !== jobId) return false
  const job = active
  job.controller.abort(fail('CANCELLED', '已停止 PDF 翻譯'))
  await stopChild(job)
  await job.promise
  return true
}

async function assertOutputPath(filename, job) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')
    || path.extname(filename).toLowerCase() !== '.pdf') throw fail('INVALID_OUTPUT', '請另存為 PDF 檔案')
  const parent = await timed(fs.realpath(path.dirname(filename)))
  const resolved = path.join(parent, path.basename(filename))
  let existing = resolved
  try { existing = await timed(fs.realpath(filename)) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if ([resolved, existing].some((item) => item.toLowerCase() === job.file.path.toLowerCase())) {
    throw fail('SOURCE_OVERWRITE', '請使用新的檔名，保留原本的檔案')
  }
  const relative = path.relative(rootDir(), resolved)
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) throw fail('INVALID_OUTPUT', '請存到 PDF 工作資料夾以外的位置')
  return resolved
}

async function save(jobId) {
  assertIdle()
  const job = latest
  if (job?.jobId !== jobId || job.view.state !== 'done') throw fail('NOT_FINISHED', 'PDF 尚未翻譯完成')
  saving = true
  let temporary
  try {
    const result = await dialog.showSaveDialog({ title: '另存翻譯 PDF',
      defaultPath: `${path.basename(job.file.name, path.extname(job.file.name))}-${job.request.targetLang}${job.request.dual ? '-雙語' : ''}.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }] })
    if (result.canceled || !result.filePath) return { saved: false }
    const destination = await assertOutputPath(result.filePath, job)
    temporary = path.join(path.dirname(destination), `.axondeck-pdf-${randomUUID()}.pdf`)
    await timed(fs.copyFile(job.outputPath, temporary, appFs.constants.COPYFILE_EXCL), 120000)
    await timed(fs.rename(temporary, destination))
    return { saved: true, name: path.basename(destination) }
  } finally {
    if (temporary) await fs.unlink(temporary).catch(() => {})
    saving = false
  }
}

/** 翻譯中不清：正在跑的工作還會寫回去 */
function clearCache() {
  assertIdle()
  return { removed: cache.clear(app.getPath('userData')) }
}

async function shutdown() {
  if (active) await cancel(active.jobId)
  if (latest) cleanJob(latest)
  if (selected?.clipboard) await fs.unlink(selected.path).catch(() => {})
  selected = null; latest = null
  cache.close()
}

module.exports = { init, pick, inspect, pasteImage, start, cancel, status, save, clearCache, shutdown, assertIdle }
