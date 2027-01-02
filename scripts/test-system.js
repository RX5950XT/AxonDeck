'use strict'

/**
 * 會動到使用者系統的地方：提權、交給 shell 的文字、語音熱鍵、風扇與超頻、更新。
 * 規則都是安全底線：不偷偷提權、不超出硬體給的範圍、按鍵怎麼亂按都不會卡在錄音。
 * 用法：node scripts/test-system.js
 */

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')
const vm = require('node:vm')
const { fc, property, run } = require('./lib/property')
const apps = require('../src/main/app-installer/linux-backend')
const containers = require('../src/main/terminal/linux-containers')
const fans = require('../src/main/sysmon/fans')
const fanAccess = require('../src/main/sysmon/fan-access-linux')
const hotkey = require('../src/main/dictation/hotkey')
const nvidia = require('../src/main/sysmon/oc-linux-nvidia')
const plan = require('../src/main/sysmon/oc-linux-plan')
const root = require('../src/main/terminal/root-linux')
const script = require('../src/main/script-launch')
const sysfs = require('../src/main/sysmon/oc-linux-sysfs')

const NASTY = fc.oneof(fc.string(), fc.array(fc.constantFrom("'", '"', '`', '$HOME', '$(id)', ';', '&&', '|', '\n', '\\', ' ', '-rf', '--', '%', '!', '中', 'a'), { maxLength: 8 }).map((p) => p.join('')))

// ===== 提權 =====
const BACKEND = fc.constantFrom('apt', 'dnf', 'zypper', 'pacman')
const ACTION = fc.constantFrom('install', 'uninstall', 'upgrade')
property('套件名稱：能進指令的只有正常名稱，想夾帶選項或指令的一律擋下', [BACKEND, ACTION, NASTY], (native, action, pkg) => {
  for (const build of [() => apps.nativeArgs(native, action, pkg), () => apps.flatpakArgs(action, pkg)]) {
    let command
    try { command = build() } catch (error) {
      assert.ok(error.userMessage)
      continue
    }
    assert.match(pkg, /^[A-Za-z0-9][\w.+-]*$/)
    assert.equal(command[1].filter((arg) => arg === pkg).length, 1)
  }
}, { runs: 1000 })

property('提權：一定看得到密碼視窗或終端機；沒有辦法就說清楚，不會偷偷 sudo', [BACKEND, ACTION, fc.constantFrom('', 'pkexec', 'kdesudo'), fc.constantFrom('', 'konsole', 'kitty', 'gnome-terminal')], (native, action, graphical, terminal) => {
  const [exe, args] = apps.nativeArgs(native, action, 'vlc')
  const ask = () => apps.privilegeCommand(exe, args, { detect: { native, flatpak: false, graphical, terminal } })
  if (!graphical && !terminal) return void assert.throws(ask, (error) => Boolean(error.userMessage))
  const out = ask()
  assert.ok(out.elevated)
  assert.equal(out.exe, graphical || terminal)
  assert.deepEqual(out.args.slice(-args.length - 1), [exe, ...args])
  // 終端機裡的 sudo 後面直接接指令，沒有任何選項
  if (!graphical) assert.equal(out.args.at(-args.length - 2), 'sudo')
  // 正常安裝不能被最後一關誤擋；真的靜默的一定擋
  apps.assertNotSilentSudo(out.exe, out.args)
  for (const quiet of ['-n', '-S', '-nE', '--non-interactive', '--stdin']) {
    assert.throws(() => apps.assertNotSilentSudo('sudo', [quiet, exe, ...args]), (error) => Boolean(error.userMessage))
  }
})

