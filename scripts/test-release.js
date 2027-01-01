'use strict'

/**
 * 發行與更新：三個平台產出的檔名、更新清單、下載網址要彼此對得上，打包設定指到的檔都要在。
 * 不打包、不連網。用法：node scripts/test-release.js
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const yaml = require('js-yaml')
const { fc, property, run } = require('./lib/property')
const artifacts = require('./lib/linux-artifacts')
const linux = require('../src/main/updater-linux')
const mirrors = require('../src/main/update-mirrors')

const ROOT = path.join(__dirname, '..')
const pkg = require('../package.json')
const VERSION = fc.tuple(fc.nat(99), fc.nat(99), fc.nat(99)).map((v) => v.join('.'))
const ARCH = fc.constantFrom(...artifacts.ARCHES)
const RELEASES = 'https://github.com/RX5950XT/AxonDeck/releases/'

property('Linux：更新時說要下載的檔，就是發行時上傳的那個檔，網址也對', [VERSION, ARCH, fc.constantFrom('appimage', 'deb', 'rpm')], (version, arch, kind) => {
  const file = linux.assetName(kind, version, arch)
  const uploaded = artifacts.uploadList(version, arch, path.join(ROOT, 'no-such-dir')).map((full) => path.basename(full))
  assert.ok(uploaded.includes(file), `${file} 不在 ${uploaded}`)
  assert.equal(linux.releaseUrl(version), `${RELEASES}tag/v${version}`)
})

property('更新頁網址：版號是亂寫的也只會開到自己的發行頁', fc.string(), (version) => {
  const url = new URL(linux.releaseUrl(version))
  assert.ok(url.href.startsWith(RELEASES) && !url.search && !url.hash)
})

property('下載鏡像：三個平台的安裝檔都有鏡像、官方墊底；更新清單與別人的網址絕不走鏡像', [VERSION, fc.constantFrom('exe', 'dmg', 'zip', 'AppImage', 'deb', 'rpm', 'yml', 'blockmap'), fc.boolean()], (version, ext, ours) => {
  const url = `${ours ? RELEASES : 'https://github.com/someone/else/releases/'}download/v${version}/AxonDeck-${version}.${ext}`
  const urls = mirrors.downloadUrls(url).map(String)
  assert.equal(urls.at(-1), url)
  assert.equal(urls.length > 1, ours && !['yml', 'blockmap'].includes(ext))
  assert.ok(urls.every((u) => u.endsWith(url) && u.startsWith('https://')))
})

const ENTRY = fc.record({ sha512: fc.stringMatching(/^[A-Za-z0-9+/]{20}==$/), size: fc.integer({ min: 1 }) })
property('簽章後改寫更新清單：只有那個檔的雜湊與大小變，其他一字不動', [VERSION, fc.array(ENTRY, { minLength: 1, maxLength: 4 }), ENTRY, fc.nat()], (version, entries, next, at) => {
  const files = entries.map((entry, i) => ({ url: `AxonDeck-${version}-${i}.rpm`, ...entry }))
  const before = { version, files, path: files[0].url, sha512: files[0].sha512, releaseDate: '2026-01-01T00:00:00.000Z' }
  const index = at % files.length
  const text = artifacts.patchManifest(yaml.dump(before, { lineWidth: -1 }), files[index].url, next.sha512, next.size)
  const wanted = { ...before, files: files.map((file, i) => (i === index ? { ...file, ...next } : file)), sha512: index === 0 ? next.sha512 : before.sha512 }
  assert.deepEqual(yaml.load(text, { schema: yaml.JSON_SCHEMA }), wanted)
  assert.deepEqual({ ...artifacts.manifestEntry(text, files[index].url) }, { ...next })
})

property('執行檔是哪種處理器：只認得真的執行檔，亂七八糟的內容不會認錯', [ARCH, fc.boolean(), fc.uint8Array({ maxLength: 40 })], (arch, little, junk) => {
  const head = Buffer.alloc(20)
  head.writeUInt32BE(0x7f454c46)
  head[5] = little ? 1 : 2
  head[little ? 'writeUInt16LE' : 'writeUInt16BE'](artifacts.ELF_MACHINE[arch], 18)
  assert.equal(artifacts.elfMachine(head), artifacts.ELF_MACHINE[arch])
  if (Buffer.from(junk.subarray(0, 4)).toString('latin1') !== '\x7fELF') assert.equal(artifacts.elfMachine(Buffer.from(junk)), -1)
})

/** 每一個都要成立：全部看過，把不成立的列出來 */
const every = (name, list, ok) => property(`${name}（${list.length} 個）`, fc.constant(list), (rows) => {
  assert.ok(rows.length)
  assert.deepEqual(rows.filter((row) => !ok(row)), [])
}, { runs: 1 })
const strings = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [])
const tracked = (text) => text.match(/(?:^|[\s"'=(])((?:scripts|build|src)\/[\w./-]+\.\w+)/g)?.map((m) => m.replace(/^[\s"'=(]/, '')) || []
every('打包設定指到的圖示、權限檔、腳本都在', strings(pkg.build).flatMap(tracked), (file) => fs.existsSync(path.join(ROOT, file)))
every('npm 指令用到的腳本都在', strings(pkg.scripts).flatMap(tracked), (file) => fs.existsSync(path.join(ROOT, file)))

const WORKFLOWS = fs.readdirSync(path.join(ROOT, '.github/workflows')).map((file) => ({ file, text: fs.readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8') }))
const steps = WORKFLOWS.flatMap(({ file, text }) => Object.values(yaml.load(text).jobs).flatMap((job) => (job.steps || []).map((step) => ({ file, run: String(step.run || '') }))))
every('自動流程用到的腳本都在', steps.flatMap(({ file, run: code }) => tracked(code).map((script) => `${file}: ${script}`)), (row) => fs.existsSync(path.join(ROOT, row.split(': ')[1])))
every('自動流程用到的 npm 指令都有', steps.flatMap(({ file, run: code }) => [...code.matchAll(/npm run ([\w:-]+)/g)].map((m) => `${file}: ${m[1]}`)), (row) => pkg.scripts[row.split(': ')[1]])

run()
