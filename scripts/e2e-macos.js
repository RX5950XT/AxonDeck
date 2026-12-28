'use strict'

/**
 * macOS 打包版巡檢（只在 macOS CI runner 上跑；沒有實體 Mac 時的「代打手」）。
 *
 * 開起打包好的 AxonDeck.app，逐頁切換並：
 *  - 每頁截圖（主程序 capturePage，不需要螢幕錄製權限）＋整個螢幕截圖（screencapture）
 *  - 收集每個 renderer 的未捕捉例外與 console.error
 *  - 檔案頁：麵包屑、分頁標題、上一層按鈕真的走 POSIX 路徑
 *  - 終端機：真的開一顆 zsh 跑指令讀回輸出
 *  - 呼叫一批唯讀 IPC，記錄哪些在 macOS 回錯
 * 輸出：<out>/report.json、<out>/*.png。截圖交給人（或 AI）看版面；硬性失敗只有例外與核心檢查。
 *
 * 用法：node scripts/e2e-macos.js --arch arm64 --out e2e-out
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { tempDir, removeTree } = require('./lib/test-temp')
const { NAV_PAGES } = require('./lib/nav-pages')

const ROOT = path.join(__dirname, '..')
const RENDER_PORT = 9338
const MAIN_PORT = 9339
const argOf = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const ARCH = argOf('--arch', process.arch)
/** 加上 --local-ai 才跑：真的下載 llama.cpp（Metal）＋Qwen3-ASR 聽寫 `say` 的英文，再下載 Breeze 生成一段語音（約 4.6 GB 下載） */
const LOCAL_AI = process.argv.includes('--local-ai')
const OUT = path.resolve(argOf('--out', path.join(ROOT, 'e2e-out')))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 唯讀、不帶參數、不連網也不改狀態的 IPC（逐一呼叫，看 macOS 上哪個回錯） */
const READ_ONLY_IPC = [
  'screenTranslate.status', 'pdfTranslate.status', 'appInstaller.status', 'cloudTts.status', 'breeze.status',
  'engine.status', 'models.status', 'tts.listVoices', 'system.getStartup', 'system.gpuCapability', 'update.status',
  'usage.load', 'agy.status', 'terminal.catalog', 'terminal.list', 'terminal.hostState',
  'workspace.listProjects', 'workspace.listPorts', 'workspace.extensionShortcuts', 'ccswitch.catalog',
  'ccswitch.claudeSource', 'ccswitch.openCodeConfig', 'ccswitch.mcpHomes', 'ccswitch.skillHomes',
  'sysmon.status', 'sysmon.appResources', 'sysmon.inventory', 'sysmon.stressStatus', 'sysmon.fanList', 'sysmon.ocStatus',
  'screentime.status', 'hfmodels.list', 'hfmodels.hardware', 'hfmodels.tokenStatus', 'hfmodels.runtimeStatus',
  'hfmodels.device', 'hfmodels.dashboard', 'sttArchive.recordings', 'sttArchive.transcripts', 'sttArchive.fileTranscripts',
  'dictation.status', 'dictation.dictionary', 'chat.list', 'chat.folders', 'chat.providerOptions', 'explorer.bootstrap',
  'explorer.driveInfo'
]

class Cdp {
  constructor(url, label) {
    this.url = url
    this.label = label
    this.id = 0
    this.pending = new Map()
    this.problems = []
  }

