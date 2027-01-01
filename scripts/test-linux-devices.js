'use strict'

/**
 * Linux 上會動到真東西的三塊：效能調整、手機檔案、root 終端機。
 * 全部用假的硬體（暫存資料夾）與假的系統工具（scripts/fixtures），但走真的子程序與真的終端機。
 * 檔名帶 linux：run-tests.js 只在 Linux 跑。用法：node scripts/test-linux-devices.js
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { fc, property, run } = require('./lib/property')
const { tempDir } = require('./lib/test-temp')
const { createOcAccess } = require('../src/main/sysmon/oc-access-linux')
const { createLinuxOcEngine } = require('../src/main/sysmon/oc-linux')
const { parseOdTable } = require('../src/main/sysmon/oc-linux-sysfs')
const root = require('../src/main/terminal/root-linux')
const pty = require('../src/main/terminal/pty')

const fixture = (...parts) => path.join(__dirname, 'fixtures', ...parts)
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${text}\n`)
}
function shape(base, rel = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
    const at = path.join(rel, entry.name)
    if (entry.isDirectory()) { out[at] = null; shape(base, at, out) } else if (entry.isFile()) out[at] = fs.readFileSync(path.join(base, at), 'utf8')
  }
  return out
}

// ===== 效能調整 =====
const CPU = fc.record({ min: fc.integer({ min: 4, max: 10 }), span: fc.integer({ min: 5, max: 50 }), now: fc.double({ min: 0.5, max: 1, noNaN: true }) })
const MACHINE = fc.record({
  cpus: fc.array(CPU, { minLength: 1, maxLength: 3 }), turbo: fc.constantFrom('0', '1'), watts: fc.integer({ min: 15, max: 250 }),
  cap: fc.integer({ min: 100, max: 300 }), sclk: fc.integer({ min: 1000, max: 3000 }), mclk: fc.integer({ min: 700, max: 1200 }), volt: fc.integer({ min: -50, max: 0 })
})
const GPU = 'devices/pci0000:00/0000:03:00.0'
function buildMachine(m) {
  const base = tempDir('oc-')
  const sys = (rel) => path.join(base, 'sys', rel)
  put(path.join(base, 'proc/sys/kernel/random/boot_id'), 'boot')
  m.cpus.forEach((cpu, i) => {
    const at = (name) => sys(`devices/system/cpu/cpufreq/policy${i}/${name}`)
    const max = (cpu.min + cpu.span) * 100000
    put(at('cpuinfo_min_freq'), cpu.min * 100000)
    put(at('cpuinfo_max_freq'), max)
    put(at('scaling_max_freq'), Math.max(cpu.min * 100000, Math.round(max * cpu.now / 1000) * 1000))
    put(at('scaling_governor'), 'powersave')
    put(at('scaling_available_governors'), 'performance powersave')
    put(at('scaling_driver'), 'intel_pstate')
    put(at('energy_performance_preference'), 'balance_performance')
    put(at('energy_performance_available_preferences'), 'default performance balance_performance power')
  })
  put(sys('devices/system/cpu/intel_pstate/no_turbo'), m.turbo)
  const rapl = (name) => sys(`class/powercap/intel-rapl:0/${name}`)
  put(rapl('name'), 'package-0')
  put(rapl('constraint_0_name'), 'long_term')
  put(rapl('constraint_0_power_limit_uw'), m.watts * 1e6)
  put(sys('module/amdgpu/parameters/ppfeaturemask'), '0xffffffff')
  put(sys(`${GPU}/vendor`), '0x1002')
  put(sys(`${GPU}/power_dpm_force_performance_level`), 'auto')
  put(sys(`${GPU}/pp_od_clk_voltage`), `OD_SCLK:\n0: 500Mhz\n1: ${m.sclk}Mhz\nOD_MCLK:\n0: 97Mhz\n1: ${m.mclk}MHz\nOD_VDDGFX_OFFSET:\n${m.volt}mV\nOD_RANGE:\nSCLK:     500Mhz       ${m.sclk + 300}Mhz\nMCLK:     97Mhz       ${m.mclk + 100}Mhz`)
  const watts = { power1_cap: 1, power1_cap_default: 1, power1_cap_min: 0.7, power1_cap_max: 1.15 }
  for (const [name, times] of Object.entries(watts)) put(sys(`${GPU}/hwmon/hwmon5/${name}`), Math.round(m.cap * times) * 1e6)
  put(sys(`${GPU}/hwmon/hwmon5/temp1_input`), 52000)
  fs.mkdirSync(sys('class/drm/card0'), { recursive: true })
  fs.symlinkSync(sys(GPU), sys('class/drm/card0/device'))
  return base
}

/** 顯示卡驅動怎麼收時脈：先記著，收到 c 才生效，超出範圍就拒絕；其他檔照寫 */
function driver() {
  const pending = []
  return (file, text) => {
    if (!file.endsWith('pp_od_clk_voltage')) return fs.writeFileSync(file, text)
    const [cmd, a, b] = text.trim().split(/\s+/)
    const now = fs.readFileSync(file, 'utf8')
    if (cmd === 'c') return fs.writeFileSync(file, pending.splice(0).reduce((table, change) => change(table), now))
    const block = { s: 'SCLK', m: 'MCLK' }[cmd]
    if (block) {
      const [low, high] = parseOdTable(now).range[block]
      assert.ok(Number(b) >= low && Number(b) <= high, `驅動拒絕 ${text}`)
      pending.push((table) => table.replace(new RegExp(`(OD_${block}:\\n(?:\\d+: .*\\n)*?${a}: )\\d+`), `$1${b}`))
    } else {
      assert.equal(cmd, 'vo', `驅動不認得 ${text}`)
      pending.push((table) => table.replace(/(OFFSET:\n)-?\d+/, `$1${a}`))
    }
  }
}
const pkexec = () => createOcAccess({
  spawnFn: (_bin, args, opts) => spawn(args[0], args.slice(1), { ...opts, stdio: 'ignore', env: process.env }),
  exists: (file) => file === '/usr/bin/pkexec', uid: () => 1000, gid: () => 1000
})
function start(base, smiPath = '') {
  const write = driver()
  const sensors = { temp: 50, read: () => ({ available: true, oc: { c: { n: 'CPU', t: sensors.temp, k: 4000, p: 60, u: 10 } } }) }
  const file = path.join(base, 'settings.json')
  const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {})
  const store = { get: (key) => load()[key], set: (key, value) => fs.writeFileSync(file, JSON.stringify({ ...load(), [key]: value })) }
  const engine = createLinuxOcEngine({
    sensors, store, smiPath, sysfsRoot: path.join(base, 'sys'), procRoot: path.join(base, 'proc'), access: pkexec(),
    writeFile: async (to, text) => write(to, text), writeFileSync: write, tickMs: 60_000
  })
  return { engine, sensors }
}
/** 每個能調的項目，照 pick 隨便挑一個值（故意會超出範圍） */
async function turnKnobs(engine, picks) {
  const { linux } = await engine.status()
  const knobs = [['cpu', linux.cpu], ...linux.gpus.map((gpu) => [gpu.id, gpu])].flatMap(([target, panel]) => panel.folds.flatMap((f) => f.knobs).map((knob) => ({ target, knob })))
  for (const [i, pick] of picks.entries()) {
    const { target, knob } = knobs[i % knobs.length]
    const value = knob.options ? knob.options[Math.floor(Math.abs(pick) * 0.6 * knob.options.length)]?.[0] ?? knob.current : knob.min + pick * (knob.max - knob.min)
    await engine.setDraft({ linux: { target, key: knob.key, value } })
  }
}
const PICKS = fc.array(fc.double({ min: -0.5, max: 1.5, noNaN: true }), { minLength: 1, maxLength: 12 })
const LEAVE = fc.constantFrom('按還原', '關掉 App', '過熱', '當掉後重開再還原')

