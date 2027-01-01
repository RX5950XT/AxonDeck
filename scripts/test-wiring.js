'use strict'

/**
 * 接線：只看「每一個都要成立」的規則，不比對程式怎麼寫。
 * - 畫面會呼叫的每個頻道，主程式都有人接；鈴響了也真的有人按
 * - 每個相對路徑的 require／import 都指得到檔案（大小寫也要對，Linux 才找得到）
 * - 獨立跑的終端機宿主，載入時只碰得到會跟著複製過去的檔
 * - 不經過打包就直接開的視窗，用到的腳本瀏覽器自己載得動
 * - 主題與終端機配色，主程式和畫面兩邊認得的一樣
 * 用法：node scripts/test-wiring.js
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { fc, property, run } = require('./lib/property')

const ROOT = path.join(__dirname, '..')
function sources(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) return ['node_modules', 'assets', 'fixtures'].includes(entry.name) ? [] : sources(rel)
    return /\.(js|mjs|cjs)$/.test(entry.name) ? [rel] : []
  })
}

/** 一個檔案裡所有「函式（第一個參數是字串）」：用真的語法樹，換行、引號、註解都不影響 */
function callsIn(parse, rel) {
  const calls = []
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^#!.*/, '')
  const add = (on, name, source, top) => { if (typeof source?.value === 'string') calls.push({ rel, on, name, arg: source.value, top }) }
  const visit = (node, depth) => {
    if (Array.isArray(node)) return node.forEach((child) => visit(child, depth))
    if (!node || typeof node.type !== 'string') return
    if (node.type === 'CallExpression') add(node.callee.object?.name || '', node.callee.property?.name || node.callee.name, node.arguments[0], depth === 0)
    if (/^(Import|Export)/.test(node.type)) add('', 'import', node.source, true)
    if (node.type === 'NewExpression' && node.callee.name === 'URL' && node.arguments[1]?.object?.type === 'MetaProperty') {
      const [target] = node.arguments
      if (target.type === 'TemplateLiteral' && target.expressions.length) calls.push({ rel, name: 'url-with-variable', arg: code.slice(target.start, target.end) })
      else add('', 'fixed-url', target, false)
    }
    const inner = depth + (/Function/.test(node.type) ? 1 : 0)
    for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value, inner)
  }
  visit(parse(code, { allowReturnOutsideFunction: true }), 0)
  return calls
}