property('root 終端機：用哪種提權工具，最後跑的都是選的那個 shell；沒有工具就說清楚', [fc.constantFrom('root', 'sudo', 'run0', 'pkexec', ''), fc.constantFrom('/bin/bash', '/usr/bin/zsh', 'bash'), NASTY], (method, shell, cwd) => {
  const ask = () => root.rootCommand({ method, bin: `/usr/bin/${method}` }, shell, [], cwd)
  if (!method || !shell.startsWith('/')) return void assert.throws(ask, (error) => Boolean(error.userMessage))
  const { exe, args } = ask()
  assert.equal([exe, ...args].at(-1), shell)
  // 資料夾名稱只當資料傳，不拼進腳本
  if (method === 'pkexec') assert.equal(args[args.indexOf('-c') + 1], root.PKEXEC_SCRIPT)
})

property('容器分頁：鍵只認得兩種容器工具與正常名稱，其他一律不執行', [fc.constantFrom('distrobox', 'toolbox', 'docker', ''), NASTY], (kind, name) => {
  const command = containers.commandFor(`${kind}:${name}`)
  if (!command) return
  assert.match(name, containers.NAME_RE)
  assert.deepEqual([command.exe, command.args.at(-1)], [kind, name])
})

// ===== 交給 shell 的文字 =====
const noSh = (() => { try { execFileSync('sh', ['-c', ':']); return '' } catch { return '沒有 sh' } })()
property('shell 引號：任何文字交給真的 shell，收到的就是原文', fc.array(NASTY.filter((s) => !s.includes('\0')), { minLength: 1, maxLength: 5 }), (values) => {
  const text = values.map((s) => s.toWellFormed())
  const code = `${text.map((s, i) => script.shellAssign(`V${i}`, s, 'linux')).join('; ')}; printf '%s\\0' ${text.map((_, i) => `"$V${i}"`).join(' ')}`
  assert.deepEqual(execFileSync('sh', ['-c', code], { encoding: 'utf8' }).split('\0').slice(0, -1), text)
}, { runs: 30, skip: noSh || (process.platform === 'win32' ? 'Windows 的 sh 會改寫參數' : '') })

property('PowerShell 引號：單引號成對，文字裡的單引號不會提早結束', NASTY, (text) => {
  const quoted = script.psQuote(text)
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"))
  assert.equal(quoted.slice(1, -1).replaceAll("''", "'"), text)
})

property('伺服器印出的網址：只認這台電腦的，開得起來的位址', [fc.constantFrom('localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]', 'evil.example', '192.168.1.9'), fc.integer({ min: 1, max: 65535 }), fc.constantFrom('', '/', '/app?x=1')], (host, port, tail) => {
  const found = script.serverUrl(`\x1b[32m➜\x1b[0m  Local: http://${host}:${port}${tail} ready`)
  if (/evil|192/.test(host)) return void assert.equal(found, '')
  const url = new URL(found)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  assert.equal(Number(url.port || 80), port)
})

// ===== 語音熱鍵 =====
const KEY = fc.oneof(
  fc.record({ do: fc.constant('down'), wait: fc.nat(1500) }),
  fc.record({ do: fc.constant('up'), wait: fc.nat(1500) }),
  fc.record({ do: fc.constantFrom('escape', 'begin'), wait: fc.nat(1500) })
)
property('語音熱鍵亂按：開始與結束一定一來一往，而且永遠停得下來', [fc.array(KEY, { maxLength: 40 }), fc.integer({ min: 100, max: 800 })], (keys, longPressMs) => {
  const machine = hotkey.createMachine({ longPressMs })
  let now = 0
  let recording = false
  const step = (key) => {
    const action = key === 'down' || key === 'up' ? machine[key](now) : machine[key]()
    if (key === 'begin') recording = true
    if (action === 'start') { assert.ok(!recording, '已經在錄還說開始'); recording = true }
    if (action === 'stop' || action === 'cancel') { assert.ok(recording, '沒在錄卻說結束'); recording = false }
    assert.equal(machine.isRecording(), recording)
  }
  for (const key of keys) { now += key.wait; step(key.do) }
  // 不管前面按成什麼樣，放開再完整按一下（最多兩下）一定停
  for (let i = 0; i < 2 && recording; i += 1) { step('up'); if (recording) { step('down'); now += longPressMs; step('up') } }
  assert.ok(!recording)
}, { runs: 1000 })