property('效能調整：怎麼調都不超出硬體給的範圍；不管怎麼離開，每個值都回到原本的樣子', [MACHINE, fc.array(PICKS, { minLength: 1, maxLength: 3 }), LEAVE], async (machine, rounds, leave) => {
  const base = buildMachine(machine)
  const sys = path.join(base, 'sys')
  const before = shape(sys)
  let { engine, sensors } = start(base)
  for (const picks of rounds) {
    await turnKnobs(engine, picks)
    assert.ok((await engine.apply({ confirmed: true }).catch((error) => { assert.equal(error.code, 'SYSMON_OC_NOTHING'); return { lastError: '' } })).lastError === '')
    const now = shape(sys)
    for (const [file, text] of Object.entries(now)) {
      const low = { scaling_max_freq: 'cpuinfo_min_freq', power1_cap: 'power1_cap_min' }[path.basename(file)]
      const high = { scaling_max_freq: 'cpuinfo_max_freq', power1_cap: 'power1_cap_max' }[path.basename(file)]
      if (low) assert.ok(Number(text) >= Number(now[path.join(path.dirname(file), low)]) && Number(text) <= Number(now[path.join(path.dirname(file), high)]), `${file}＝${text}`)
    }
  }
  if (leave === '當掉後重開再還原') ({ engine, sensors } = start(base))
  if (leave === '關掉 App') engine.shutdown()
  else if (leave === '過熱') { sensors.temp = 110; await engine._tick() } else await engine.reset()
  const clean = (tree) => Object.fromEntries(Object.entries(tree).map(([file, text]) => [file, text === null ? null : text.trim()]))
  assert.deepEqual(clean(shape(sys)), clean(before))
  engine.shutdown()
}, { runs: 60 })

