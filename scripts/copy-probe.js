/**
 * `npm run build:probe` 的第二步：把 cargo 產出的 axondeck-probe.exe 放到 resources/probe/
 * （打包時由 extraResources 帶進 resources/probe/，見 src/main/native-probe.js）。
 * axondeck-term.exe＝終端機背景宿主（同一個 crate 的第二支，見 src/main/terminal/host-runtime.js）。
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const dir = path.join(ROOT, 'resources', 'probe')
const onlyIdx = process.argv.indexOf('--only')
const bins = onlyIdx >= 0 && process.argv[onlyIdx + 1]
  ? [process.argv[onlyIdx + 1]]
  : process.platform === 'win32'
    ? ['axondeck-probe.exe', 'axondeck-term.exe', 'axondeck-shell.exe']
    : ['axondeck-probe']

fs.mkdirSync(dir, { recursive: true })
for (const name of bins) {
  const from = path.join(ROOT, 'native', 'axondeck-probe', 'target', 'release', name)
  const to = path.join(dir, name)
  fs.copyFileSync(from, to)
  if (process.platform !== 'win32') fs.chmodSync(to, 0o755)
  console.log(`[build:probe] ${path.join(path.relative(ROOT, dir), name)}（${fs.statSync(from).size} bytes）`)
}