property('語音熱鍵：按住說話放開就停；點一下開始、再點一下才停', [fc.integer({ min: 100, max: 800 }), fc.nat(3000), fc.nat(3000)], (longPressMs, held, second) => {
  const machine = hotkey.createMachine({ longPressMs })
  assert.equal(machine.down(0), 'start')
  assert.equal(machine.down(held), null)
  const first = machine.up(held)
  assert.equal(first, held >= longPressMs ? 'stop' : null)
  if (first) return
  machine.down(held + 1)
  assert.equal(machine.up(held + 1 + second), 'stop')
})

// ===== 下載與安裝 =====
/** 假裝在別台電腦上載入模型表（平台在載入時就決定） */
function modelsOn(platform, arch) {
  const file = path.join(__dirname, '../src/main/models.js')
  const real = createRequire(file)
  const context = { module: { exports: {} }, process: { platform, arch, env: {} }, console, require: (id) => (id === 'electron' ? { app: { getPath: () => '/none' } } : real(id)) }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file })
  return JSON.parse(JSON.stringify(context.module.exports.MODELS))
}
const HOSTS = [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64'], ['linux', 'arm64']]
const TAGS = { win32: /[-_.](win|windows|win32|win_amd64)[-_.]|\.(exe|dll)$/i, darwin: /[-_.](macos|darwin|osx|macosx)[-_.]|\.dylib$/i, linux: /[-_.](linux|ubuntu|manylinux)[-_.]|\.so(\.\d+)*$/i }
property('模型表：每台電腦看到的項目都寫齊名字、大小、網址，而且不會混進別的平台的檔', fc.constantFrom(...HOSTS), ([platform, arch]) => {
  const models = Object.entries(modelsOn(platform, arch))
  assert.ok(models.length)
  for (const [key, model] of models) {
    assert.ok(model.label && (model.files.length || model.runtime) && model.totalBytes > 0, key)
    for (const file of [...model.files, ...(model.check || []), model.binary || '']) {
      for (const [other, tag] of Object.entries(TAGS)) assert.ok(other === platform || !tag.test(file), `${platform} 的 ${key} 混進 ${file}`)
    }
    for (const sum of Object.values(typeof model.sha256 === 'object' ? model.sha256 : {})) assert.match(sum, /^[0-9a-f]{64}$/)
  }
}, { runs: 20 })

const cliLinux = require('../src/main/ccswitch/cli-install-linux')
const cli = require('../src/main/ccswitch/cli-install')
const appCatalog = require('../src/main/app-installer/catalog')
const darwinCatalog = require('../src/main/app-installer/darwin-catalog')
const linuxCatalog = require('../src/main/app-installer/linux-catalog')

property('安裝分頁分類：三平台共用同一份分類清單，任何程式都分得到且常用清單網域格式正確', [fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 })], (name, id) => {
  assert.deepEqual(darwinCatalog.CATEGORIES, appCatalog.CATEGORIES)
  assert.ok(!appCatalog.CATEGORIES.includes('全部'))
  const valid = new Set(appCatalog.CATEGORIES)
  for (const list of [appCatalog.CATALOG, darwinCatalog.CATALOG, linuxCatalog.catalogLinux('apt', true)]) {
    for (const entry of list) {
      assert.ok(valid.has(entry.group), `未知分類：${entry.key} -> ${entry.group}`)
      if (entry.site) assert.match(entry.site, /^[a-z0-9.-]+\.[a-z]{2,}$/i, `非純網域：${entry.key} -> ${entry.site}`)
    }
  }
  assert.ok(valid.has(appCatalog.categoryFor({ name, id })))
})
property('CLI 安裝：三個平台都裝得到同樣那幾支，指令裡沒有 sudo；補路徑時原本的都留著、不重複', fc.uniqueArray(fc.constantFrom('/usr/bin', '/opt/x', '/home/u/.local/bin', '/home/u/.volta/bin')), (dirs) => {
  assert.deepEqual(Object.keys(cliLinux.INSTALLERS_LINUX), Object.keys(cli.INSTALLERS))
  for (const command of Object.values(cliLinux.INSTALLERS_LINUX)) assert.ok(!/\bsudo\b/.test(command) && !/http:\/\//.test(command))
  const after = cliLinux.withPathLinux({ HOME: '/home/u', PATH: dirs.join(':') }, { readdirSync: () => [] }).PATH.split(':')
  for (const dir of dirs) assert.equal(after.filter((d) => d === dir).length, 1)
})

const darwin = require('../src/main/platform/darwin')
property('macOS 鑰匙圈：寫進去的字讀回來一樣，刪掉就沒了', fc.string({ minLength: 1, maxLength: 20 }), (text) => {
  const service = `axondeck-test-${process.pid}`
  const secret = JSON.stringify({ text })
  try {
    assert.equal(darwin.keychainWrite(service, 'axondeck', secret), true)
    assert.equal(darwin.keychainRead(service), secret)
  } finally { darwin.keychainDelete(service) }
  assert.equal(darwin.keychainRead(service), '')
}, { runs: 5, skip: process.platform === 'darwin' ? '' : '只有 Mac 有' })

// ===== 快捷鍵 =====
const { matchBrowserShortcut } = require('../src/main/browser-shortcuts')
const { shortcutFromInput, normalizeShortcut } = require('../src/main/crx-commands')
const CODE = fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZ').map((c) => ({ code: `Key${c}`, key: c.toLowerCase() }))
  .filter((k) => k.code !== 'KeyG')
property('快捷鍵三個平台一致：Mac 按 ⌘ 就等於 Windows／Linux 按 Ctrl；反過來按不會誤觸', [CODE, fc.boolean()], (key, shift) => {
  const press = (mods) => ({ type: 'keyDown', ...key, shift, control: false, meta: false, alt: false, ...mods })
  const win = matchBrowserShortcut(press({ control: true }), 'win32')
  assert.deepEqual(matchBrowserShortcut(press({ control: true }), 'linux'), win)
  assert.deepEqual(matchBrowserShortcut(press({ meta: true }), 'darwin'), win)
  assert.equal(matchBrowserShortcut(press({ control: true }), 'darwin'), null)
  assert.equal(matchBrowserShortcut(press({ meta: true }), 'win32'), null)
  // 擴充功能的也一樣，而且存起來的寫法整理後不變
  const saved = shortcutFromInput(press({ control: true }), false)
  assert.equal(shortcutFromInput(press({ meta: true }), true), saved)
  assert.equal(shortcutFromInput(press({ control: true }), true), '')
  assert.equal(normalizeShortcut(saved.toLowerCase()), saved)
})

// ===== 風扇 =====
const ANY_NUM = fc.oneof(fc.integer({ min: -500, max: 500 }), fc.double(), fc.constantFrom(null, undefined, 'x', '50', Infinity))
const POINTS = fc.oneof(fc.anything(), fc.array(fc.tuple(ANY_NUM, ANY_NUM), { maxLength: 30 }))
property('風扇曲線：給什麼都整理成由左到右、0～100 之間；算出來的轉速不會超出曲線的高低點', [POINTS, fc.double({ min: -50, max: 200, noNaN: true })], (raw, x) => {
  const points = fans.sanitizePoints(raw)
  assert.ok(points.length >= 2)
  assert.ok(points.every(([a, b], i) => a >= 0 && a <= 100 && b >= 0 && b <= 100 && (i === 0 || a > points[i - 1][0])))
  const y = fans.interpolate(points, x)
  const ys = points.map((p) => p[1])
  assert.ok(y >= Math.min(...ys) && y <= Math.max(...ys))
  assert.deepEqual(fans.sanitizePoints(points), points)
}, { runs: 500 })

property('風扇轉速：不低於最低值、不超過 100、一次只變一小步，而且一直往目標靠近', [fc.integer({ min: 0, max: 100 }), fc.double({ min: -50, max: 200, noNaN: true }), fc.integer({ min: fans.MIN_FLOOR, max: 100 })], (prev, target, floor) => {
  const next = fans.nextPwm(prev, target, floor)
  assert.ok(next >= floor && next <= 100)
  if (prev >= floor) assert.ok(Math.abs(next - prev) <= fans.MAX_STEP + 1e-9)
  const goal = Math.min(100, Math.max(floor, target))
  assert.ok(Math.abs(goal - next) <= Math.abs(goal - prev) + 1e-9)
})

const MODE = fc.constantFrom('bios', 'fixed', 'curve')
property('風扇控制：過熱一定全速、讀不到溫度就還給主機板、關掉後每一條都還回去', [
  fc.array(fc.record({ mode: MODE, temp: fc.option(fc.integer({ min: 20, max: 110 })), fixed: ANY_NUM, points: POINTS }), { minLength: 1, maxLength: 8 })
], async (steps) => {
  const held = new Map()
  let temp = 40
  const sensors = {
    read: () => ({
      available: true,
      controls: [{ id: '/fan/0', n: 'CPU Fan' }],
      groups: temp === null ? [] : [{ t: 'Cpu', s: [{ t: 'Temperature', n: 'Package', v: temp }] }]
    }),
    send(line) {
      const [op, id, value] = line.split(' ')
      if (op === 'S') held.set(id, Number(value))
      if (op === 'D') held.delete(id)
      return true
    }
  }
  const saved = {}
  const engine = fans.createFanEngine({ sensors, store: { get: (k) => saved[k], set: (k, v) => { saved[k] = structuredClone(v) } } })
  await engine.setEnabled(true)
  for (const { mode, temp: next, fixed, points } of steps) {
    temp = next
    engine.setChannel('/fan/0', { mode, fixed, points, source: 'cpu-temp' })
    const pwm = held.get('/fan/0')
    if (mode === 'bios' || (mode === 'curve' && temp === null)) assert.equal(pwm, undefined)
    else assert.ok(pwm >= fans.MIN_FLOOR && pwm <= 100, `轉速 ${pwm}`)
    if (mode === 'curve' && temp >= fans.DEFAULT_PANIC_TEMP) assert.equal(pwm, 100)
  }
  engine.shutdown()
  assert.equal(held.size, 0)
  assert.equal(saved.fanControl.dirty, false)
}, { runs: 200 })

property('風扇權限規則：只收正整數群組編號，寫出來的規則只有三行', fc.oneof(ANY_NUM, NASTY), (gid) => {
  let text
  try { text = fanAccess.ruleText(gid) } catch { return }
  assert.ok(Number.isInteger(Number(gid)) && Number(gid) >= 0)
  const rules = text.split('\n').filter((line) => line && !line.startsWith('#'))
  assert.equal(rules.length, 1)
  assert.ok(rules[0].includes(`chgrp ${Number(gid)} `))
})

// ===== 超頻 =====
const MHZ = fc.integer({ min: 300, max: 4000 })
const ORDERED = (arb) => fc.tuple(arb, arb).map((pair) => pair.sort((a, b) => a - b))
property('顯示卡的時脈表：照驅動的格式印出來，讀回來一樣', [fc.array(MHZ, { minLength: 1, maxLength: 4 }), ORDERED(MHZ), fc.integer({ min: -200, max: 0 })], (levels, range, mv) => {
  const table = sysfs.parseOdTable(`OD_SCLK:\n${levels.map((m, i) => `${i}: ${m}Mhz`).join('\n')}\nOD_VDDGFX_OFFSET:\n${mv}mV\nOD_RANGE:\nSCLK:     ${range[0]}Mhz       ${range[1]}Mhz\n`)
  assert.deepEqual(table.sclk.map((l) => l.mhz), levels)
  assert.equal(table.vddgfxOffset, mv)
  assert.deepEqual(table.range.SCLK, range)
  assert.equal(sysfs.topLevel(table.sclk).mhz, levels.at(-1))
})

const WATTS = fc.tuple(fc.integer({ min: 50, max: 200 }), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 200 })).map(([lo, a, b]) => ({ min: lo, def: lo + a, max: lo + a + b }))
const DRAFT = fc.record({ powerPct: ANY_NUM, coreMHz: ANY_NUM, memMHz: ANY_NUM, voltMv: ANY_NUM })
property('AMD 卡：使用者填什麼數字，送出去的都在驅動給的範圍裡；高於出廠一定先問過', [WATTS, ORDERED(MHZ), MHZ, DRAFT], (watts, range, sclk, draft) => {
  fc.pre(sclk >= range[0] && sclk <= range[1])
  const gpu = {
    id: 'amd:0', perfLevel: 'auto', odFile: '/x', power: { uw: watts.def * 1e6, defUw: watts.def * 1e6, minUw: watts.min * 1e6, maxUw: watts.max * 1e6 },
    od: { sclk: [{ i: 1, mhz: sclk }], mclk: [], vddgfxOffset: 0, range: { SCLK: range } }
  }
  const folds = plan.amdKnobs(gpu, null, {}, true)
  const safe = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, plan.sanitizeKnobValue(plan.findKnob(folds, key), value)]))
  if (safe.powerPct != null) assert.ok(watts.def * safe.powerPct / 100 <= watts.max + 1e-6 && watts.def * safe.powerPct / 100 >= Math.min(watts.min, watts.def) - 1e-6)
  if (safe.coreMHz != null) assert.ok(sclk + safe.coreMHz >= range[0] && sclk + safe.coreMHz <= range[1])
  const risky = plan.riskyChanges([{ device: '卡', folds: plan.amdKnobs(gpu, null, safe, true) }])
  assert.equal(risky.length > 0, safe.powerPct > 100 || safe.coreMHz > 0 || Boolean(safe.voltMv))
}, { runs: 500 })

