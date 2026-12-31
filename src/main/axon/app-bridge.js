'use strict'

/**
 * Axon ↔ 整個 AxonDeck 應用程式的能力橋接：
 * 讓 Axon 背景助手直接操作 App 既有的全部工具（設定讀寫、Local SI、轉錄、TTS、翻譯、系統監控、額度用量、導覽），
 * 並以安全白名單遮罩所有 API 金鑰與 Token，絕不外洩憑證。
 */

const crypto = require('crypto')
const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')
const edgeTts = require('../edge-tts')
const { fail } = require('../user-error')
const { NAV_PAGES, resolvePath } = require('./scope')
const { APP_SETTINGS, AXON_SETTINGS, SCOPE_NOTES, help } = require('./app-guide')

const NAV_SET = new Set(NAV_PAGES)

/** 逐字稿一次給模型看這麼多字，其餘存成檔讓它自己翻 */
const TRANSCRIPT_CHARS = 5000

const fmtJson = (obj, max = 5500) => {
  const s = JSON.stringify(obj, null, 2)
  return s.length <= max ? s : `${s.slice(0, max)}\n…（已截斷）`
}

/**
 * @param {{
 *   getAppSetting: (key: string) => Promise<any>,
 *   setAppSetting: (key: string, value: any) => Promise<any>,
 *   listProvidersSafe: () => Promise<Array<{ id: string, name: string, apiUrl: string, models: any[] }>>,
 *   getAxonSettings: () => Promise<any>,
 *   setAxonSettings: (patch: Record<string, any>) => Promise<any>,
 *   controls: { read: (scope: string) => Promise<any>, write: (scope: string, key: string, value: any) => Promise<any>, state: () => Promise<any>, update: (action: string) => Promise<any> },
 *   aiSetup: { list: (kind: string, home: string) => Promise<any>, set: (kind: string, home: string, id: string, on: boolean) => Promise<any> },
 *   hfModels: () => any,
 *   transcribeFile: (req: { filePath: string, lang: string }) => Promise<any>,
 *   translateText: (text: string, targetLang: string) => Promise<string>,
 *   pdfTranslate: () => any,
 *   breezeTts: () => any,
 *   playAudio: (payload: { mime: string, data: string, text: string }) => void,
 *   sysmon: () => any,
 *   screentime: () => any,
 *   usage: () => any,
 *   codeusage: () => any,
 *   miroxen?: () => any,
 *   navigate: (req: { page?: string, url?: string, folder?: string }) => Promise<string>
 * }} deps
 */