property('效能調整：沒問過就不會寫任何有風險的值；讀不到溫度就什麼都不寫', [MACHINE, PICKS, fc.boolean()], async (machine, picks, blind) => {
  const base = buildMachine(machine)
  const sys = path.join(base, 'sys')
  const { engine, sensors } = start(base)
  await turnKnobs(engine, picks)
  if (blind) {
    sensors.temp = null
    fs.unlinkSync(path.join(sys, GPU, 'hwmon/hwmon5/temp1_input'))
  }
  const before = shape(sys)
  const code = await engine.apply({ confirmed: blind }).then(() => '', (error) => error.code)
  if (blind) assert.ok(code)
  if (code) assert.deepEqual(shape(sys), before)
  engine.shutdown()
}, { runs: 60 })

property('NVIDIA 顯示卡：調完再還原，功耗回出廠、時脈鎖全部解開', PICKS, async (picks) => {
  const base = buildMachine({ cpus: [], turbo: '0', watts: 100, cap: 200, sclk: 2000, mclk: 1000, volt: 0 })
  Object.assign(process.env, { FAKE_SMI_LOG: path.join(base, 'log'), FAKE_SMI_STATE: path.join(base, 'state.json') })
  const { engine } = start(base, fixture('oc', 'fake-nvidia-smi.js'))
  const power = async () => (await engine.status()).linux.gpus.find((g) => g.kind === 'nvidia').folds.flatMap((f) => f.knobs).find((k) => k.key === 'powerPct').current
  const before = await power()
  const gpu = (await engine.status()).linux.gpus.find((g) => g.kind === 'nvidia')
  for (const [i, pick] of picks.entries()) {
    const knobs = gpu.folds.flatMap((f) => f.knobs)
    const knob = knobs[i % knobs.length]
    await engine.setDraft({ linux: { target: gpu.id, key: knob.key, value: knob.min + pick * (knob.max - knob.min) } })
  }
  await engine.apply({ confirmed: true }).catch((error) => assert.equal(error.code, 'SYSMON_OC_NOTHING'))
  await engine.reset()
  assert.equal(await power(), before)
  const log = fs.existsSync(process.env.FAKE_SMI_LOG) ? fs.readFileSync(process.env.FAKE_SMI_LOG, 'utf8') : ''
  for (const [lock, unlock] of [['-lgc', '-rgc'], ['-lmc', '-rmc']]) assert.ok(log.lastIndexOf(unlock) >= log.lastIndexOf(lock))
  engine.shutdown()
}, { runs: 5 })

