'use strict'

/**
 * 檢查 macOS 打包產物完整性：
 * - 確認 `.dmg`、`.zip`、`latest-mac.yml`（含對應 sha512）都存在且非空
 * - 若在 macOS 上且有 `.app`，驗證 `Info.plist`、原生 `.node` Mach-O 架構與 `app.asar`
 * - `--list` 模式只印出要上傳到 GitHub Release 的檔案清單（給 CI workflow 用）
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const DIST = path.join(ROOT, 'dist')
const { missingAxonFiles } = require('./lib/linux-artifacts')

function parseArgs(argv) {
  const pkg = require('../package.json')
  const opts = { arch: process.arch === 'arm64' ? 'arm64' : 'x64', version: pkg.version, list: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--arch' && argv[i + 1]) opts.arch = argv[++i]
    else if (a === '--version' && argv[i + 1]) opts.version = argv[++i]
    else if (a === '--list') opts.list = true
  }
  return opts
}

function sha512Base64(file) {
  return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64')
}

function expectedFiles(version, arch, distDir = DIST) {
  const dmg = path.join(distDir, `AxonDeck-${version}-${arch}.dmg`)
  const zip = path.join(distDir, `AxonDeck-${version}-${arch}.zip`)
  const blockmap = `${dmg}.blockmap`
  const zipBlockmap = `${zip}.blockmap`
  const yml = path.join(distDir, 'latest-mac.yml')
  const files = [dmg, zip]
  if (fs.existsSync(blockmap)) files.push(blockmap)
  if (fs.existsSync(zipBlockmap)) files.push(zipBlockmap)
  if (fs.existsSync(yml)) files.push(yml)
  return { dmg, zip, yml, files }
}

function checkMachOArch(file, arch) {
  if (process.platform !== 'darwin' || !fs.existsSync(file)) return
  const out = execFileSync('/usr/bin/file', [file], { encoding: 'utf8' })
  const want = arch === 'arm64' ? 'arm64' : 'x86_64'
  if (!out.includes(want)) {
    throw new Error(`Mach-O 架構不符：${file} 期望 ${want}，實際：${out.trim()}`)
  }
}

function verifyArtifacts(opts, distDir = DIST) {
  const { dmg, zip, yml, files } = expectedFiles(opts.version, opts.arch, distDir)
  for (const required of [dmg, zip]) {
    if (!fs.existsSync(required)) throw new Error(`缺少產物：${required}`)
    if (fs.statSync(required).size < 1024 * 1024) throw new Error(`產物大小異常過小：${required}`)
  }
  if (fs.existsSync(yml)) {
    const text = fs.readFileSync(yml, 'utf8')
    const zipHash = sha512Base64(zip)
    if (!text.includes(path.basename(zip))) throw new Error(`latest-mac.yml 未列出 ${path.basename(zip)}`)
    if (!text.includes(zipHash)) throw new Error(`latest-mac.yml 的 sha512 與 ${path.basename(zip)} 不符`)
  }
  const appDir = path.join(distDir, opts.arch === 'arm64' ? 'mac-arm64' : 'mac', 'AxonDeck.app')
  if (fs.existsSync(appDir)) {
    const plist = path.join(appDir, 'Contents', 'Info.plist')
    const asar = path.join(appDir, 'Contents', 'Resources', 'app.asar')
    if (!fs.existsSync(plist)) throw new Error('AxonDeck.app 缺少 Info.plist')
    if (!fs.existsSync(asar)) throw new Error('AxonDeck.app 缺少 app.asar')
    const probe = path.join(appDir, 'Contents', 'Resources', 'probe', 'axondeck-probe')
    if (fs.existsSync(probe)) checkMachOArch(probe, opts.arch)
    const studio = path.join(appDir, 'Contents', 'Resources', 'studio', 'axondeck-studio')
    if (fs.existsSync(studio)) checkMachOArch(studio, opts.arch)
    else console.warn('[check-macos] 沒有影音引擎 studio/axondeck-studio（沒跑 build:studio:mac），這一包沒有喚醒詞、手勢滑鼠與扭頭跟隨')
    const missing = missingAxonFiles(asar)
    if (missing.length) throw new Error(`app.asar 缺少 Axon 的檔案：${missing.join('、')}`)
  }
  return files
}

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    const files = verifyArtifacts(opts)
    if (opts.list) {
      for (const f of files) console.log(f)
    } else {
      console.log(`[check-macos] 驗證通過（${opts.arch} v${opts.version}）：${files.map((f) => path.basename(f)).join(', ')}`)
    }
  } catch (err) {
    console.error('[check-macos] 失敗:', err?.message || err)
    process.exit(1)
  }
}

module.exports = { parseArgs, expectedFiles, verifyArtifacts, sha512Base64 }
