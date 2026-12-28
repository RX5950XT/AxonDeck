'use strict'

/**
 * macOS 實機／CI 整合冒煙測試（只在 macOS runner 上跑）。
 *
 * 驗證項目：
 *  1. 原生 Rust `axondeck-probe` Mach-O 執行檔（list-dir / dir-size / disk-tree / search / statusline）
 *  2. macOS 平台層（PATH、listVolumes、JXA）
 *  3. 系統監控 `darwin-probe`（真實取樣回傳 CPU/RAM/程序＋靜態硬體資訊）
 *  4. 使用時長 `observer-darwin`（真實 HIDIdleTime / 前景 App 取樣）
 *  5. Apple Silicon / Intel `gpu-capability` 真實偵測（Metal / 統一記憶體）
 *  6. 檔案總管：paths、drives、Spotlight `mdfind`、Finder 選單
 *  7. 終端機：macOS shell 清單（zsh 預設）與真實 `@lydell/node-pty` 啟動 `/bin/zsh` 讀回輸出
 *  8. 工作區 `ports.list()`（真實 `lsof`）與 `app-installer/darwin`（真實 `/Applications` 掃描）
 *  9. 打包後的 `AxonDeck.app`：`codesign --verify --deep --strict` + 真實啟動 6 秒無崩潰
 * 10. Axon Computer Use：列視窗、真的在「文字編輯」裡點一下、打中英文、存檔（要「輔助使用」權限，沒有就只驗到錯誤訊息）
 * 11. Axon 喚醒詞：真的下載引擎與模型，用模型附的錄音辨識一次
 * 12. 手勢滑鼠與扭頭跟隨：真的下載執行元件與模型、兩支引擎都載得起來；送滑鼠的那支真的移動游標（CI 沒有鏡頭）
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const { execFileSync, spawn } = require('node:child_process')
const { setTimeout: sleep } = require('node:timers/promises')
const { tempDir, removeTree } = require('./lib/test-temp')

const ROOT = path.join(__dirname, '..')

function parseArch(argv) {
  const idx = argv.indexOf('--arch')
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1]
  return process.arch === 'arm64' ? 'arm64' : 'x64'
}

/** 跟 `axondeck-probe cua` 一問一答；`call` 失敗會丟出它回的錯誤訊息 */
function openCua(probe) {
  const child = spawn(probe, ['cua'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const waiting = new Map()
  let nextId = 0
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line)
    if (message.type) { if (message.type !== 'cursor') console.log('  [cua]', line); return }
    waiting.get(message.id)?.(message)
  })
  const call = (op, payload = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => reject(new Error(`cua ${op} 逾時`)), 20000)
    waiting.set(id, ({ ok, data, error }) => { clearTimeout(timer); if (ok) resolve(data); else reject(new Error(String(error))) })
    child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`)
  })
  return { call, close: () => child.stdin.end() }
}

/** 滑鼠現在在哪 */
const cursorOf = async (cua) => (await cua.call('batch', { actions: [] })).cursor

async function checkCua(probe, tmp) {
  const file = path.join(tmp, 'axon-cua.txt')
  // 先放中文進去：空白檔案的編碼要靠「文字編輯」猜，猜成 ASCII 就存不了中文
  fs.writeFileSync(file, '先放一行中文')
  execFileSync('/usr/bin/open', ['-a', 'TextEdit', file])
  const cua = openCua(probe)
  try {
    // 沒有螢幕錄製權限時 macOS 只給程式名稱；CI 上沒有別的「文字編輯」視窗，用名稱認也不會認錯
    const wanted = process.env.CI ? /axon-cua|TextEdit/ : /axon-cua/
    const find = async () => (await cua.call('list_windows')).windows.find((w) => wanted.test(w.title))
    let target
    for (let i = 0; i < 20 && !(target = await find()); i++) await sleep(500)
    const { windows } = await cua.call('list_windows')
    console.log('  [cua] 視窗', JSON.stringify(windows).slice(0, 600))
    const at = await cursorOf(cua)
    assert.ok(Number.isFinite(at.x) && Number.isFinite(at.y), 'cursor 應有座標')
    assert.deepEqual((await cua.call('desktop_list')).desktops, [])
    if (!target) { console.log('  [cua] 找不到「文字編輯」的視窗（多半是沒有螢幕錄製權限），操作部分未驗'); return }
    const seen = await cua.call('win_elements', { hwnd: target.hwnd })
    if (seen.note) {
      assert.match(seen.note, /輔助使用/, `win_elements 失敗：${seen.note}`)
      console.log('  [cua] 這台沒有「輔助使用」權限，操作部分未驗')
      return
    }
    console.log('  [cua] 元件', JSON.stringify(seen).slice(0, 600))
    await cua.call('arm')
    const done = await cua.call('batch', { actions: [
      { op: 'focus', title: target.title },
      { op: 'click', x: Math.round(target.x + target.width / 2), y: Math.round(target.y + target.height / 2) },
      { op: 'key', combo: 'Cmd+A' },
      { op: 'type', text: 'Axon 你好 123' },
      { op: 'key', combo: 'Cmd+S' },
      { op: 'wait', ms: 800 },
      { op: 'key', combo: 'Cmd+W' }
    ] })
    await cua.call('disarm')
    await sleep(1000)
    assert.equal(fs.readFileSync(file, 'utf8').trim(), 'Axon 你好 123', `打字沒有寫進檔案：${JSON.stringify(done)}`)
  } finally {
    cua.close()
  }
}

async function checkWakeWord(tmp) {
  const studio = path.join(ROOT, 'resources', 'studio', 'axondeck-studio')
  JSON.parse(execFileSync(studio, ['devices'], { encoding: 'utf8' }).trim().split('\n').pop())
  const kwsDir = path.join(tmp, 'kws')
  const wake = require('../src/main/axon/wake-word').createWakeWord({ kwsDir, onWake: () => {}, onStatus: () => {} })
  const status = await wake.install()
  wake.shutdown()
  assert.ok(status.installed, `喚醒詞沒裝好：${JSON.stringify(status)}`)
  const model = path.join(kwsDir, 'model')
  const lib = fs.readdirSync(path.join(kwsDir, 'lib'), { recursive: true }).find((f) => String(f).endsWith('libsherpa-onnx-c-api.dylib'))
  const heard = execFileSync(studio, [
    'kws', '--lib', path.join(kwsDir, 'lib', path.dirname(String(lib))), '--model-dir', model,
    '--keywords-file', path.join(model, 'test_wavs', 'keywords.txt'), '--wav', path.join(model, 'test_wavs', 'en_0.wav')
  ], { encoding: 'utf8' })
  assert.match(heard, /LIGHT_UP/i, `沒聽出 LIGHT UP：${heard}`)
}

/** 一行一行收，直到 `wanted` 說夠了 @returns {Promise<string[]>} */
function readUntil(child, wanted, ms) {
  return new Promise((resolve, reject) => {
    const lines = []
    const timer = setTimeout(() => reject(new Error(`逾時，只收到 ${JSON.stringify(lines).slice(0, 400)}`)), ms)
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      lines.push(line)
      if (wanted(line)) { clearTimeout(timer); resolve(lines) }
    }).on('close', () => { clearTimeout(timer); resolve(lines) })
  })
}

async function checkPointer(probe) {
  const child = spawn(probe, ['pointer'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const [first] = await readUntil(child, () => true, 10_000)
  if (first === 'ERR NO_ACCESS') { console.log('  [pointer] 這台沒有「輔助使用」權限，移動未驗'); return }
  assert.equal(first, 'READY')
  const cua = openCua(probe)
  try {
    child.stdin.write('m -4000 -4000 0\n')
    await sleep(500)
    const from = await cursorOf(cua)
    child.stdin.write('m 120 80 40\nw -60 0\nw -60 0\n')
    await sleep(500)
    const to = await cursorOf(cua)
    assert.deepEqual([to.x - from.x, to.y - from.y], [120, 80], `游標沒走對：${JSON.stringify({ from, to })}`)
  } finally {
    child.stdin.end()
    cua.close()
  }
}

async function checkCameraEngines(tmp) {
  const { createAssets } = require('../src/main/studio/assets')
  const assets = createAssets(path.join(tmp, 'studio'))
  await Promise.all(['gaze', 'hands'].map((kind) => assets.ensure(kind, { onProgress: () => {} })))
  const studio = path.join(ROOT, 'resources', 'studio', 'axondeck-studio')
  const engines = { gaze: ['--model', assets.modelPath('face')], hands: ['--models', assets.modelsDir] }
  for (const [name, args] of Object.entries(engines)) {
    const child = spawn(studio, [name, '--runtime', assets.runtimeDir, ...args], { stdio: ['pipe', 'pipe', 'inherit'] })
    child.stdin.write('{"cmd":"camera","id":"","label":""}\n')
    const lines = await readUntil(child, (line) => JSON.parse(line).type !== 'ready', 60_000)
    child.stdin.end()
    console.log(`  [${name}]`, lines.join(' ').slice(0, 300))
    assert.equal(JSON.parse(lines[0] || '{}').type, 'ready', `${name} 沒有載起來`)
  }
}

async function run() {
  if (process.platform !== 'darwin') {
    console.error('[smoke-macos] 此腳本僅能在 macOS 執行')
    process.exit(1)
  }
  const arch = parseArch(process.argv.slice(2))
  console.log(`[smoke-macos] 開始 macOS 實機驗證（arch=${arch}, node=${process.version}, os=${os.release()}）`)

  let passed = 0
  let failed = 0
  const step = async (name, fn) => {
    try {
      await fn()
      passed += 1
      console.log(`[smoke-macos] PASS  ${name}`)
    } catch (err) {
      failed += 1
      console.error(`[smoke-macos] FAIL  ${name}:`, err?.stack || err)
    }
  }

  const tmp = tempDir('macos-smoke-')
  try {
    fs.writeFileSync(path.join(tmp, 'hello.txt'), 'AxonDeck macOS smoke test\nhello world\n', 'utf8')
    fs.mkdirSync(path.join(tmp, 'sub'))
    fs.writeFileSync(path.join(tmp, 'sub', 'data.json'), '{"ok":true}\n', 'utf8')

    await step('1. 原生 Rust axondeck-probe 子指令', () => {
      const probe = path.join(ROOT, 'resources', 'probe', 'axondeck-probe')
      assert.ok(fs.existsSync(probe), `找不到 ${probe}`)
      const fileOut = execFileSync('/usr/bin/file', [probe], { encoding: 'utf8' })
      const wantMach = arch === 'arm64' ? 'arm64' : 'x86_64'
      assert.ok(fileOut.includes(wantMach), `Mach-O 架構錯誤：${fileOut}`)

      const listRaw = execFileSync(probe, ['list-dir', tmp], { encoding: 'utf8' })
      const list = JSON.parse(listRaw)
      assert.ok(Array.isArray(list) && list.length >= 2, `list-dir 應回傳至少 2 筆陣列：${listRaw}`)

      const sizeRaw = execFileSync(probe, ['dir-size', tmp, '10000', '16', '10000'], { encoding: 'utf8' })
      assert.ok(/^D \d+ \d+ \d+/m.test(sizeRaw), `dir-size 輸出異常：${sizeRaw}`)

      const treeRaw = execFileSync(probe, ['disk-tree', tmp, '10000', '2', '50'], { encoding: 'utf8' })
      const jLine = treeRaw.split(/\r?\n/).find((l) => l.startsWith('J '))
      assert.ok(jLine, `disk-tree 缺少 J JSON 列：${treeRaw}`)
      const tree = JSON.parse(jLine.slice(2))
      assert.ok(tree && typeof tree.bytes === 'number' && tree.bytes > 0, `disk-tree bytes 應 > 0：${jLine}`)

      const searchRaw = execFileSync(probe, ['search', tmp, '1', '50', '1000', '1048576', '5000', '200', 'node_modules'], {
        encoding: 'utf8',
        input: 'AxonDeck'
      })
      const searchRes = JSON.parse(searchRaw)
      assert.ok(Array.isArray(searchRes.hits) && searchRes.hits.some((h) => h.rel.includes('hello.txt')), `search 未命中：${searchRaw}`)

      const statusRaw = execFileSync(probe, ['statusline'], {
        encoding: 'utf8',
        input: JSON.stringify({
          model: { display_name: 'Claude' },
          context_window: { total_input_tokens: 1000, context_window_size: 200000 }
        })
      })
      assert.ok(statusRaw.trim().length > 0, 'statusline 應有輸出')
    })

    await step('2. 平台層 platform/darwin（PATH、磁碟、JXA）', async () => {
      const darwin = require('../src/main/platform/darwin')
      const aug = darwin.augmentedPath()
      assert.ok(aug.includes('/usr/bin'), 'augmentedPath 應包含 /usr/bin')
      const vols = darwin.listVolumes()
      assert.ok(Array.isArray(vols) && vols.length >= 1, 'listVolumes 至少應有根磁碟 /')
      assert.ok(vols.some((v) => v.path === '/'), 'listVolumes 應含 /')
      const jxa = await darwin.runJxa('JSON.stringify({ ok: 1 + 1 })', 5000)
      assert.equal(JSON.parse(jxa).ok, 2)
    })

    await step('3. 系統監控 sysmon/darwin-probe（真實系統取樣）', async () => {
      const { createDarwinSampler } = require('../src/main/sysmon/darwin-probe')
      const sampler = createDarwinSampler()
      const snap = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          sampler.stop()
          reject(new Error('darwin-probe 取樣逾時'))
        }, 12000)
        sampler.setErrorHandler((err) => {
          clearTimeout(timer)
          sampler.stop()
          reject(err instanceof Error ? err : new Error(JSON.stringify(err)))
        })
        sampler.setSampleHandler((sample) => {
          clearTimeout(timer)
          sampler.stop()
          resolve(sample)
        })
        sampler.start()
      })
      assert.ok(snap && typeof snap === 'object', '應回傳取樣物件')
      assert.ok(snap.memory && snap.memory.total > 0, 'memory.total 應 > 0')
      assert.ok(Array.isArray(snap.processes) && snap.processes.length > 5, '應抓到真實系統程序')
      assert.ok(snap.disks.some((d) => d.name === '_Total'), `ioreg 應讀到磁碟累計量：${JSON.stringify(snap.disks)}`)
      assert.ok(snap.processes.some((p) => p.threads > 0), 'proc-io 應補上執行緒數')
      console.log('  [sysmon-io]', JSON.stringify({ disks: snap.disks.map((d) => d.name), gpu: snap.gpuAdapterUtil }))
      console.log('  [sysmon]', JSON.stringify({
        cpu: snap.cpu?.total,
        memTotalGB: +(snap.memory.total / (1024 ** 3)).toFixed(1),
        memUsedGB: +(snap.memory.used / (1024 ** 3)).toFixed(1),
        procs: snap.processes.length,
        nets: snap.nets?.length
      }))
    })

    await step('4. 使用時長 screentime/observer-darwin', async () => {
      const { createDarwinObserver } = require('../src/main/screentime/observer-darwin')
      const sample = await new Promise((resolve, reject) => {
        const obs = createDarwinObserver({
          onTick: (ev) => {
            clearTimeout(timer)
            obs.stop()
            resolve(ev)
          }
        })
        const timer = setTimeout(() => {
          obs.stop()
          reject(new Error('observer-darwin 逾時'))
        }, 8000)
        obs.start()
      })
      assert.ok(sample && typeof sample === 'object' && typeof sample.idleMs === 'number', 'observer 應回傳狀態事件與 idleMs')
      console.log('  [observer]', JSON.stringify(sample))
    })

    await step('5. GPU 偵測 gpu-capability（Metal / 統一記憶體）', async () => {
      const gpu = require('../src/main/gpu-capability')
      const info = await gpu.detectGpuCapability()
      assert.ok(info && typeof info === 'object' && Array.isArray(info.backends), 'detectGpuCapability 應回傳 backends 陣列')
      console.log('  [gpu]', JSON.stringify({
        ok: info.ok,
        name: info.name,
        vramMiB: info.vramMiB,
        backends: info.backends,
        reason: info.reason
      }))
      if (arch === 'arm64') {
        assert.ok(info.name.includes('Metal') && info.vramMiB > 0, `Apple Silicon 應偵測到 Metal 統一記憶體：${JSON.stringify(info)}`)
      }
    })

    await step('6. 檔案總管（paths / drives / Spotlight / Finder 選單）', async () => {
      const paths = require('../src/main/explorer/paths')
      assert.equal(paths.resolveAbs('/tmp'), '/tmp')
      const drives = require('../src/main/explorer/drives')
      const list = await drives.listDrives()
      assert.ok(Array.isArray(list) && list.length >= 1, 'listDrives 應回傳至少一個磁碟')
      const places = await drives.listPlaces()
      assert.ok(places.some((p) => p.path === '/Applications'), '常用位置應包含 /Applications')
      const search = require('../src/main/explorer/darwin-search')
      assert.equal(search.status().installed, true)
      assert.equal(search.status().engine, 'spotlight')
      const shellDarwin = require('../src/main/explorer/shell-darwin')
      const menu = await shellDarwin.menu({ paths: [path.join(tmp, 'hello.txt')] })
      assert.ok(menu.token && Array.isArray(menu.items) && menu.items.length >= 4, 'Finder 選單應含基本項目')
      shellDarwin.release(menu.token)
    })

    await step('7. 終端機（macOS shells + 真實 node-pty /bin/zsh）', async () => {
      const termStore = require('../src/main/terminal/store')
      const shells = termStore.availableShells()
      assert.ok(shells.some((s) => s.key === 'zsh' && s.available), 'zsh 應可用')
      assert.equal(termStore.normalizeShell(''), 'zsh')
      const pty = require('@lydell/node-pty')
      const term = pty.spawn('/bin/zsh', ['-c', 'echo AXONDECK_PTY_OK'], {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: tmp,
        env: process.env
      })
      const output = await new Promise((resolve, reject) => {
        let buf = ''
        const timer = setTimeout(() => {
          try { term.kill() } catch { /* ignore */ }
          reject(new Error(`PTY 逾時，已收內容：${JSON.stringify(buf)}`))
        }, 10000)
        term.onData((chunk) => { buf += chunk })
        term.onExit(() => { clearTimeout(timer); resolve(buf) })
      })
      assert.ok(output.includes('AXONDECK_PTY_OK'), `PTY 輸出缺少標記：${JSON.stringify(output)}`)
    })

    await step('8. 工作區 ports（lsof）與軟體安裝器（/Applications）', async () => {
      const ports = require('../src/main/workspace/ports')
      const listening = await ports.list()
      assert.ok(Array.isArray(listening), 'lsof 應回傳陣列')
      const { createDarwinInstaller } = require('../src/main/app-installer/darwin')
      const installer = createDarwinInstaller()
      const snap = await installer.refresh()
      assert.ok(snap && Array.isArray(snap.installed), '應掃描到系統已安裝 App 清單')
      console.log('  [installer]', JSON.stringify({ installedCount: snap.installed.length, catalogCount: snap.catalog?.length }))
    })

    await step('9. 打包後的 AxonDeck.app 簽章與真實啟動驗證', async () => {
      const appDir = path.join(ROOT, 'dist', arch === 'arm64' ? 'mac-arm64' : 'mac', 'AxonDeck.app')
      assert.ok(fs.existsSync(appDir), `找不到打包好的 ${appDir}`)
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appDir], { stdio: 'inherit' })

      const bin = path.join(appDir, 'Contents', 'MacOS', 'AxonDeck')
      const userData = path.join(tmp, 'userdata')
      fs.mkdirSync(userData, { recursive: true })
      const child = spawn(bin, [`--user-data-dir=${userData}`, '--no-sandbox'], {
        env: { ...process.env, AXONDECK_NO_HOOKS: '1' },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stderr = ''
      let stdout = ''
      child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
      child.stderr.on('data', (d) => { stderr += d.toString('utf8') })

      const result = await new Promise((resolve) => {
        let settled = false
        let stopping = false
        child.once('exit', (code, signal) => {
          if (settled || stopping) return
          settled = true
          resolve({ exited: true, code, signal })
        })
        // 至少看 6 秒有沒有閃退；雲端 Intel 機器忽快忽慢，視窗還沒出來就多等，最多 30 秒
        const startedAt = Date.now()
        const timer = setInterval(() => {
          const waited = Date.now() - startedAt
          if (!settled && (waited < 6000 || (waited < 30000 && !stdout.includes('window created')))) return
          clearInterval(timer)
          if (settled) return
          stopping = true
          try { child.kill('SIGTERM') } catch { /* ignore */ }
          setTimeout(() => {
            try { child.kill('SIGKILL') } catch { /* ignore */ }
            if (!settled) {
              settled = true
              resolve({ exited: false, code: 0, signal: null })
            }
          }, 1500)
        }, 250)
      })

      if (result.exited) {
        throw new Error(`AxonDeck.app 啟動後異常退出（code=${result.code}, signal=${result.signal}）\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
      }
      assert.ok(stdout.includes('[boot]') && stdout.includes('window created'), `AxonDeck.app 未完成主視窗初始化：\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
      if (/Uncaught Exception|SyntaxError|ReferenceError|Cannot find module/i.test(stderr + stdout)) {
        throw new Error(`AxonDeck.app 啟動過程出現 JS 例外：\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
      }
      console.log('  [app-boot] AxonDeck.app 真實啟動無崩潰、無主程序 JS 例外：\n' + stdout.trim().split('\n').map((l) => '    ' + l).join('\n'))
    })

    await step('10. Axon Computer Use（列視窗與真實操作）', () => checkCua(path.join(ROOT, 'resources', 'probe', 'axondeck-probe'), tmp))
    await step('11. Axon 喚醒詞（下載、載入、辨識）', () => checkWakeWord(tmp))

    await step('12. 手勢滑鼠與扭頭跟隨（下載模型、載入引擎、移動游標）', async () => {
      await checkPointer(path.join(ROOT, 'resources', 'probe', 'axondeck-probe'))
      await checkCameraEngines(tmp)
    })

    console.log(`\n[smoke-macos] 結果：${passed} passed, ${failed} failed`)
    if (failed > 0) process.exit(1)
  } finally {
    removeTree(tmp)
  }
}

run().catch(() => process.exit(1))
