'use strict'

/**
 * 讀系統指令輸出的那些函式（Windows、macOS、Linux 都有）：
 *   1. 餵任何文字都不會丟錯——系統版本一換、指令沒裝、輸出被切斷，頂多當成沒有資料。
 *   2. 照那個指令的格式印出來的資料，讀回來要一模一樣。
 * 用法：node scripts/test-parsers.js
 */

const assert = require('node:assert/strict')
const { fc, property, run } = require('./lib/property')
const apps = require('../src/main/app-installer/linux-backend')
const archive = require('../src/main/explorer/archive-linux')
const darwin = require('../src/main/sysmon/darwin-probe')
const foreground = require('../src/main/terminal/foreground-linux')
const linuxPlatform = require('../src/main/platform/linux')
const linuxProbe = require('../src/main/sysmon/linux-probe')
const metrics = require('../src/main/sysmon/metrics')
const mtp = require('../src/main/explorer/mtp-linux-transport')
const nvidia = require('../src/main/sysmon/oc-linux-nvidia')
const observerDarwin = require('../src/main/screentime/observer-darwin')
const observerLinux = require('../src/main/screentime/observer-linux')
const openWith = require('../src/main/explorer/open-with-linux')
const plan = require('../src/main/media-linux/plan')
const ports = require('../src/main/workspace/ports')
const properties = require('../src/main/explorer/properties-linux')
const sysfs = require('../src/main/sysmon/oc-linux-sysfs')
const containers = require('../src/main/terminal/linux-containers')

// ===== 1. 任何文字都不丟錯 =====
const MODULES = { apps, archive, darwin, foreground, linuxProbe, mtp, nvidia, observerDarwin, observerLinux, openWith, ports, properties, sysfs, containers }
const SNIPPET = fc.constantFrom('\n', '\t', ' ', '|', ':', '=', '"', "'", '(', ')', '{', '}', '[', ']', '<Link#1>', '0x1', '%', '-', '->', '\\x20', '/dev/sda1', 'TCP', 'LISTENING', 'Path = ', '1', '4294967296', 'NaN', '中')
const GARBAGE = fc.oneof(fc.string(), fc.array(SNIPPET, { maxLength: 30 }).map((p) => p.join('')), fc.json(), fc.constantFrom('', null, undefined))

for (const [name, mod] of Object.entries(MODULES)) {
  const parsers = Object.keys(mod).filter((key) => key.startsWith('parse') && typeof mod[key] === 'function')
  property(`${name}：${parsers.length} 個讀取函式餵任何文字都不丟錯，答案也不含 NaN`, [fc.constantFrom(...parsers), GARBAGE], (key, text) => {
    // 這兩個吃的是已經切好的一格／檔案內容，呼叫端保證是字串
    const raw = ['parseProcStat', 'parseAddress'].includes(key) ? String(text ?? '') : text
    const out = key === 'parseUpdates' ? mod[key](raw, 'apt') : mod[key](raw)
    const seen = (value) => {
      if (typeof value === 'number') assert.ok(!Number.isNaN(value) || key === 'parseProcStat', `${key} 算出 NaN`)
      else if (value instanceof Map) [...value].flat().forEach(seen)
      else if (value && typeof value === 'object') Object.values(value).forEach(seen)
    }
    seen(out)
  }, { runs: 500 })
}

property('監控程式的輸出：任何一行都不會讓監控頁掛掉', fc.array(fc.tuple(fc.constantFrom('SYS', 'CPU', 'GPU', 'PDISK', 'SMART', 'SMATTR', 'VOL', 'NIC', 'BAT', 'RAM', 'X'), fc.array(GARBAGE, { maxLength: 8 })).map(([kind, cells]) => [kind, ...cells].join('|'))), (rows) => {
  assert.ok(Array.isArray(metrics.parseStatic(rows).volumes))
  assert.equal(typeof metrics.parseTick(rows), 'object')
})

// ===== 2. 照格式印、讀回來一樣 =====
const WORD = fc.stringMatching(/^[a-z][a-z0-9.+-]{0,11}$/)
const VERSION = fc.stringMatching(/^[0-9][0-9a-z.]{0,7}-[0-9]$/)
const PACKAGES = fc.uniqueArray(fc.record({ id: WORD, version: VERSION, next: VERSION }), { selector: (p) => p.id, maxLength: 8 })
const lines = (rows, format) => rows.map(format).join('\n') + '\n'

property('已安裝清單：每個套件管理員印什麼就讀到什麼', PACKAGES, (rows) => {
  const want = rows.map((p) => [p.id, p.version])
  const read = (list) => list.map((p) => [p.id, p.version])
  assert.deepEqual(read(apps.parseDpkg(lines(rows, (p) => `${p.id}\t${p.version}`))), want)
  assert.deepEqual(read(apps.parseRpm(lines(rows, (p) => `${p.id}\t${p.version}`))), want)
  assert.deepEqual(read(apps.parsePacman(lines(rows, (p) => `${p.id} ${p.version}`))), want)
  assert.deepEqual(read(apps.parseFlatpak(lines(rows, (p) => `${p.id}\t${p.version}\t名稱\tuser`))), want)
})