function createAppBridge(deps) {
  /** 開關在別的模組手上的功能，一律收成「讀現況」與「改幾個欄位」 */
  const scopes = {
    app: {
      notes: APP_SETTINGS,
      read: async () => Object.fromEntries(await Promise.all(Object.keys(APP_SETTINGS).map(async (key) => [key, await deps.getAppSetting(key)]))),
      write: (key, value) => deps.setAppSetting(key, value)
    },
    axon: {
      notes: AXON_SETTINGS,
      read: async () => { const all = await deps.getAxonSettings(); return Object.fromEntries(Object.keys(AXON_SETTINGS).map((key) => [key, all[key]])) },
      write: writeAxonSetting
    },
    ...Object.fromEntries(Object.entries(SCOPE_NOTES).map(([name, { keys }]) => [name, {
      notes: keys, read: () => deps.controls.read(name), write: (key, value) => deps.controls.write(name, key, value)
    }]))
  }

  async function writeAxonSetting(key, value) {
    const updated = await deps.setAxonSettings({ [key]: value })
    const wake = /^wakeWord/.test(key) ? updated?.wake : null
    if (wake && key === 'wakeWordEnabled' && value === true && !(wake.supported && wake.installed)) {
      await deps.setAxonSettings({ [key]: false })
      throw fail('KWS_NOT_READY', wake.supported ? '喚醒詞模型還沒下載，請使用者到 Axon 設定的「懸浮與語音」按下載' : '這個版本沒有附本機喚醒詞引擎')
    }
    return updated?.settings?.[key]
  }

  /** 不給 scope 就列全部的現值；給了才連同說明與可以填的值一起列，不然太長 */
  async function listSettings(name) {
    if (!name) {
      const rows = await Promise.all(Object.entries(scopes).map(async ([key, scope]) => [key, await scope.read().catch((error) => error?.userMessage || '現在讀不到')]))
      return fmtJson({ ...Object.fromEntries(rows), tip: '要看每一項是什麼、能填什麼，list 時帶 scope' }, 9000)
    }
    const { notes, read } = scopes[name]
    const values = await read()
    return fmtJson({
      scope: name, ...(SCOPE_NOTES[name] ? { about: SCOPE_NOTES[name].note } : {}),
      settings: Object.entries(notes).map(([key, note]) => ({ key, value: values[key], note })),
      ...(name === 'app' || name === 'axon' ? { providers: await deps.listProvidersSafe().catch(() => []) } : {})
    }, 12000)
  }

  async function handleSettings({ action = 'list', scope: name = '', key = '', value } = {}) {
    if (name && !Object.hasOwn(scopes, name)) throw fail('BAD_SCOPE', `scope 只能是 ${Object.keys(scopes).join('、')}`)
    if (action === 'list') return listSettings(name)
    if (action !== 'get' && action !== 'set') throw fail('BAD_ACTION', `不支援的 action：${action}（請用 list、get 或 set）`)
    const scope = scopes[name || 'app']
    const wanted = String(key || '').trim()
    if (!Object.hasOwn(scope.notes, wanted)) throw fail('FORBIDDEN_KEY', `${name || 'app'} 沒有「${wanted}」這個可以用的設定（金鑰類不開放），有的是：${Object.keys(scope.notes).join('、')}`)
    if (action === 'get') return fmtJson({ scope: name || 'app', key: wanted, value: (await scope.read())[wanted], note: scope.notes[wanted] })
    if (value === undefined) throw fail('NO_VALUE', `set 要給 value。${wanted}：${scope.notes[wanted]}`)
    const saved = await scope.write(wanted, value)
    const same = JSON.stringify(saved) === JSON.stringify(value)
    return fmtJson({ ok: same || typeof value === 'object', scope: name || 'app', key: wanted, value: saved, ...(same ? {} : { note: `存進去的值跟你給的不一樣，請核對。可以填：${scope.notes[wanted]}` }) })
  }

  const handleHelp = async (args) => help(args, await deps.controls.state())

  /** 五家 AI CLI 的 MCP、Skills、外掛、子代理（「AI 設定」那一塊） */
  async function handleAiSetup({ action = 'list', kind = '', home = 'claude', id = '', on } = {}) {
    if (action === 'list') return fmtJson(await deps.aiSetup.list(kind, home), 9000)
    if (!id || typeof on !== 'boolean') throw fail('BAD_ARGS', 'set 要給 id（list 拿得到）與 on（true／false）')
    await deps.aiSetup.set(kind, home, String(id), on)
    return fmtJson({ ok: true, kind, home, id, on, note: '已經開著的 AI 對話要重開才會套用' })
  }

  async function handleUpdate({ action = 'status' } = {}) {
    return fmtJson(await deps.controls.update(action))
  }

  async function handleLocalSi({ action = 'status', model_id: modelId = '' } = {}) {
    const hf = deps.hfModels()
    if (!hf) throw fail('UNAVAILABLE', 'Local SI 模組目前無法使用')
    if (action === 'status') {
      const [ready, dash] = await Promise.all([
        Promise.resolve(hf.runtimeReady()),
        hf.dashboard().catch(() => null)
      ])
      return fmtJson({
        runtime: ready,
        running: Boolean(dash?.running),
        port: dash?.port || 0,
        openaiBaseUrl: dash?.openaiBaseUrl || '',
        models: dash?.models || [],
        gpuModels: dash?.gpuModels || [],
        devices: (dash?.devices || []).map((d) => ({ id: d.id, name: d.name, totalMiB: d.totalMiB, freeMiB: d.freeMiB, util: d.util })),
        occupancy: dash?.occupancy || null
      })
    }
    if (action === 'list') {
      const rows = await hf.listLocal()
      return fmtJson((rows || []).map((m) => ({
        id: m.id,
        label: m.label || m.name || m.id,
        sizeBytes: m.sizeBytes || m.totalBytes || 0,
        arch: m.arch || '',
        quant: m.quant || ''
      })))
    }
    if (action === 'start') {
      const res = await hf.startRuntime()
      return fmtJson({ ok: true, action: 'start', result: res })
    }
    if (action === 'stop') {
      await hf.stopRuntime()
      return fmtJson({ ok: true, action: 'stop', message: '已停止 Local SI router 並釋放顯存' })
    }
    if (action === 'load') {
      const id = String(modelId || '').trim()
      if (!id) throw fail('MISSING_MODEL', '請指定要載入的 model_id（可先用 action=list 或 status 查）')
      await hf.ensureRuntime()
      const res = await hf.loadModel(id)
      return fmtJson({ ok: true, action: 'load', modelId: id, result: res })
    }
    if (action === 'unload') {
      const id = String(modelId || '').trim()
      if (!id) throw fail('MISSING_MODEL', '請指定要卸載的 model_id')
      const res = await hf.unloadModel(id)
      return fmtJson({ ok: true, action: 'unload', modelId: id, result: res })
    }
    throw fail('BAD_ACTION', `不支援的 Local SI 操作：${action}（支援 status、list、start、stop、load、unload）`)
  }

  /** 轉錄引擎一次只能轉一個，後面的會把前面的取消掉：模型一次交好幾個檔就排隊 */
  let transcribing = Promise.resolve()

  async function handleTranscribe({ file_path: filePath = '', lang = 'zh-TW' } = {}, tmpDir = '') {
    const abs = resolvePath('', filePath)
    if (!abs || !fs.existsSync(abs)) throw fail('NO_FILE', `找不到音訊檔：${filePath}`)
    const job = transcribing.then(() => deps.transcribeFile({ filePath: abs, lang: String(lang || 'zh-TW') }))
    transcribing = job.catch(() => {})
    const res = await job
    const whole = String(res?.text || '')
    const info = { file: abs, durationSec: res?.durationSec ?? null, chunks: res?.chunks ?? 0, warning: res?.warning || '' }
    if (whole.length <= TRANSCRIPT_CHARS || !tmpDir) return fmtJson({ ...info, text: whole }, TRANSCRIPT_CHARS + 1000)
    await fsp.mkdir(tmpDir, { recursive: true })
    const saved = path.join(tmpDir, `${path.basename(abs)}-${crypto.randomUUID().slice(0, 8)}.txt`)
    await fsp.writeFile(saved, whole)
    return fmtJson({ ...info, text: whole.slice(0, TRANSCRIPT_CHARS), more: `後面還有 ${whole.length - TRANSCRIPT_CHARS} 字，全文在 ${saved}，用 read 接著看` }, TRANSCRIPT_CHARS + 2000)
  }

  /** 使用者在設定裡選的朗讀聲音與語速；長文一次只合成得了一段，要逐段接起來 */
  async function edgeSpeech(text, voice) {
    const [ttsVoices, ttsRate] = await Promise.all(['ttsVoices', 'ttsRate'].map((key) => Promise.resolve(deps.getAppSetting(key)).catch(() => undefined)))
    const saved = { ttsVoices, ttsRate }
    const store = { get: (key, fallback) => saved[key] ?? fallback }
    const langKey = /[\u3040-\u30ff]/.test(text) ? 'ja' : /[\uac00-\ud7af]/.test(text) ? 'ko' : /[\u4e00-\u9fff]/.test(text) ? 'zh-TW' : 'en'
    const chosen = voice || edgeTts.resolveVoice(store, langKey)
    const rate = edgeTts.formatTtsRate(edgeTts.resolveTtsRate(store))
    const parts = []
    for (let index = 0, total = 1; index < total; index += 1) {
      const res = await edgeTts.synthesize({ text, voice: chosen, rate, chunkIndex: index })
      total = res.totalChunks
      parts.push(Buffer.from(res.data))
    }
    return { voice: chosen, data: Buffer.concat(parts) }
  }

  async function handleTts({ text = '', engine = 'edge', voice = '', speak = true, save_path: savePath = '' } = {}) {
    const clean = String(text || '').trim()
    if (!clean) throw fail('EMPTY_TEXT', '請提供要朗讀或合成的文字')
    if (engine === 'breeze') {
      const breeze = deps.breezeTts()
      if (!breeze) throw fail('UNAVAILABLE', 'Breeze TTS 目前無法使用')
      const how = voice ? { mode: 'clone', voiceId: voice } : { mode: 'design', instruction: '自然、清楚、口語的繁體中文語氣' }
      const res = await breeze.generate({ reqId: crypto.randomUUID(), text: clean, ...how })
      const b64 = res?.audioBase64 || (res?.data ? Buffer.from(res.data).toString('base64') : '')
      if (!b64) throw fail('TTS_FAILED', 'Breeze TTS 沒有回傳音訊資料')
      if (savePath) {
        const out = resolvePath('', savePath)
        await fsp.mkdir(path.dirname(out), { recursive: true })
        await fsp.writeFile(out, Buffer.from(b64, 'base64'))
      }
      if (speak) deps.playAudio({ mime: res?.mimeType || 'audio/wav', data: b64, text: clean })
      return fmtJson({ ok: true, engine: 'breeze', spoken: Boolean(speak), savedTo: savePath ? resolvePath('', savePath) : '' })
    }
    const { voice: chosenVoice, data: buf } = await edgeSpeech(clean, voice)
    if (savePath) {
      const out = resolvePath('', savePath)
      await fsp.mkdir(path.dirname(out), { recursive: true })
      await fsp.writeFile(out, buf)
    }
    if (speak) deps.playAudio({ mime: 'audio/mpeg', data: buf.toString('base64'), text: clean })
    return fmtJson({ ok: true, engine: 'edge', voice: chosenVoice, spoken: Boolean(speak), savedTo: savePath ? resolvePath('', savePath) : '' })
  }

  async function handleTranslate({ text = '', target_lang: targetLang = 'zh-TW', pdf_path: pdfPath = '', action = 'translate' } = {}) {
    if (pdfPath || action === 'pdf_status') {
      const pdf = await deps.pdfTranslate()
      if (!pdf) throw fail('UNAVAILABLE', 'PDF 翻譯模組目前無法使用')
      if (action === 'pdf_status') return fmtJson(pdf.status())
      const abs = resolvePath('', pdfPath)
      if (!abs || !fs.existsSync(abs)) throw fail('NO_FILE', `找不到 PDF：${pdfPath}`)
      const info = await pdf.inspect(abs)
      const job = await pdf.start({ fileId: info.fileId, targetLang: String(targetLang || 'zh-TW') })
      return fmtJson({ ok: true, action: 'pdf_started', file: abs, status: job })
    }
    const clean = String(text || '').trim()
    if (!clean) throw fail('EMPTY_TEXT', '請提供要翻譯的文字或 pdf_path')
    const out = await deps.translateText(clean, String(targetLang || 'zh-TW'))
    return String(out || '')
  }

  async function handleSystem({ scope = 'overview', range = 'day', date = '' } = {}) {
    if (scope === 'screentime') {
      const st = deps.screentime()
      if (!st) throw fail('UNAVAILABLE', '使用時長模組目前無法使用')
      const res = st.stats({ kind: 'app', range: ['day', 'week', 'month'].includes(range) ? range : 'day', ...(date ? { date } : {}) })
      const { supported, note } = st.status()
      return fmtJson({
        ...(supported === false ? { supported, note } : {}),
        range,
        cards: res?.cards || null,
        topApps: (res?.list || []).slice(0, 15)
      })
    }
    const sm = deps.sysmon()
    if (!sm) throw fail('UNAVAILABLE', '系統監控模組目前無法使用')
    const inv = sm.inventory()
    const det = sm.latest()
    if (scope === 'processes') {
      const procs = det?.processes || []
      const top = [...procs]
        .sort((a, b) => (Number(b.cpu || 0) - Number(a.cpu || 0)) || (Number(b.memory || 0) - Number(a.memory || 0)))
        .slice(0, 20)
        .map(({ icon: _icon, members: _members, ...row }) => row)
      return fmtJson({ count: procs.length, top })
    }
    return fmtJson({
      sensors: sm.sensorStatus?.() || null,
      inventory: inv || null,
      live: det ? { cpu: det.cpu, memory: det.memory, gpu: det.gpu, disks: det.disks, network: det.network, temperatures: det.sensors?.groups } : null
    })
  }

  async function handleUsage({ scope = 'quota', range = 'week' } = {}) {
    if (scope === 'spend') {
      const cu = deps.codeusage()
      if (!cu) throw fail('UNAVAILABLE', '用量統計模組目前無法使用')
      const res = await cu.stats({ range: { day: '24h', month: '30d', all: 'all' }[range] || '7d' })
      // 逐格的明細是給圖表用的，對模型只是雜訊
      const { series: _series, hours: _hours, days: _days, ...totals } = res
      return fmtJson(totals)
    }
    const u = deps.usage()
    if (!u) throw fail('UNAVAILABLE', '額度模組目前無法使用')
    const data = await u.load()
    return fmtJson(data)
  }

  async function handleNavigate({ page = '', url = '', folder = '' } = {}) {
    if (page && !NAV_SET.has(page)) {
      throw fail('BAD_PAGE', `找不到頁面「${page}」，可用頁面：${NAV_PAGES.join('、')}`)
    }
    if (url && !/^https?:\/\//i.test(String(url).trim())) {
      throw fail('BAD_URL', '網址必須以 http:// 或 https:// 開頭')
    }
    if (folder) {
      const abs = resolvePath('', folder)
      if (!fs.existsSync(abs)) throw fail('NO_FOLDER', `找不到資料夾：${folder}`)
      return await deps.navigate({ folder: abs })
    }
    return await deps.navigate({ page: String(page || ''), url: String(url || '').trim() })
  }

  async function miroxenApi(mx, endpoint, opts = {}) {
    const info = mx.api()
    if (!info?.running || !info.port) throw fail('NOT_RUNNING', 'Miroxen 引擎尚未啟動')
    const headers = { ...(opts.headers || {}), Authorization: `Bearer ${info.key}` }
    const res = await fetch(`http://127.0.0.1:${info.port}${endpoint}`, {
      ...opts,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs || 15_000)
    })
    if (!res.ok) {
      let msg = `Miroxen 回應失敗（HTTP ${res.status}）`
      try {
        const j = await res.json()
        if (j?.error?.message) msg = String(j.error.message).slice(0, 200)
      } catch { /* ignore */ }
      throw fail('MIROXEN_HTTP', msg)
    }
    return opts.raw ? Buffer.from(await res.arrayBuffer()) : res.json()
  }

  async function fileToDataUrl(rawPath) {
    const abs = resolvePath('', rawPath)
    if (!abs || !fs.existsSync(abs)) throw fail('NO_FILE', `找不到參考圖：${rawPath}`)
    const stat = await fsp.stat(abs)
    if (stat.size > 20 * 1024 * 1024) throw fail('TOO_LARGE', `參考檔超過 20 MB：${path.basename(abs)}`)
    const ext = path.extname(abs).toLowerCase()
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[ext] || 'image/png'
    return `data:${mime};base64,${(await fsp.readFile(abs)).toString('base64')}`
  }

  function pickMiroxenModel(modelsList, kind, wanted) {
    const rows = Array.isArray(modelsList) ? modelsList : []
    if (wanted) {
      const hit = rows.find((m) => m.id === wanted)
      if (hit) return hit.id
    }
    if (kind === 'video') {
      return rows.find((m) => m.id === 'minimax-h3' || m.type === 'video')?.id || 'minimax-h3'
    }
    return rows.find((m) => m.id === 'qwen-image-2.1-turbo')?.id
      || rows.find((m) => m.id === 'qwen-image-2.1')?.id
      || rows.find((m) => m.type === 'image')?.id
      || 'qwen-image-2.1-turbo'
  }

  async function buildMiroxenJobBody(mx, opts) {
    const kind = opts.type === 'video' ? 'video' : 'image'
    let prompt = String(opts.prompt || '').trim()
    if (!prompt) throw fail('EMPTY_PROMPT', '請提供生成提示詞（prompt）')
    if (kind === 'image' && opts.transparent) {
      prompt = `This is an RGBA image with transparency. ${prompt} The background is transparent.`
    }
    const mRes = await miroxenApi(mx, '/v1/models')
    const model = pickMiroxenModel(mRes?.data, kind, String(opts.model || '').trim())
    const sizeRaw = String(opts.size || '').trim()
    const size = sizeRaw && (/^auto$/i.test(sizeRaw) || /^\d{3,4}x\d{3,4}$/i.test(sizeRaw))
      ? sizeRaw.toLowerCase()
      : (kind === 'video' ? '864x480' : '1024x1024')
    const defaultSteps = kind === 'video' ? 30 : (model === 'qwen-image-2.1-turbo' ? 8 : 40)
    const steps = Number.isInteger(Number(opts.steps)) && Number(opts.steps) > 0 ? Number(opts.steps) : defaultSteps
    const seed = Number.isSafeInteger(Number(opts.seed)) && Number(opts.seed) >= -1 ? Number(opts.seed) : -1
    const body = { type: kind, model, prompt: prompt.slice(0, 8000), size, steps, seed }
    const refs = Array.isArray(opts.reference_images) ? opts.reference_images.slice(0, 4) : []
    if (kind === 'image') {
      body.cfg_scale = Number.isFinite(Number(opts.cfg_scale)) ? Number(opts.cfg_scale) : 4
      if (opts.negative_prompt) body.negative_prompt = String(opts.negative_prompt).slice(0, 1000)
      if (refs.length) body.images = await Promise.all(refs.map(fileToDataUrl))
    } else {
      const f = Number(opts.num_frames) || 73
      body.num_frames = Math.ceil((Math.max(22, f) - 5) / 17) * 17 + 5
      if (refs[0]) body.first_frame = await fileToDataUrl(refs[0])
      if (refs[1]) body.last_frame = await fileToDataUrl(refs[1])
    }
    return body
  }

  async function resolveMiroxenOutput(mx, job, savePath) {
    const ext = job.type === 'video' ? '.mp4' : '.png'
    const outDir = await mx.openOutput()
    const rawUrl = String(job.result?.url || '')
    const urlBase = path.basename(rawUrl.split('?')[0] || '')
    const targetPath = savePath
      ? resolvePath('', savePath)
      : path.join(outDir, urlBase && /\.[a-z0-9]{2,5}$/i.test(urlBase) ? urlBase : `${job.id}${ext}`)
    if (!fs.existsSync(targetPath) && rawUrl.startsWith('/')) {
      const bytes = await miroxenApi(mx, rawUrl, { raw: true, timeoutMs: 60_000 })
      await fsp.mkdir(path.dirname(targetPath), { recursive: true })
      await fsp.writeFile(targetPath, bytes)
    }
    return targetPath
  }

  async function handleImagegen(args = {}) {
    const mx = deps.miroxen?.()
    if (!mx) throw fail('UNAVAILABLE', '此平台或環境未啟用本機「生成圖片影像」（Miroxen）引擎')
    const action = String(args.action || 'status')
    if (action === 'status') {
      const st = await mx.status({ checkUpdate: false })
      const summary = {
        gpuReady: st.gpuReady,
        installed: st.installed,
        version: st.version,
        running: st.running,
        downloadedModels: (st.models || []).filter((m) => m.downloaded).map((m) => ({ key: m.key, label: m.label }))
      }
      if (st.running) {
        const [modelsRes, sysRes, jobsRes] = await Promise.all([
          miroxenApi(mx, '/v1/models').catch(() => null),
          miroxenApi(mx, '/v1/system').catch(() => null),
          miroxenApi(mx, '/v1/jobs').catch(() => null)
        ])
        summary.loadedModels = (modelsRes?.data || []).map((m) => ({ id: m.id, type: m.type, loaded: Boolean(m.loaded) }))
        summary.queueLength = sysRes?.queue_length ?? 0
        summary.recentJobs = (jobsRes?.data || []).slice(0, 5).map((j) => ({ id: j.id, type: j.type, status: j.status, prompt: String(j.prompt || '').slice(0, 80) }))
      }
      return fmtJson(summary)
    }
    if (action === 'start') {
      await mx.start()
      const mRes = await miroxenApi(mx, '/v1/models').catch(() => ({ data: [] }))
      return fmtJson({ ok: true, action: 'started', models: (mRes?.data || []).map((m) => ({ id: m.id, type: m.type, loaded: Boolean(m.loaded) })) })
    }
    if (action === 'stop') {
      await mx.stop()
      return fmtJson({ ok: true, action: 'stopped' })
    }
    if (action === 'jobs') {
      if (!mx.isRunning()) return fmtJson({ running: false, jobs: [] })
      if (args.job_id) {
        const job = await miroxenApi(mx, `/v1/jobs/${encodeURIComponent(String(args.job_id))}`)
        return fmtJson(job)
      }
      const list = await miroxenApi(mx, '/v1/jobs')
      return fmtJson({ jobs: (list?.data || []).slice(0, 10) })
    }
    if (action === 'cancel') {
      if (!args.job_id) throw fail('MISSING_ID', '請提供要取消的 job_id')
      const job = await miroxenApi(mx, `/v1/jobs/${encodeURIComponent(String(args.job_id))}`, { method: 'DELETE' })
      return fmtJson({ ok: true, job })
    }
    if (action === 'generate') {
      if (!mx.isRunning()) await mx.start()
      const body = await buildMiroxenJobBody(mx, args)
      const created = await miroxenApi(mx, '/v1/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: 120_000
      })
      if (args.wait === false) {
        return fmtJson({ ok: true, queued: true, jobId: created.id, type: created.type, model: body.model, status: created.status })
      }
      const deadline = Date.now() + (body.type === 'video' ? 15 : 8) * 60_000
      let job = created
      while (Date.now() < deadline && !['succeeded', 'failed', 'cancelled'].includes(job.status)) {
        await new Promise((r) => setTimeout(r, 1200))
        job = await miroxenApi(mx, `/v1/jobs/${encodeURIComponent(job.id)}`)
      }
      if (job.status !== 'succeeded') {
        throw fail('MIROXEN_FAILED', job?.error?.message || `生成未完成（狀態：${job.status}）`)
      }
      const outputPath = await resolveMiroxenOutput(mx, job, args.save_path)
      return fmtJson({
        ok: true,
        jobId: job.id,
        type: job.type,
        model: body.model,
        size: body.size,
        seconds: job.result?.seconds,
        seed: job.result?.seed ?? body.seed,
        outputPath,
        hint: job.type === 'video'
          ? '請呼叫 show_file 附上這支影片卡片給使用者預覽。'
          : '請用 image 的 show 把這張本機生成的圖片放進回答給使用者看。'
      })
    }
    throw fail('BAD_ACTION', `不支援的 imagegen 動作：${action}`)
  }

  return {
    help: handleHelp,
    settings: handleSettings,
    aiSetup: handleAiSetup,
    update: handleUpdate,
    localSi: handleLocalSi,
    transcribe: handleTranscribe,
    tts: handleTts,
    translate: handleTranslate,
    system: handleSystem,
    usage: handleUsage,
    imagegen: handleImagegen,
    navigate: handleNavigate
  }
}

module.exports = { createAppBridge }