property('NVIDIA 卡：功耗在驅動範圍裡、時脈只會往下鎖；還原指令一定把鎖解開', [WATTS, MHZ, MHZ, DRAFT, fc.option(fc.integer({ min: 50, max: 400 }))], (watts, maxClock, maxMemClock, draft, original) => {
  const gpu = { index: 0, id: 'nvidia:0', defPowerW: watts.def, minPowerW: watts.min, maxPowerW: watts.max, powerW: watts.def, maxClock, maxMemClock }
  const folds = plan.nvidiaKnobs(gpu, null, {})
  const safe = Object.fromEntries(['powerPct', 'coreMHz', 'memMHz'].map((key) => [key, plan.sanitizeKnobValue(plan.findKnob(folds, key), draft[key]) ?? (key === 'powerPct' ? 100 : 0)]))
  const ops = Object.fromEntries(nvidia.buildOps(gpu, safe).map(([, flag, value]) => [flag, value]))
  assert.ok(Number(ops['-pl']) >= watts.min && Number(ops['-pl']) <= watts.max)
  for (const [flag, max] of [['-lgc', maxClock], ['-lmc', maxMemClock]]) {
    if (ops[flag]) assert.ok(Number(ops[flag].split(',')[1]) <= max)
  }
  const undo = nvidia.restoreOps(gpu, original).map((op) => op[1])
  assert.ok(undo.includes('-rgc') && undo.includes('-rmc') && undo.includes('-pl'))
}, { runs: 500 })

run()