const UPDATE_FORMATS = {
  apt: (rows) => `Listing...\n${lines(rows, (p) => `${p.id}/stable ${p.next} amd64 [upgradable from: ${p.version}]`)}`,
  dnf: (rows) => `\n${lines(rows, (p) => `${p.id}.x86_64    ${p.next}    updates`)}Obsoleting Packages\nold.noarch  9-9  updates\n`,
  zypper: (rows) => `S | Repository | Name | Current Version | Available Version | Arch\n--+---+---+---+---+---\n${lines(rows, (p) => `v | main | ${p.id} | ${p.version} | ${p.next} | x86_64`)}`,
  pacman: (rows) => lines(rows, (p) => `${p.id} ${p.version} -> ${p.next}`),
  flatpak: (rows) => lines(rows, (p) => `${p.id}\t${p.next}`)
}
property('可更新清單：每個套件管理員印什麼就讀到什麼，標題列不會被當成套件', [PACKAGES, fc.constantFrom(...Object.keys(UPDATE_FORMATS))], (all, source) => {
  // Flatpak 的識別碼是網域倒過來寫，沒有 +
  const rows = source === 'flatpak' ? all.filter((p) => !p.id.includes('+')) : all
  assert.deepEqual(Object.fromEntries(apps.parseUpdates(UPDATE_FORMATS[source](rows), source)), Object.fromEntries(rows.map((p) => [p.id, p.next])))
})

const COMMAND = fc.constantFrom('/Applications/Visual Studio Code.app/Contents/MacOS/Electron', '/usr/bin/node', '/sbin/launchd', 'kernel_task')
property('macOS 程序清單：空白、.app 路徑都完整保留', fc.uniqueArray(fc.record({ pid: fc.integer({ min: 1, max: 99999 }), ppid: fc.nat(99999), rss: fc.nat(1e6), cmd: COMMAND }), { selector: (p) => p.pid }), (rows) => {
  const out = darwin.parsePsDarwin(lines(rows, (p) => `  ${p.pid}  ${p.ppid}   1.5  ${p.rss} ${p.cmd}`))
  assert.deepEqual(out.map((p) => [p.pid, p.parentPid, p.memory]), rows.map((p) => [p.pid, p.ppid, p.rss * 1024]))
  out.forEach((p, i) => { assert.ok(rows[i].cmd.includes(p.name)); assert.ok(p.cpu >= 0 && p.cpu <= 100) })
})

property('Linux 程序狀態：名字裡有括號、空白也切得對', [fc.nat(99999), fc.string({ unit: fc.constantFrom('a', ' ', '(', ')', '中'), maxLength: 8 }), fc.array(fc.nat(1e6), { minLength: 22, maxLength: 22 })], (pid, name, nums) => {
  const row = linuxProbe.parseProcStat(`${pid} (${name}) S ${nums.join(' ')}`)
  // 欄位編號照 man 5 proc（從 1 數起）：ppid 4、utime 14、stime 15、num_threads 20、starttime 22
  const field = (n) => nums[n - 4]
  assert.deepEqual([row.pid, row.name, row.ppid, row.utime, row.stime, row.threads, row.starttime], [pid, name, field(4), field(14), field(15), field(20), field(22)])
})

const PORT = fc.integer({ min: 1, max: 65535 })
const LISTENERS = fc.uniqueArray(fc.record({ port: PORT, pid: fc.integer({ min: 1, max: 99999 }), local: fc.boolean() }), { selector: (r) => r.port, maxLength: 8 })
property('正在聽的埠：三個平台讀到的都一樣，只列這台機器打得開的', LISTENERS, (rows) => {
  const want = rows.filter((r) => r.local).map((r) => [r.port, r.pid]).sort()
  const win = ports.parseNetstat(`\n  協定  本機位址\n${lines(rows, (r) => `  TCP    ${r.local ? '[::1]' : '192.168.1.5'}:${r.port}   0.0.0.0:0   LISTENING   ${r.pid}`)}`)
  assert.deepEqual([...win].sort(), want)
  const mac = ports.parseLsof(`COMMAND PID\n${lines(rows, (r) => `node ${r.pid} me 22u IPv4 0x1 0t0 TCP ${r.local ? '*' : '192.168.1.5'}:${r.port} (LISTEN)`)}`)
  assert.deepEqual(mac.map((r) => [r.port, r.pid]).sort(), want)
  // Linux 的位址是十六進位、位元組倒過來；127.0.0.1 → 0100007F
  const hex = (r) => `${r.local ? '0100007F' : '0501A8C0'}:${r.port.toString(16).toUpperCase().padStart(4, '0')}`
  const linux = ports.parseProcNet(`  sl  local_address\n${lines(rows, (r) => `   0: ${hex(r)} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${r.pid} 1`)}`)
  assert.deepEqual([...linux].map(([port, inode]) => [port, Number(inode)]).sort(), want)
})

property('IPv4 位址：核心的倒序十六進位轉回點分十進位', fc.ipV4(), (ip) => {
  const hex = ip.split('.').reverse().map((n) => Number(n).toString(16).padStart(2, '0')).join('')
  assert.equal(linuxProbe.hexIpv4(hex), ip)
})

