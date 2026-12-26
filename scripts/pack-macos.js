'use strict'

/**
 * macOS 打包腳本：lint → 建置 Rust axondeck-probe 與 axondeck-studio（若裝有 cargo）→ electron-builder 打 dmg／zip → 驗證產物。
 *
 * 用法：
 *   node scripts/pack-macos.js                 # 依本機架構（arm64／x64）打包 dmg + zip
 *   node scripts/pack-macos.js --arch arm64    # 指定 arm64
 *   node scripts/pack-macos.js --arch x64      # 指定 x64
 *   node scripts/pack-macos.js --dir           # 只打 .app 目錄（快速預覽）
 *   node scripts/pack-macos.js --skip-probe    # 略過 Rust 編譯（probe、studio 都已編好）
 */

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const pkg = require('../package.json')

function parseArgs(argv) {
  const opts = { arch: process.arch === 'arm64' ? 'arm64' : 'x64', dir: false, skipProbe: false, skipLint: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--dir') opts.dir = true
    else if (a === '--skip-probe') opts.skipProbe = true
    else if (a === '--skip-lint') opts.skipLint = true
    else if (a === '--arch' && argv[i + 1]) { opts.arch = argv[++i] }
  }
  if (!['arm64', 'x64', 'universal'].includes(opts.arch)) {
    throw new Error(`不支援的架構：${opts.arch}（限 arm64 / x64 / universal）`)
  }
  return opts
}

// GitHub Actions 沒設的 secret 會變成空字串環境變數；electron-builder 把空的 CSC_LINK 當成路徑解析到工作目錄，報「not a file」
const SIGNING_ENV = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => !(SIGNING_ENV.includes(k) && v === '')))

function run(cmd, args, label) {
  console.log(`\n[pack-macos] ${label}: ${cmd} ${args.join(' ')}`)
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', env: childEnv })
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error(`${label} 失敗（exit ${res.status}）`)
}

function hasCargo() {
  return spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('[pack-macos] 必須在 macOS 上執行打包（或透過 .github/workflows/release-macos.yml 在 macOS runner 建置）。')
    process.exit(1)
  }
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.skipLint) run('npm', ['run', 'lint'], '靜態檢查')
  run('npx', ['vite', 'build'], '建置前端（Vite）')
  if (!opts.skipProbe && hasCargo()) {
    run('npm', ['run', 'build:probe:mac'], '編譯 macOS 原生 Rust probe')
    run('npm', ['run', 'build:studio:mac'], '編譯 macOS 喚醒詞引擎')
  } else if (!fs.existsSync(path.join(ROOT, 'resources', 'probe', 'axondeck-probe'))) {
    console.warn('[pack-macos] 未找到 resources/probe/axondeck-probe；將使用純 Node 退路。')
  }
  // 目標寫在命令列：package.json 的 mac.target 每個都帶 arch: [arm64, x64]，會蓋掉 --x64／--arm64，
  // 一台 runner 就把兩個架構都打一遍（另一個架構的原生模組不對），latest-mac.yml 也會多出兩筆錯的
  const builderArgs = ['electron-builder', '--mac', ...(opts.dir ? [] : ['dmg', 'zip'])]
  if (opts.dir) builderArgs.push('--dir')
  if (opts.arch === 'arm64') builderArgs.push('--arm64')
  else if (opts.arch === 'x64') builderArgs.push('--x64')
  else if (opts.arch === 'universal') builderArgs.push('--universal')
  builderArgs.push('--publish', 'never')

  // 未設定 Apple Developer 憑證（CSC_LINK／CSC_NAME）時使用 ad-hoc 簽章（"-"）並關閉 hardenedRuntime：
  // Apple Silicon 要求所有 Mach-O 至少有 ad-hoc 簽章（直接 identity=null 會因 Info.plist 變動導致啟動 SIGKILL）。
  if (!process.env.CSC_LINK && !process.env.CSC_NAME) {
    builderArgs.push('-c.mac.identity=-', '-c.mac.hardenedRuntime=false')
    console.log('[pack-macos] 未設定 CSC_LINK／CSC_NAME，使用 ad-hoc 簽章（-）。')
  }

  // hdiutil 卸載 DMG 偶爾回「Resource busy」（XProtect／Spotlight 還在掃剛做好的映像，GitHub runner 常見）：重來就好
  for (let attempt = 1; ; attempt += 1) {
    try {
      run('npx', builderArgs, `打包 macOS (${opts.arch})${attempt > 1 ? ` 第 ${attempt} 次` : ''}`)
      break
    } catch (err) {
      if (attempt >= 3) throw err
      console.warn(`[pack-macos] 打包失敗，10 秒後重試：${err.message}`)
      spawnSync('/bin/sleep', ['10'])
    }
  }

  if (!opts.dir) {
    run('node', ['scripts/check-macos-artifacts.js', '--arch', opts.arch, '--version', pkg.version], '檢查 macOS 產物')
  }
}

if (require.main === module) {
  try { main() } catch (err) {
    console.error('[pack-macos] 失敗:', err?.message || err)
    process.exit(1)
  }
}

module.exports = { parseArgs }
