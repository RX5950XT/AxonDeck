'use strict'

/**
 * macOS 移植核心守門測試：驗證所有 macOS 解析器、路徑安全、Spotlight、垃圾桶、
 * 系統監控、使用時長、Homebrew 盤點、快捷鍵、更新鏡像、ICNS／entitlements／打包設定。
 * 可在 Windows／macOS／Linux 上直接執行（純 Node，不需真 Mac 硬體）。
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tempDir } = require('./lib/test-temp')

const ROOT = path.join(__dirname, '..')

// 1. platform/darwin 工具
const darwin = require('../src/main/platform/darwin')
{
  assert.equal(darwin.fallbackRoot(), '/')
  assert.equal(darwin.looksAbsolute('/Users/alice'), true)
  assert.equal(darwin.looksAbsolute('relative/path'), false)
  assert.equal(darwin.mountLetter('/'), 'root')
  assert.equal(darwin.mountLetter('/Volumes/Backup Drive 1'), 'Backup-Drive-1')

  const pathStr = darwin.augmentedPath('/usr/bin:/bin', '/Users/test')
  assert.ok(pathStr.includes('/opt/homebrew/bin'), 'augmentedPath 必須含 Apple Silicon Homebrew')
  assert.ok(pathStr.includes('/usr/local/bin'), 'augmentedPath 必須含 Intel Homebrew')
  assert.ok(pathStr.includes(path.join('/Users/test', '.local', 'bin')))

  const df = darwin.parseDfPk([
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    '/dev/disk3s1s1 971350180 15000000 500000000 3% /',
    '/dev/disk5s1 1953514584 100000000 1853514584 6% /Volumes/My SSD Drive'
  ].join('\n'))
  assert.equal(df.length, 2)
  assert.equal(df[0].mountPoint, '/')
  assert.equal(df[1].mountPoint, '/Volumes/My SSD Drive')
  assert.equal(df[1].freeBytes, 1853514584 * 1024)
}

// 1b. 鑰匙圈真的寫得進去、讀得回來（只在 Mac 上跑，用自己的名稱，跑完刪掉）
if (process.platform === 'darwin') {
  const service = `axondeck-test-${process.pid}`
  assert.equal(darwin.keychainWrite(service, 'axondeck', '{"a":1}'), true, '鑰匙圈寫入')
  assert.equal(darwin.keychainWrite(service, 'axondeck', '{"a":2}'), true, '鑰匙圈覆寫')
  assert.equal(darwin.keychainRead(service), '{"a":2}')
  assert.equal(darwin.keychainDelete(service), true)
  assert.equal(darwin.keychainRead(service), '')
}

// 2. macOS 瀏覽器快捷鍵（Cmd 修飾鍵）
const { matchBrowserShortcut } = require('../src/main/browser-shortcuts')
{
  const macCmd = (key, code, extra = {}) => matchBrowserShortcut(
    { type: 'keyDown', key, code, meta: true, control: false, alt: false, shift: false, ...extra },
    'darwin'
  )
  assert.deepEqual(macCmd('r', 'KeyR'), { scope: 'page', action: 'reload' })
  assert.deepEqual(macCmd('R', 'KeyR', { shift: true }), { scope: 'page', action: 'reload-hard' })
  assert.deepEqual(macCmd('l', 'KeyL'), { scope: 'host', action: 'focus-url', focusHost: true })
  assert.deepEqual(macCmd('f', 'KeyF'), { scope: 'host', action: 'find', focusHost: true })
  assert.deepEqual(macCmd('t', 'KeyT'), { scope: 'host', action: 'new-tab', focusHost: true })
  assert.deepEqual(macCmd('w', 'KeyW'), { scope: 'host', action: 'close-tab' })
  assert.deepEqual(macCmd('[', 'BracketLeft'), { scope: 'page', action: 'back' })
  assert.deepEqual(macCmd(']', 'BracketRight'), { scope: 'page', action: 'forward' })
  assert.deepEqual(macCmd('1', 'Digit1'), { scope: 'host', action: 'tab-1' })
  assert.deepEqual(
    matchBrowserShortcut({ type: 'keyDown', key: 'i', code: 'KeyI', meta: true, alt: true, control: false, shift: false }, 'darwin'),
    { scope: 'page', action: 'devtools' }
  )
  assert.deepEqual(macCmd('g', 'KeyG'), { scope: 'host', action: 'find-next' })
  // 移動游標的鍵不可以被當成上一頁
  assert.equal(macCmd('ArrowLeft', 'ArrowLeft'), null)
  assert.equal(macCmd('ArrowLeft', 'ArrowLeft', { meta: false, alt: true }), null)
}

// 2-1. 擴充功能快速鍵：Mac 的 ⌘ 就是 Chrome 寫的 Ctrl
{
  const { shortcutFromInput } = require('../src/main/crx-commands')
  assert.equal(shortcutFromInput({ code: 'KeyY', meta: true, shift: true }, true), 'Ctrl+Shift+Y')
  assert.equal(shortcutFromInput({ code: 'KeyY', control: true, shift: true }, true), '')
  assert.equal(shortcutFromInput({ code: 'KeyY', control: true, shift: true }, false), 'Ctrl+Shift+Y')
}

// 2-2. Antigravity 登入：agy 用 go-keyring 存在 gemini／antigravity，內容多包一層編碼
{
  const { parseCredential, readAntigravityCredentialDarwin } = require('../src/main/usage/antigravity')
  const canon = JSON.stringify({ token: { access_token: 'AT', refresh_token: 'RT', expiry: '2099-01-01T00:00:00Z' } })
  const read = (secret) => readAntigravityCredentialDarwin((service, account) => (service === 'gemini' && account === 'antigravity' ? secret : ''))
  for (const secret of [canon, `go-keyring-base64:${Buffer.from(canon).toString('base64')}`, `go-keyring-encoded:${Buffer.from(canon).toString('hex')}`]) {
    assert.equal(parseCredential(read(secret)).accessToken, 'AT')
  }
  assert.equal(read(''), null)
}

// 3. macOS 系統監控解析器（vm_stat / swapusage / netstat / ps / pmset / displays）
const darwinProbe = require('../src/main/sysmon/darwin-probe')
{
  const vmSample = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               10000.',
    'Pages active:                             50000.',
    'Pages inactive:                           20000.',
    'Pages speculative:                         5000.',
    'Pages wired down:                         30000.',
    'File-backed pages:                        15000.',
    'Pages occupied by compressor:             10000.'
  ].join('\n')
  const mem = darwinProbe.parseVmStat(vmSample, 16 * 1024 ** 3)
  // appMem = (50000 + 20000 - 15000)*16384, used = appMem + wired + compressed = 95000 * 16384
  assert.equal(mem.used, 95000 * 16384)
  assert.equal(mem.cached, 20000 * 16384)
  assert.ok(mem.percent > 0 && mem.percent < 100)

  const swap = darwinProbe.parseSwapUsage('vm.swapusage: total = 2048.00M  used = 512.00M  free = 1536.00M')
  assert.equal(swap.total, 2048 * 1024 * 1024)
  assert.equal(swap.used, 512 * 1024 * 1024)

  const nets = darwinProbe.parseNetstatDarwin([
    'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll',
    'lo0 16384 <Link#1> 100 0 5000 100 0 5000 0',
    'en0 1500 <Link#14> aa:bb:cc:dd:ee:ff 1000 0 1234567 800 0 765432 0',
    'en0 1500 192.168.1 192.168.1.5 1000 0 9999999 800 0 9999999 0'
  ].join('\n'))
  assert.equal(nets.length, 1)
  assert.equal(nets[0].name, 'en0')
  assert.equal(nets[0].rx, 1234567)
  assert.equal(nets[0].tx, 765432)

  const procs = darwinProbe.parsePsDarwin([
    '  101     1  16.0  204800 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '  202   101   4.0   51200 /usr/local/bin/node'
  ].join('\n'), 8)
  assert.equal(procs.length, 2)
  assert.equal(procs[0].name, 'Visual Studio Code')
  assert.equal(procs[0].app, true)
  assert.equal(procs[0].cpu, 2)
  assert.equal(procs[1].name, 'node')
  assert.equal(procs[1].app, false)
  assert.equal(procs[1].memory, 51200 * 1024)

  const batt = darwinProbe.parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234)\t88%; charging; 0:42 remaining")
  assert.deepEqual(batt, { percent: 88, status: '充電中', ac: true })

  const gpus = darwinProbe.parseDisplaysJson(JSON.stringify({
    SPDisplaysDataType: [{ sppci_model: 'Apple M4 Max', sppci_cores: '40', spdisplays_mtlgpufamilysupport: 'Metal 3' }]
  }))
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].name, 'Apple M4 Max')
  assert.equal(gpus[0].cores, 40)
}

// 4. macOS 使用時長觀測解析
const observerDarwin = require('../src/main/screentime/observer-darwin')
{
  assert.equal(observerDarwin.parseHidIdleMs('  "HIDIdleTime" = 4500000000\n'), 4500)
  assert.deepEqual(
    observerDarwin.parseFrontmost('{"name":"Cursor","path":"/Applications/Cursor.app/Contents/MacOS/Cursor","pid":4210}'),
    { name: 'Cursor', path: '/Applications/Cursor.app/Contents/MacOS/Cursor', pid: 4210 }
  )
}

// 5. macOS 終端機程序快照 & 本機監聽埠 (lsof) 解析
const agentProcs = require('../src/main/terminal/agent-processes')
const ports = require('../src/main/workspace/ports')
{
  const psRows = agentProcs.parseDarwinPs(
    '  500   400 Sun Dec  6 10:00:00 2026 /opt/homebrew/bin/claude --resume abcdef12\n'
  )
  assert.equal(psRows.length, 1)
  assert.equal(psRows[0].ProcessId, 500)
  assert.equal(psRows[0].ParentProcessId, 400)
  assert.equal(psRows[0].Name, 'claude')
  assert.ok(psRows[0].CommandLine.includes('--resume abcdef12'))

  const listened = ports.parseLsof([
    'COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
    'node    12345 user   22u  IPv4 0x1234      0t0  TCP 127.0.0.1:5173 (LISTEN)',
    'Python  12346 user   10u  IPv6 0x5678      0t0  TCP *:8000 (LISTEN)',
    'ssh     12347 user   11u  IPv4 0x9999      0t0  TCP 192.168.1.10:2222 (LISTEN)'
  ].join('\n'))
  assert.equal(listened.length, 2)
  assert.deepEqual(listened[0], { port: 5173, pid: 12345, process: 'node' })
  assert.deepEqual(listened[1], { port: 8000, pid: 12346, process: 'Python' })
}

// 6. macOS Spotlight (mdfind) 參數與輸出解析
const darwinSearch = require('../src/main/explorer/darwin-search')
{
  assert.deepEqual(darwinSearch.buildMdfindArgs('report', {}), ['-name', 'report'])
  assert.deepEqual(darwinSearch.buildMdfindArgs('report', { dir: '/Users/alice/Docs' }), ['-onlyin', '/Users/alice/Docs', '-name', 'report'])
  assert.deepEqual(
    darwinSearch.parseMdfindLines('/Users/a/1.txt\n/Users/a/1.txt\nnot-abs\n/Users/a/2.md\n', 10),
    ['/Users/a/1.txt', '/Users/a/2.md']
  )
}

// 7. macOS 垃圾桶 key 安全檢查與 list/purge（使用安全暫存目錄）
const recycleDarwin = require('../src/main/explorer/recycle-darwin')
{
  assert.throws(() => recycleDarwin.parseKey('darwin-trash|../etc/passwd', '/tmp/trash'), { code: 'BAD_PATH', userMessage: '路徑不合法' })
  assert.throws(() => recycleDarwin.parseKey('wrong-prefix|foo', '/tmp/trash'), { code: 'BAD_PATH', userMessage: '路徑不合法' })
  assert.throws(() => recycleDarwin.parseKey('darwin-trash|.DS_Store', '/tmp/trash'), { code: 'BAD_PATH', userMessage: '路徑不合法' })
}

// 8. macOS Homebrew 盤點解析
const darwinInstaller = require('../src/main/app-installer/darwin')
{
  const rows = darwinInstaller.parseBrewInventory(
    JSON.stringify({
      casks: [{ token: 'cursor', name: ['Cursor'], installed: '0.48.0' }],
      formulae: [{ name: 'ripgrep', installed: [{ version: '14.1.0' }] }]
    }),
    JSON.stringify({
      casks: [{ name: 'cursor', current_version: '0.49.1' }],
      formulae: []
    })
  )
  assert.equal(rows.length, 2)
  assert.equal(rows[0].id, 'cursor')
  assert.equal(rows[0].available, '0.49.1')
  assert.equal(rows[1].id, 'ripgrep')
  assert.equal(rows[1].available, '')
}

// 9. AI Web Client Hints 平台一致性 & 更新鏡像支援 macOS .dmg / .zip
const aiWeb = require('../src/main/ai-web')
const mirrors = require('../src/main/update-mirrors')
{
  const macHints = aiWeb.clientHints('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36')
  assert.equal(macHints['sec-ch-ua-platform'], '"macOS"')
  const winHints = aiWeb.clientHints('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36')
  assert.equal(winHints['sec-ch-ua-platform'], '"Windows"')

  const macZip = mirrors.downloadUrls('https://github.com/RX5950XT/AxonDeck/releases/download/v1.90.0/AxonDeck-1.90.0-arm64.zip')
  assert.equal(macZip.length, mirrors.MIRRORS.length + 1)
  const macDmg = mirrors.downloadUrls('https://github.com/RX5950XT/AxonDeck/releases/download/v1.90.0/AxonDeck-1.90.0-arm64.dmg')
  assert.equal(macDmg.length, mirrors.MIRRORS.length + 1)
  const yml = mirrors.downloadUrls('https://github.com/RX5950XT/AxonDeck/releases/download/v1.90.0/latest-mac.yml')
  assert.equal(yml.length, 1, 'latest-mac.yml 必須只從 GitHub 官方讀取（信任根）')
}

// 10. macOS 打包設定、ICNS 檔頭、Entitlements 與 Artifact 檢查器
{
  const pkg = require('../package.json')
  assert.equal(pkg.build.mac.icon, 'build/icon.icns')
  assert.equal(pkg.build.mac.hardenedRuntime, true)
  assert.equal(pkg.build.mac.entitlements, 'build/entitlements.mac.plist')
  assert.ok(pkg.build.mac.extendInfo.NSMicrophoneUsageDescription)
  assert.ok(pkg.build.mac.extendInfo.NSScreenCaptureUsageDescription)
  assert.ok(pkg.build.mac.extendInfo.NSAppleEventsUsageDescription)

  for (const icnsRel of ['assets/icon.icns', 'build/icon.icns']) {
    const buf = fs.readFileSync(path.join(ROOT, icnsRel))
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'icns', `${icnsRel} 必須是有效 Apple ICNS 檔頭`)
    assert.equal(buf.readUInt32BE(4), buf.length, `${icnsRel} 長度標頭必須吻合檔案大小`)
  }
  for (const plistRel of ['build/entitlements.mac.plist', 'build/entitlements.mac.inherit.plist']) {
    const xml = fs.readFileSync(path.join(ROOT, plistRel), 'utf8')
    assert.ok(xml.includes('com.apple.security.cs.allow-jit'))
  }
  assert.ok(fs.existsSync(path.join(ROOT, '.github/workflows/release-macos.yml')))

  const checkMac = require('./check-macos-artifacts')
  const dir = tempDir('macos-check-')
  const big = Buffer.alloc(2 * 1024 * 1024, 0x41)
  const dmg = path.join(dir, 'AxonDeck-1.90.0-arm64.dmg')
  const zip = path.join(dir, 'AxonDeck-1.90.0-arm64.zip')
  fs.writeFileSync(dmg, big)
  fs.writeFileSync(zip, big)
  const hash = checkMac.sha512Base64(zip)
  fs.writeFileSync(path.join(dir, 'latest-mac.yml'), `version: 1.90.0\nfiles:\n  - url: AxonDeck-1.90.0-arm64.zip\n    sha512: ${hash}\n`)
  const list = checkMac.verifyArtifacts({ arch: 'arm64', version: '1.90.0' }, dir)
  assert.equal(list.length, 3)
}

// 11. Metal 裝置、可用記憶體、nvm 版本、Homebrew 去重與失敗原因、多選壓縮、sysctl
{
  const { parseDevices } = require('../src/main/hfmodels/hardware')
  const { eligibleDevices } = require('../src/main/gpu-capability')
  const real = Object.getOwnPropertyDescriptor(process, 'platform')
  const devices = parseDevices('Available devices:\n  MTL0: Apple M2 (5461 MiB, 5460 MiB free)\n  MTL1: Apple Paravirtual device (8192 MiB, 8192 MiB free)\n  BLAS0: Accelerate (0 MiB, 0 MiB free)')
  assert.deepEqual([devices[0].id, devices[0].backend], ['MTL0', 'Metal'])
  try {
    Object.defineProperty(process, 'platform', { ...real, value: 'darwin' })
    assert.deepEqual(eligibleDevices(devices).map((d) => d.id), ['MTL0'], '8GB Mac 走 GPU，虛擬機的 GPU 不走')
  } finally {
    Object.defineProperty(process, 'platform', real)
  }

  const free = darwin.freeMemoryBytes({ free: 100 * 1024, fileBacked: 2048 * 1024, purgeable: 0 })
  assert.ok(free >= Math.min(require('node:os').totalmem(), 2148 * 1024 * 1024), '檔案快取要算進可用記憶體')

  const home = tempDir('macos-nvm-')
  for (const v of ['v9.11.2', 'v22.3.0', 'v18.20.4']) fs.mkdirSync(path.join(home, '.nvm', 'versions', 'node', v), { recursive: true })
  assert.ok(darwin.augmentedPath('', home).includes('v22.3.0'), 'nvm 要照數字挑最新版')

  const [cask] = darwinInstaller.parseBrewInventory(JSON.stringify({ casks: [{ token: 'iterm2', name: ['iTerm2'], artifacts: [{ app: ['iTerm.app'] }, { zap: [] }] }] }), '')
  assert.deepEqual(cask.appNames, ['iTerm'])
  assert.equal(darwinInstaller.plistString('<key>CFBundleShortVersionString</key>\n\t<string>1.2</string>', 'CFBundleShortVersionString'), '1.2')
  assert.match(darwinInstaller.brewFailure('sudo: a terminal is required to read the password', ['install', '--cask', 'x'], 1), /brew install --cask x/)

  assert.deepEqual(darwinProbe.parseSysctl('hw.physicalcpu: 8\nkern.hv_support: 1\nbad'), { 'hw.physicalcpu': 8, 'kern.hv_support': 1 })
}

console.log('test-macos-port: all assertions passed')
