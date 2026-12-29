/**
 * 手機介面。主題、Markdown、Axon 對話的畫法都直接用電腦版那幾支，兩邊才會長得一樣；
 * 電腦版才有的東西（Electron API、對話框、檔案預覽）換成 `src/shims` 底下的手機版。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '../..')
const DESK = path.join(ROOT, 'src/renderer')
const OUT = path.join(HERE, '../android/app/src/main/assets/www')
const SHIMS = { './app-dialog.js': 'app-dialog.js', './axon-files.js': 'axon-files.js' }
const VIRTUAL = 'virtual:desk.css'

function between(file, from, to) {
  const text = fs.readFileSync(path.join(DESK, 'styles', file), 'utf8')
  const start = text.indexOf(from)
  const end = text.indexOf(to, start)
  if (start < 0 || end < 0) throw new Error(`${file} 找不到「${from}」到「${to}」這一段，電腦版樣式改過了`)
  return text.slice(start, end)
}

const deskStyles = () => [
  fs.readFileSync(path.join(DESK, 'styles/themes.css'), 'utf8'),
  between('main.css', '/* ===== Markdown', '/* ===== 工具類'),
  between('axon.css', '/* 照片、AI 生的圖', '/* 獨立頁')
].join('\n')

/** Axon 畫圖用的框，內容跟 `src/main/axon/visual.js` 一樣 */
function visualFrame() {
  const read = (name) => fs.readFileSync(path.join(DESK, 'visual', name), 'utf8')
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${read('frame.css')}</style></head><body><div id="axon-visual-root"></div><script>${read('chart.js')}</script><script>${read('marks.js')}</script><script>${read('frame.js')}</script></body></html>`
}

const desk = {
  name: 'desk',
  enforce: 'pre',
  resolveId(source, importer) {
    if (source === VIRTUAL) return `\0${VIRTUAL}`
    if (importer && Object.hasOwn(SHIMS, source) && path.normalize(importer).startsWith(path.join(DESK, 'scripts'))) return path.join(HERE, 'src/shims', SHIMS[source])
    return null
  },
  load(id) { return id === `\0${VIRTUAL}` ? deskStyles() : null },
  transform(code, id) { return id.endsWith('axon-visual.js') ? code.replace("'axon-visual://frame/'", "'/visual'") : null },
  closeBundle() { fs.writeFileSync(path.join(OUT, 'visual.html'), visualFrame()) }
}

export default defineConfig({
  root: HERE,
  base: './',
  publicDir: false,
  plugins: [desk],
  resolve: { alias: { '@desk': path.join(DESK, 'scripts'), '@shared': path.join(ROOT, 'src/shared') } },
  build: { rollupOptions: { input: ['index.html', 'assist.html'].map((name) => path.join(HERE, name)) }, outDir: OUT, emptyOutDir: true, target: 'chrome120', modulePreload: false, chunkSizeWarningLimit: 4000 }
})