import('vite').then(({ parseAst }) => {
const read = (dir) => sources(dir).flatMap((rel) => callsIn(parseAst, rel))
const main = [...read('src/main'), ...read('src/shared')]
const preload = read('src/preload')
const renderer = read('src/renderer')
const all = [...main, ...preload, ...renderer, ...read('scripts')]
/** 每一個都要成立：不抽樣，全部看過，把不成立的列出來 */
const every = (name, list, ok) => property(`${name}（${list.length} 個）`, fc.constant(list), (rows) => {
  assert.ok(rows.length)
  assert.deepEqual([...new Set(rows.filter((row) => !ok(row)).map((row) => `${row.rel}: ${row.arg}`))], [])
}, { runs: 1 })

// 主程式裡出現過的每個字串：頻道有時先存成常數、或用迴圈一次接好幾個
const mainText = [...sources('src/main'), ...sources('src/shared')].map((rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')).join('\n')
const mentioned = (channel) => ["'", '"', '`'].some((q) => mainText.includes(q + channel + q))
const isRenderer = (call) => call.on === 'ipcRenderer'
every('畫面呼叫的頻道，主程式都有人接', preload.filter((c) => isRenderer(c) && ['invoke', 'send', 'sendSync'].includes(c.name)), (c) => mentioned(c.arg))
every('畫面在等的通知，主程式真的會發', preload.filter((c) => isRenderer(c) && c.name === 'on'), (c) => mentioned(c.arg))

/** 不看作業系統怎麼對大小寫，一段一段照真的檔名比 */
const listing = new Map()
function existsExactly(full) {
  const dir = path.dirname(full)
  if (!listing.has(dir)) listing.set(dir, fs.existsSync(dir) ? new Set(fs.readdirSync(dir)) : new Set())
  return listing.get(dir).has(path.basename(full)) && (path.relative(ROOT, dir) === '' || existsExactly(dir))
}
const resolveFile = (rel, spec) => ['', '.js', '.mjs', '.cjs', '.json', '/index.js'].map((ext) => path.join(ROOT, path.dirname(rel), spec.split('?')[0] + ext))
  .find((full) => existsExactly(full) && fs.statSync(full).isFile())
every('引用的檔案都存在，大小寫也一樣', all.filter((c) => ['require', 'import'].includes(c.name) && /^\.\.?\//.test(c.arg)), (c) => resolveFile(c.rel, c.arg))

const host = [...fs.readFileSync(path.join(ROOT, 'src/main/terminal/host-runtime.js'), 'utf8').matchAll(/HOST_FILES = ([\s\S]*?)\nconst /g)][0][1]
const copied = [...host.matchAll(/'([\w-]+\.js)'/g)].map((m) => `src/main/terminal/${m[1]}`)
every('終端機宿主一載入就要用的檔，都會跟著複製過去', main.filter((c) => copied.includes(c.rel) && c.top && c.name === 'require' && c.arg.startsWith('.')),
  (c) => copied.includes(path.relative(ROOT, resolveFile(c.rel, c.arg) || '').replaceAll('\\', '/')))

// Vite 打包會把帶變數的改成 undefined：開發時好好的，正式版才打不開
every('畫面載入資源的網址，打包後還是同一個', renderer.filter((c) => ['fixed-url', 'url-with-variable'].includes(c.name)),
  (c) => c.name === 'fixed-url' && fs.existsSync(path.join(ROOT, path.dirname(c.rel), c.arg)))

/** 這些視窗直接讀原始檔、不經過 Vite：樣式只能用 <link>，套件名稱瀏覽器也看不懂 */
const PAGES = 'src/renderer/pages'
const queue = fs.readdirSync(path.join(ROOT, PAGES)).filter((name) => name.endsWith('.html')).flatMap((name) =>
  [...fs.readFileSync(path.join(ROOT, PAGES, name), 'utf8').matchAll(/<script[^>]+src="(\.[^"]+)"/g)].map((m) => path.posix.join(PAGES, m[1])))
const loaded = new Set(queue)
for (const rel of loaded) {
  for (const call of renderer.filter((c) => c.rel === rel && c.name === 'import')) {
    const full = /^\./.test(call.arg) && resolveFile(rel, call.arg)
    if (full) loaded.add(path.relative(ROOT, full).replaceAll('\\', '/'))
  }
}
every('獨立視窗用到的腳本，瀏覽器自己就載得動', renderer.filter((c) => loaded.has(c.rel) && c.name === 'import'),
  (c) => /^https?:/.test(c.arg) || (/^\.\.?\//.test(c.arg) && /\.m?js$/.test(c.arg)))

const text = [...sources('src'), ...sources('scripts')].map((rel) => ({ rel, arg: '有看不見的控制字元', code: fs.readFileSync(path.join(ROOT, rel), 'utf8') }))
every('原始碼裡沒有看不見的控制字元', text, (row) => ![...row.code].some((c) => c < ' ' && !'\t\r\n'.includes(c)))

const load = (rel) => import(require('node:url').pathToFileURL(path.join(ROOT, rel)).href)
Promise.all([load('src/shared/app-themes.mjs'), load('src/renderer/scripts/term-themes.js')]).then(([{ THEMES, themeFrame }, { TERM_THEMES }]) => {
  const css = fs.readFileSync(path.join(ROOT, 'src/renderer/styles/themes.css'), 'utf8')
  const valueOf = (theme, name) => css.split(`[data-theme="${theme}"] {`)[1]?.split('\n}')[0].match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim()
  every('每個 App 主題：視窗外框的顏色跟畫面一樣', THEMES.map((arg) => ({ rel: 'themes.css', arg })),
    ({ arg }) => themeFrame(arg).background === valueOf(arg, '--app-bg') && themeFrame(arg).text === valueOf(arg, '--text-primary'))
  every('每個終端機配色，主程式都存得進設定', Object.keys(TERM_THEMES).map((arg) => ({ rel: 'term-themes.js', arg })), ({ arg }) => mentioned(arg))
  run()
})
})