  async connect(domains = ['Runtime']) {
    this.ws = new WebSocket(this.url)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', () => reject(new Error(`CDP 連不上：${this.label}`)), { once: true })
    })
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails
        this.problems.push({ kind: 'exception', text: d.exception?.description || d.text, url: d.url || '' })
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.problems.push({ kind: 'console.error', text: msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ') })
      }
      const wait = msg.id && this.pending.get(msg.id)
      if (!wait) return
      this.pending.delete(msg.id)
      clearTimeout(wait.timer)
      if (msg.error) wait.reject(new Error(msg.error.message))
      else wait.resolve(msg.result)
    })
    for (const domain of domains) await this.send(`${domain}.enable`)
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 逾時：${method}`)) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression, timeoutMs = 30000) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    return res.result?.value
  }

  close() {
    for (const wait of this.pending.values()) clearTimeout(wait.timer)
    try { this.ws.close() } catch { /* 已關 */ }
  }
}

const getJson = async (port, p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json()

async function waitFor(fn, ms, label) {
  const deadline = Date.now() + ms
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) { lastError = err }
    await sleep(250)
  }
  throw new Error(`逾時：${label}${lastError ? `（${lastError.message}）` : ''}`)
}

function seedUserData(userData, seed) {
  fs.mkdirSync(path.join(seed, 'sub folder', '深層'), { recursive: true })
  fs.writeFileSync(path.join(seed, 'hello.txt'), 'hello from AxonDeck e2e\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# 測試\n\n[子資料夾](sub%20folder/)\n')
  fs.writeFileSync(path.join(seed, 'sub folder', 'it\'s.json'), '{"ok":true}\n')
  fs.mkdirSync(userData, { recursive: true })
  fs.writeFileSync(path.join(userData, 'explorer.json'), JSON.stringify({ uffsAuto: false, lastPath: path.join(seed, 'sub folder'), view: 'list' }))
}

/** 用量統計在另一條執行緒裡叫原生程式掃：放一份假的 Claude 對話，要真的算得出來。會寫家目錄，所以只在 CI 跑 */
async function codeUsageCheck(probe, check) {
  if (!process.env.CI) return
  const dir = path.join(os.homedir(), '.claude', 'projects', 'axondeck-e2e')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'e2e.jsonl'), `${JSON.stringify({
    type: 'assistant', timestamp: new Date().toISOString(), requestId: 'req_e2e', sessionId: 'e2e',
    message: { id: 'msg_e2e', role: 'assistant', model: 'claude-opus-4-5', usage: { input_tokens: 1200, output_tokens: 345 } }
  })}\n`)
  const res = await probe.eval(`(async () => {
    const A = window.electronAPI.codeusage
    const sync = await A.sync()
    const stats = await A.stats({ range: '24h' })
    return { sync: sync?.ok, error: sync?.error || stats?.error, output: stats?.data?.summary?.output }
  })()`, 90000).catch((err) => ({ error: err.message }))
  removeTree(dir)
  check('用量統計掃得到對話並算出 token', res.output === 345, JSON.stringify(res).slice(0, 300))
}

/** 走 App 自己的下載→解壓→啟動 llama-server 流程，聽寫 macOS `say` 產生的英文錄音 */
async function localAsrCheck(probe, mainCdp, tmp, check, report) {
  const call = (body, ms) => probe.eval(`(async () => { try { return { ok: true, r: await (async () => { ${body} })() } }
    catch (e) { return { ok: false, error: String(e && e.message || e) } } })()`, ms).catch((err) => ({ ok: false, error: err.message }))
  report.localAi = {}
  for (const key of ['llamaruntime', 'qwen3asr']) {
    const t0 = Date.now()
    const res = await call(`return window.electronAPI.models.download(${JSON.stringify(key)})`, 15 * 60000)
    report.localAi[key] = { ...res, ms: Date.now() - t0 }
    console.log(`[e2e-macos] AI    下載 ${key} ${Date.now() - t0}ms ${JSON.stringify(res).slice(0, 300)}`)
  }
  const status = await call('return window.electronAPI.models.status()', 30000)
  const installed = (key) => Boolean(status.r?.models?.[key]?.downloaded)
  check('llama.cpp（Metal）下載並解壓', installed('llamaruntime'), JSON.stringify(status.r?.models?.llamaruntime ?? status).slice(0, 300))
  check('Qwen3-ASR 模型下載', installed('qwen3asr'))
  const audio = path.join(fs.realpathSync(tmp), 'speech.aiff')
  try { execFileSync('/usr/bin/say', ['-o', audio, 'Hello world. This is a speech recognition test on a Mac.'], { timeout: 60000 }) }
  catch (err) { check('產生測試錄音（say）', false, err.message); return }
  const t0 = Date.now()
  const res = await call(`return window.electronAPI.localAsr.transcribeFile({ filePath: ${JSON.stringify(audio)}, lang: 'en' })`, 10 * 60000)
  const text = JSON.stringify(res.r ?? res)
  report.localAi.transcribe = { ...res, ms: Date.now() - t0 }
  console.log(`[e2e-macos] AI    聽寫 ${Date.now() - t0}ms ${text.slice(0, 400)}`)
  check('本機語音轉文字（llama.cpp Metal）聽得懂', /hello/i.test(text) && /test/i.test(text), text.slice(0, 300))
  // 跟語音轉文字頁做完一樣放掉聽寫模型，不跟後面的 Breeze 搶記憶體（arm64 runner 只有 7 GB）
  const released = await call("return window.electronAPI.engine.release('file')", 60000)
  check('聽寫模型用完放得掉', released.r?.unloaded === true, JSON.stringify(released).slice(0, 300))
  await localTtsCheck(mainCdp, call, check, report)
}

/**
 * 語音生成期間每分鐘記一次進度與資源，逾時才分得出是慢（秒數有在動）還是卡住（秒數不動）。
 * 進度在主程序直接收：arm64 runner 的 CPU 被 Breeze 吃滿時，功能頁整段沒回應，問頁面問不到。
 */
async function watchTts(mainCdp, timeline) {
  const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000 }).trim() } catch (err) { return err.message } }
  const t0 = Date.now()
  await mainCdp.eval(`(() => {
    const m = process.mainModule
    const breeze = m.require(m.require('path').join(m.require('electron').app.getAppPath(), 'src', 'main', 'breeze-tts', 'index.js'))
    const t0 = Date.now()
    globalThis.__e2eTts = []
    breeze.init({ send: (channel, p) => {
      if (channel === 'breeze:progress') globalThis.__e2eTts.push([Math.round((Date.now() - t0) / 1000), p.phase, p.seconds])
    } })
  })()`)
  const timer = setInterval(async () => {
    const progress = await mainCdp.eval('globalThis.__e2eTts.slice(-1)[0] || null').catch((err) => ({ error: err.message }))
    const server = run('/bin/ps', ['-axo', 'pid,pcpu,rss,command']).split('\n').filter((l) => l.includes('breeze-server')).map((l) => l.trim().slice(0, 60))
    const row = { sec: Math.round((Date.now() - t0) / 1000), progress, server, swap: run('/usr/sbin/sysctl', ['-n', 'vm.swapusage']) }
    timeline.push(row)
    console.log(`[e2e-macos] AI    生成中 ${JSON.stringify(row)}`)
  }, 60000)
  return () => clearInterval(timer)
}

/** 抓某個程序的呼叫堆疊，看停在哪 */
function sampleProcess(pattern, file) {
  try {
    const pid = execFileSync('/usr/bin/pgrep', ['-n', '-f', pattern], { encoding: 'utf8', timeout: 10000 }).trim()
    execFileSync('/usr/bin/sample', [pid, '5', '-file', path.join(OUT, file)], { timeout: 60000, stdio: 'ignore' })
  } catch (err) { console.log(`[e2e-macos] AI    抓不到 ${pattern} 的堆疊：${err.message}`) }
}

/** 發版時這支跟 release-macos 同時開跑，latest-mac.yml 要等那邊打包完才會上傳：先等它出現再驗 */
async function waitForMacUpdateInfo() {
  const url = 'https://github.com/RX5950XT/AxonDeck/releases/latest/download/latest-mac.yml'
  const deadline = Date.now() + 20 * 60000
  while (Date.now() < deadline) {
    const status = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30000) }).then((r) => r.status, (err) => err.message)
    if (status === 200) return
    console.log(`[e2e-macos] 等最新 Release 的 latest-mac.yml（${status}）`)
    await sleep(30000)
  }
}

/** 語音生成：App 自己下載 macOS 版 Breeze＋模型（約 3.6 GB）。runner 的虛擬 GPU 跑 Metal 必掛，正好驗「自動改 CPU 重試」 */
async function localTtsCheck(mainCdp, call, check, report) {
  for (const key of ['breezeruntime', 'breezetts2q8']) {
    const t0 = Date.now()
    const res = await call(`const r = await window.electronAPI.models.download(${JSON.stringify(key)}); return r?.models?.[${JSON.stringify(key)}]`, 20 * 60000)
    report.localAi[key] = { ...res, ms: Date.now() - t0 }
    console.log(`[e2e-macos] AI    下載 ${key} ${Date.now() - t0}ms ${JSON.stringify(res).slice(0, 300)}`)
  }
  const t0 = Date.now()
  const timeline = []
  const stopWatch = await watchTts(mainCdp, timeline)
  // 直接叫主程序生成：arm64 runner 的虛擬 GPU 被 Metal 弄掛後，功能頁會整段沒回應，
  // 有一次聲音 811 秒就好了、頁面卻一直沒把結果交回來，白等到逾時
  const res = await mainCdp.eval(`(async () => {
    const m = process.mainModule
    const breeze = m.require(m.require('path').join(m.require('electron').app.getAppPath(), 'src', 'main', 'breeze-tts', 'index.js'))
    const d = await breeze.generate({ mode: 'design', reqId: 'e2e-tts',
      text: '你好，這是 AxonDeck 在 Mac 上的語音測試。', instruction: '溫柔知性的年輕女性，聲音清澈柔和，語速適中。' })
    return { audioChars: d.audioBase64.length, backend: (await breeze.status()).backend }
  })()`, 30 * 60000).then((r) => ({ ok: true, r }), (err) => ({ ok: false, error: err.message }))
  stopWatch()
  if (!res.ok) sampleProcess('breeze-server', 'breeze-sample.txt')
  const page = await call('return document.visibilityState', 30000)
  console.log(`[e2e-macos] AI    生成完功能頁有沒有回應 ${JSON.stringify(page)}`)
  if (!page.ok) {
    sampleProcess('type=renderer', 'renderer-sample.txt')
    sampleProcess('type=gpu-process', 'gpu-sample.txt')
  }
  const progress = await mainCdp.eval('globalThis.__e2eTts').catch((err) => err.message)
  report.localAi.tts = { ...res, ms: Date.now() - t0, timeline, progress }
  console.log(`[e2e-macos] AI    生成進度［秒，階段，已出聲秒數］ ${JSON.stringify(progress).slice(0, 1500)}`)
  console.log(`[e2e-macos] AI    語音生成 ${Date.now() - t0}ms ${JSON.stringify(res).slice(0, 400)}`)
  // 24 kHz 16-bit 一秒 48000 bytes，base64 再乘 4/3：至少一秒聲音
  check('本機語音生成（Breeze，Metal 掛掉自動改 CPU）', (res.r?.audioChars || 0) > 64000, JSON.stringify(res.r ?? res).slice(0, 300))
}

async function main() {
  if (process.platform !== 'darwin') {
    console.error('[e2e-macos] 只能在 macOS 跑')
    process.exit(1)
  }
  const appDir = path.join(ROOT, 'dist', ARCH === 'arm64' ? 'mac-arm64' : 'mac', 'AxonDeck.app')
  const bin = path.join(appDir, 'Contents', 'MacOS', 'AxonDeck')
  if (!fs.existsSync(bin)) throw new Error(`找不到 ${bin}（先跑 pack-macos.js）`)
  if (fs.existsSync(OUT)) removeTree(OUT)
  fs.mkdirSync(OUT, { recursive: true })

  const tmp = tempDir('macos-e2e-')
  // macOS 的 $TMPDIR 在 /var → /private/var 符號連結底下：用 realpath，跟 App 看到的一致
  const seed = path.join(fs.realpathSync(tmp), 'seed folder')
  const userData = path.join(tmp, 'userdata')
  seedUserData(userData, seed)

  const report = { arch: ARCH, os: os.release(), checks: [], ipc: [], problems: [], screenshots: [] }
  const check = (name, ok, detail = '') => {
    report.checks.push({ name, ok: Boolean(ok), detail })
    console.log(`[e2e-macos] ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  }

  let appLog = ''
  const child = spawn(bin, [`--inspect=127.0.0.1:${MAIN_PORT}`, `--remote-debugging-port=${RENDER_PORT}`, `--user-data-dir=${userData}`], {
    env: { ...process.env, AXONDECK_NO_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', (d) => { appLog += d })
  child.stderr.on('data', (d) => { appLog += d })
  const clients = []
  try {
    const mainTarget = await waitFor(async () => (await getJson(MAIN_PORT, '/json/list'))[0], 40000, '主程序 inspector')
    const mainCdp = new Cdp(mainTarget.webSocketDebuggerUrl, 'main')
    await mainCdp.connect()
    clients.push(mainCdp)
    const hostTarget = await waitFor(async () => (await getJson(RENDER_PORT, '/json/list')).find((t) => t.url.includes('host=1')), 40000, '主視窗')
    const host = new Cdp(hostTarget.webSocketDebuggerUrl, 'host')
    await host.connect(['Runtime', 'Log'])
    clients.push(host)

    const pageClients = new Map()
    const pageClient = async (page) => {
      if (pageClients.has(page)) return pageClients.get(page)
      const target = await waitFor(async () => (await getJson(RENDER_PORT, '/json/list'))
        .find((t) => /[?&]page=/.test(t.url) && new URL(t.url).searchParams.get('page') === page), 30000, `功能頁 ${page}`)
      const client = new Cdp(target.webSocketDebuggerUrl, page)
      await client.connect(['Runtime', 'Log'])
      clients.push(client)
      pageClients.set(page, client)
      await waitFor(() => client.eval('document.readyState === "complete" && Boolean(window.electronAPI)'), 30000, `${page} 載入`)
      return client
    }

    /** 主程序抓某一頁的畫面：不需要螢幕錄製權限，WebContentsView 被遮住也拍得到 */
    const shoot = async (name, page) => {
      const b64 = await mainCdp.eval(`(() => {
        const { webContents } = process.mainModule.require('electron')
        const want = ${JSON.stringify(page || '')}
        const wc = webContents.getAllWebContents().find((w) => {
          const url = w.getURL()
          return want ? new RegExp('[?&]page=' + want + '(&|$)').test(url) : url.includes('host=1')
        })
        return wc ? wc.capturePage(undefined, { stayHidden: true, stayAwake: true }).then((img) => img.toPNG().toString('base64')) : ''
      })()`).catch(() => '')
      if (!b64) return
      const file = `${name}.png`
      fs.writeFileSync(path.join(OUT, file), Buffer.from(b64, 'base64'))
      report.screenshots.push(file)
    }
    const screen = (name) => {
      try {
        execFileSync('/usr/sbin/screencapture', ['-x', path.join(OUT, `${name}.png`)], { timeout: 10000 })
        report.screenshots.push(`${name}.png`)
      } catch { /* runner 沒螢幕錄製權限就算了 */ }
    }

    await sleep(4000)
    await shoot('00-shell')
    screen('00-screen')

    for (const page of NAV_PAGES) {
      await host.eval(`document.querySelector('.nav-tab[data-page="${page}"]')?.click()`)
      const shown = await waitFor(() => host.eval(`document.body.dataset.mainPage === '${page}' && !document.body.dataset.pendingPage`), 30000, `切到 ${page}`)
        .then(() => true, () => false)
      check(`切換到 ${page}`, shown)
      if (!shown) continue
      await pageClient(page).catch((err) => check(`${page} 頁連得上`, false, err.message))
      await sleep(3000)
      await shoot(`page-${page}`, page)
    }
    screen('01-screen-last-page')

    // ── 唯讀 IPC 逐一呼叫 ──
    const probe = await pageClient(NAV_PAGES.includes('settings') ? 'settings' : NAV_PAGES[0])
    for (const name of READ_ONLY_IPC) {
      const result = await probe.eval(`(async () => {
        const fn = ${name.split('.').reduce((acc, key) => `${acc}?.[${JSON.stringify(key)}]`, 'window.electronAPI')}
        if (typeof fn !== 'function') return { missing: true }
        try {
          const r = await Promise.race([fn(), new Promise((res) => setTimeout(() => res({ timeout: true }), 15000))])
          if (r && r.timeout) return { timeout: true }
          if (r && typeof r === 'object' && 'ok' in r && !r.ok) return { error: r.error?.message || r.error?.code || JSON.stringify(r.error || r).slice(0, 200) }
          return { ok: true, sample: JSON.stringify(r)?.slice(0, 300) }
        } catch (e) { return { error: String(e && e.message || e) } }
      })()`).catch((err) => ({ error: err.message }))
      report.ipc.push({ name, ...result })
      if (!result.ok) console.log(`[e2e-macos] IPC   ${name}: ${JSON.stringify(result)}`)
    }

    // ── 檔案頁：POSIX 路徑的麵包屑／分頁標題／上一層 ──
    await host.eval('document.querySelector(\'.nav-tab[data-page="explorer"]\')?.click()')
    const ex = await pageClient('explorer')
    await sleep(1500)
    const exState = await ex.eval(`({
      crumbs: [...document.querySelectorAll('#exCrumbs button, #exCrumbs a, #exCrumbs span')].map((e) => e.textContent.trim()).filter(Boolean),
      tab: document.querySelector('#exTabStrip [aria-selected="true"]')?.textContent.trim() || '',
      rows: document.querySelectorAll('#exList .ex-row').length
    })`)
    check('檔案頁麵包屑拆成多段', exState.crumbs.length >= 3 && exState.crumbs.includes('sub folder'), JSON.stringify(exState.crumbs))
    check('檔案頁分頁標題是資料夾名', exState.tab.includes('sub folder'), exState.tab)
    check('檔案頁列出內容', exState.rows >= 2, `rows=${exState.rows}`)
    await shoot('explorer-sub-folder', 'explorer')
    await ex.eval('document.getElementById("exUpBtn")?.click()')
    const upOk = await waitFor(() => ex.eval(`[...document.querySelectorAll('#exCrumbs *')].some((e) => e.textContent.trim() === ${JSON.stringify(path.basename(seed))})
      && document.querySelectorAll('#exList .ex-row').length >= 3`), 10000, '上一層').then(() => true, () => false)
    check('檔案頁「上一層」回到父資料夾', upOk)
    await shoot('explorer-parent', 'explorer')

    // ── 終端機：真的開 zsh 讀回輸出（每一步各自計時，卡住時看得出卡在哪） ──
    const termStep = (label, body) => probe.eval(`(async () => {
      const t0 = Date.now()
      const r = await Promise.race([(async () => { ${body} })(), new Promise((res) => setTimeout(() => res({ __timeout: true }), 20000))])
      return { r, ms: Date.now() - t0 }
    })()`).then(({ r, ms }) => {
      report.terminal.push({ step: label, ms, result: JSON.stringify(r).slice(0, 1500) })
      console.log(`[e2e-macos] TERM  ${label} ${ms}ms ${JSON.stringify(r).slice(0, 300)}`)
      return r
    }).catch((err) => {
      report.terminal.push({ step: label, error: err.message })
      return { __error: err.message }
    })
    report.terminal = []
    const created = await termStep('create', `return window.electronAPI.terminal.create({ shell: 'zsh', cwd: ${JSON.stringify(seed)}, title: 'e2e' })`)
    const termId = created?.data?.id || created?.data?.meta?.id || ''
    let termText = ''
    if (termId) {
      await termStep('open', `return window.electronAPI.terminal.open(${JSON.stringify(termId)}, 100, 30)`)
      await sleep(3000)
      await termStep('write', `return window.electronAPI.terminal.write(${JSON.stringify(termId)}, 'echo AXON_$((40+2)) && pwd\\r')`)
      await sleep(3000)
      const snap = await termStep('snapshot', `return window.electronAPI.terminal.open(${JSON.stringify(termId)}, 100, 30)`)
      termText = JSON.stringify(snap)
      await termStep('delete', `return window.electronAPI.terminal.delete(${JSON.stringify(termId)})`)
    }
    check('終端機 zsh 跑得起來並回傳輸出', termText.includes('AXON_42'), termId ? '' : `create 失敗：${JSON.stringify(created).slice(0, 300)}`)
    check('終端機工作目錄是指定資料夾', termText.includes(path.basename(seed)), termText.slice(-300))
    if (!termText.includes('AXON_42')) {
      // 留證據：終端機背景程序有沒有起來、資料夾長怎樣
      const diag = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000 }) } catch (e) { return String(e.message) } }
      report.terminalDiag = {
        ps: diag('/bin/ps', ['-axo', 'pid,ppid,command']).split('\n').filter((l) => /host\.js|AxonDeck|axondeck-term/.test(l)).join('\n'),
        hostDir: diag('/bin/ls', ['-laR', path.join(userData, 'terminal-host')]).slice(0, 6000),
        sockets: diag('/bin/ls', ['-la', process.env.TMPDIR || '/tmp']).split('\n').filter((l) => /ad-term/.test(l)).join('\n')
      }
    }

    await codeUsageCheck(probe, check)

    // CDP 裡的 mainModule 是 electron 啟動殼，相對路徑會從工作目錄找：用 app 路徑組絕對路徑（跟 main.js 拿到的是同一份模組）
    const manualUpdate = await mainCdp.eval(`(() => { const m = process.mainModule; return m.require(m.require('path').join(m.require('electron').app.getAppPath(), 'src', 'main', 'updater.js')).isMacManualUpdate() })()`).catch((e) => String(e.message))
    check('ad-hoc 簽章版更新改走手動下載 DMG（Squirrel.Mac 不收）', manualUpdate === true, String(manualUpdate))

    // 放在等更新資訊前面：等的時間多半被本機 AI 測試吃掉
    if (LOCAL_AI) await localAsrCheck(probe, mainCdp, tmp, check, report)

    await waitForMacUpdateInfo()
    // 收得到更新：把這份當成 0.0.1 跟 GitHub 最新 Release 的 latest-mac.yml 比，要跳出新版，而且按鈕會開的 DMG 網址真的存在
    const upd = await mainCdp.eval(`(async () => {
      const m = process.mainModule
      const path = m.require('path')
      const root = m.require('electron').app.getAppPath()
      const au = m.require(path.join(root, 'node_modules', 'electron-updater')).autoUpdater
      au.currentVersion = new (au.currentVersion.constructor)('0.0.1')
      const up = m.require(path.join(root, 'src', 'main', 'updater.js'))
      return await up.check()
    })()`, 60000).catch((e) => ({ error: String(e.message) }))
    const dmgUrl = upd?.version ? `https://github.com/RX5950XT/AxonDeck/releases/download/v${upd.version}/AxonDeck-${upd.version}-${ARCH}.dmg` : ''
    const dmgStatus = dmgUrl ? await fetch(dmgUrl, { method: 'HEAD', redirect: 'follow' }).then((r) => r.status, (e) => String(e.message)) : 'no-url'
    check('舊版收得到 GitHub 最新版更新，DMG 下載網址存在', upd?.state === 'available' && upd?.manual === true && dmgStatus === 200,
      JSON.stringify({ state: upd?.state, version: upd?.version, manual: upd?.manual, message: upd?.message, error: upd?.error, dmgUrl, dmgStatus }))

    // ── 例外彙整 ──
    for (const c of clients) for (const p of c.problems) report.problems.push({ where: c.label, ...p })
    const fatal = report.problems.filter((p) => p.kind === 'exception')
    check('所有頁面沒有未捕捉例外', fatal.length === 0, fatal.map((p) => `${p.where}: ${p.text.split('\n')[0]}`).join(' | '))
  } finally {
    for (const c of clients) c.close()
    try { child.kill('SIGTERM') } catch { /* 已結束 */ }
    await sleep(1500)
    try { child.kill('SIGKILL') } catch { /* 已結束 */ }
    fs.writeFileSync(path.join(OUT, 'app.log'), appLog)
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2))
    removeTree(tmp)
  }
  const failed = report.checks.filter((c) => !c.ok)
  const ipcBad = report.ipc.filter((r) => !r.ok)
  console.log(`\n[e2e-macos] 檢查 ${report.checks.length - failed.length}/${report.checks.length} 通過；IPC ${report.ipc.length - ipcBad.length}/${report.ipc.length} 正常；截圖 ${report.screenshots.length} 張 → ${OUT}`)
  if (failed.length) process.exit(1)
}

main().catch((err) => {
  console.error('[e2e-macos]', err?.stack || err)
  process.exit(1)
})