property('掛載點名稱：核心把空白、反斜線寫成八進位，讀回來要還原', fc.string({ unit: fc.constantFrom('a', ' ', '\\', '\t', '\n', '0', '4', '1', '中') }), (name) => {
  const mangled = name.replace(/[ \t\n\\]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`)
  assert.equal(linuxPlatform.unescapeMount(mangled), name)
})

property('手機裡的檔名：任何字都能接成網址，從清單讀回來還是同一個名字', fc.array(fc.record({ name: fc.string({ minLength: 1, maxLength: 12, unit: 'grapheme' }).filter((n) => n !== '.' && n !== '..' && !/[\\/\u0000-\u001f]/.test(n)), dir: fc.boolean(), size: fc.nat() })), (rows) => {
  const base = 'mtp://Phone/Internal'
  const text = lines(rows, (r) => `${mtp.childUri(base, [r.name])}\t${r.size}\t(${r.dir ? 'directory' : 'regular'})\ttime::modified=5`)
  assert.deepEqual(mtp.parseGioList(text), rows.map((r) => ({ name: r.name, dir: r.dir, size: r.dir ? 0 : r.size, mtimeMs: 5000 })))
})

property('目前在用哪個視窗：焦點在哪層都找得到，沒有焦點就是 0', fc.letrec((tie) => ({
  node: fc.record({ pid: fc.integer({ min: 1, max: 9999 }), nodes: fc.oneof({ depthSize: 'small' }, fc.constant([]), fc.array(tie('node'), { maxLength: 3 })) })
})).node, (root) => {
  const all = []
  const visit = (n) => { all.push(n); n.nodes.forEach(visit) }
  visit(root)
  assert.equal(observerLinux.findSwayFocused(root), 0)
  for (const node of all) {
    node.focused = true
    assert.equal(observerLinux.findSwayFocused(root), node.pid)
    node.focused = false
  }
  assert.deepEqual(linuxProbe.parseSwayTree(JSON.stringify(root)).sort(), all.map((n) => n.pid).sort())
})

// ===== 壓縮檔與播放清單 =====
const STEM = fc.stringMatching(/^[a-z中][a-z0-9中 ]{0,6}[a-z]$/)
property('壓縮檔：認得的副檔名剝掉後就是原名，而且大小寫不影響；不是壓縮檔就不動', [STEM, fc.constantFrom('zip', '7z', 'rar', 'tar', 'tar.gz', 'tgz', 'tar.xz', 'tar.zst', 'tbz2'), fc.boolean()], (stem, ext, upper) => {
  const name = `${stem}.${upper ? ext.toUpperCase() : ext}`
  assert.ok(archive.archiveKind(name))
  assert.equal(archive.stripArchiveExt(name), stem)
  assert.equal(archive.archiveKind(stem), '')
  assert.equal(archive.stripArchiveExt(stem), stem)
})

property('壓縮進度：只會在 0～100% 之間，逐行印的工具不會倒退', [fc.constantFrom('sevenZip', 'zip', 'tar'), fc.nat(5), fc.array(GARBAGE.map((t) => String(t ?? '')))], (tool, total, out) => {
  const seen = []
  const feed = archive.progressParser(tool, total, (f) => seen.push(f))
  out.forEach((line) => feed(line))
  assert.ok(seen.every((f) => f >= 0 && f <= 1))
  if (tool !== 'sevenZip') assert.deepEqual(seen, [...seen].sort((a, b) => a - b))
})

const ENTRY = fc.constantFrom('a.mp3', 'sub/b.mkv', '../c.mp4', '# 註解', 'http://evil/x.mp3', 'x.m3u', 'virus.exe', 'file\0.mp3', '', '中文 歌.flac')
property('播放清單：收進來的都是這台電腦上、能播的檔；網址、註解、其他檔一律不收', [fc.array(ENTRY), fc.constantFrom('m3u', 'pls', 'cue')], (entries, ext) => {
  const wrap = { m3u: (e) => e, pls: (e, i) => `File${i}=${e}`, cue: (e) => `FILE "${e}" WAVE` }[ext]
  const list = plan.parsePlaylist(require('node:path').resolve('/music', `list.${ext}`), entries.map(wrap).join('\r\n'))
  assert.ok(list.every((file) => plan.localFile(file) && plan.playable(file)))
  assert.equal(list.length, entries.filter((e) => /\.(mp3|mkv|mp4|flac)$/.test(e) && !/[:#\0]/.test(e)).length)
})

property('同資料夾播放清單：點的那首一定在裡面、不混影片與音樂、編號照數字大小排', fc.uniqueArray(fc.nat(200), { minLength: 1 }), (nums) => {
  const path = require('node:path')
  const dir = path.resolve('/music')
  const names = nums.flatMap((n) => [`ep${n}.mp3`, `ep${n}.mkv`])
  const seed = path.join(dir, `ep${nums[0]}.mp3`)
  assert.deepEqual(plan.siblings(seed, names), [...nums].sort((a, b) => a - b).map((n) => path.join(dir, `ep${n}.mp3`)))
})

run()