// ===== 手機檔案 =====
const NAME = fc.constantFrom('DCIM', '相片 1.jpg', 'a#b%41.txt', "it's", '-rf', 'x (2).txt', '.hid')
const FILES = fc.array(fc.record({ dir: fc.array(NAME, { maxLength: 2 }), name: NAME, text: fc.string({ maxLength: 6 }) }), { minLength: 1, maxLength: 4 })
function grow(base, files) {
  fs.mkdirSync(base, { recursive: true })
  for (const { dir, name, text } of files) {
    try {
      fs.mkdirSync(path.join(base, ...dir), { recursive: true })
      fs.writeFileSync(path.join(base, ...dir, name), text, { flag: 'wx' })
    } catch { /* 前面已經有同名的 */ }
  }
}
function plugPhone(files) {
  const mtp = require('../src/main/explorer/mtp')
  const paths = require('../src/main/explorer/paths')
  const base = tempDir('phone-')
  const storage = path.join(base, 'phone', '內部儲存空間')
  grow(storage, files)
  process.env.FAKE_PHONE_ROOT = path.join(base, 'phone')
  process.env.AXONDECK_ZIP_TEMP = path.join(base, 'temp')
  const phone = require('../src/main/explorer/mtp-linux').createLinuxMtp({
    parse: mtp.parse, PREFIX: mtp.PREFIX, fail: paths.fail, files: require('../src/main/explorer/fs'),
    zipTempRoot: () => process.env.AXONDECK_ZIP_TEMP, mediaOpen: async () => '', resolveExisting: (p) => paths.resolveExisting(p),
    transport: require('../src/main/explorer/mtp-linux-transport').createGioTransport({ gioPath: fixture('mtp', 'fake-gio.js') }),
    detect: () => ({ kind: 'gio', gio: true, gvfsMtp: true, fuseTool: '' })
  })
  return { base, storage, phone }
}
property('手機：複製出來、複製進去內容都一樣；撞名不蓋掉；刪除只刪選的那個', [FILES, FILES], async (onPhone, onDisk) => {
  const { base, storage, phone } = plugPhone(onPhone)
  const [device] = await phone.listDevices()
  const inside = `${device.path}\\內部儲存空間`
  const before = shape(storage)
  const tops = fs.readdirSync(storage)
  const { entries } = await phone.list(inside, { showHidden: true })
  assert.deepEqual(entries.map((e) => e.name).sort(), [...tops].sort())

  const out = path.join(base, 'out')
  grow(out, onDisk)
  const had = shape(out)
  const copied = await phone.copyOut(tops.map((name) => `${inside}\\${name}`), out)
  assert.deepEqual([shape(storage), Object.fromEntries(Object.keys(had).map((k) => [k, shape(out)[k]]))], [before, had])
  copied.paths.forEach((to, i) => {
    const pick = (tree, top) => Object.entries(tree).filter(([k]) => k === top || k.startsWith(`${top}/`)).map(([k, text]) => [k.slice(top.length), text]).sort()
    assert.deepEqual(pick(shape(out), path.basename(to)), pick(before, tops[i]))
  })

  const back = await phone.copyIn(copied.paths, inside)
  const after = shape(storage)
  for (const [file, text] of Object.entries(before)) assert.equal(after[file], text)
  for (const full of back.paths) await phone.remove(full)
  assert.deepEqual(shape(storage), before)
}, { runs: 8 })

// ===== root 終端機 =====
const PASSWORD = fc.stringMatching(/^[a-z0-9]{8}$/)
async function until(check, what) {
  const end = Date.now() + 8000
  while (!check()) {
    assert.ok(Date.now() < end, `等不到${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
let tab = 0
property('root 終端機：打過的密碼不管對錯都不會出現在畫面上；開不成會說明原因', [fc.array(PASSWORD, { minLength: 1, maxLength: 3 }), fc.constantFrom('prompt', 'deny')], async (wrong, mode) => {
  process.env.FAKE_SUDO_MODE = mode
  root._setDetectForTest(() => ({ method: 'sudo', bin: fixture('terminal', 'fake-sudo.sh') }))
  const id = `t_root_${++tab}`
  let screen = ''
  let ended = false
  pty.setEmitter((channel, event) => {
    if (event.id !== id) return
    if (channel === 'terminal:data') screen += event.data
    if (channel === 'terminal:status' && event.state === 'exited') ended = true
  })
  const opened = pty.openSessionWithMeta({ id, shell: 'bash', preset: 'shell', cwd: tempDir('root-'), admin: true }, 100, 30)
  const text = () => opened.buffer + screen
  const asked = () => (text().match(/password for/g) || []).length
  const typed = [...wrong, ...(wrong.length < 3 && mode === 'prompt' ? ['secret'] : [])]
  for (const [i, password] of typed.entries()) {
    await until(() => ended || asked() > i, '密碼提示')
    if (ended) break
    pty.writeSession(id, `${password}\r`)
  }
  if (typed.includes('secret')) {
    pty.writeSession(id, 'echo ok-$((40+2))\r')
    await until(() => text().includes('ok-42'), 'shell')
  } else {
    await until(() => ended, '結束')
    await until(() => text().includes('[AxonDeck]'), '說明')
  }
  for (const password of typed) assert.ok(!text().includes(password))
  pty.killSession(id)
  pty.forgetSession?.(id)
}, { runs: 8 })

run()
