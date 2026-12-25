'use strict'

/**
 * Axon 在對話裡畫的圖（模型寫的 HTML／SVG）放在這個協定的 iframe 裡。
 *
 * 內容由頁面用 postMessage 送進去，這裡只給空框。獨立協定才有自己的 CSP：框裡可以跑模型寫的互動程式，
 * 但完全沒有網路、讀不到任何檔案，頁面本身照舊禁止行內腳本。讀過惡意網頁的模型也沒辦法靠圖把資料帶出去。
 */

const fs = require('fs')
const path = require('path')

const SCHEME = 'axon-visual'
const PRIVILEGES = { scheme: SCHEME, privileges: { standard: true, secure: true } }
const DIR = path.join(__dirname, '../../renderer/visual')
const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-DNS-Prefetch-Control': 'off',
  'Content-Security-Policy': [
    "default-src 'none'", "style-src 'unsafe-inline'", "script-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:',
    'media-src data: blob:', "base-uri 'none'", "form-action 'none'"
  ].join('; ')
}

let page = ''
function framePage() {
  const read = (name) => fs.readFileSync(path.join(DIR, name), 'utf8')
  page ||= `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><style>${read('frame.css')}</style></head><body><div id="axon-visual-root"></div><script>${read('chart.js')}</script><script>${read('marks.js')}</script><script>${read('frame.js')}</script></body></html>`
  return page
}

/** @param {Electron.Protocol} protocol */
function register(protocol) {
  protocol.handle(SCHEME, () => new Response(framePage(), { headers: HEADERS }))
}

/** 框裡的程式不准把自己換成別的網頁：網址本身就能夾帶資料。點連結走 postMessage 交給頁面開 */
function lockFrames(contents) {
  contents.on('will-frame-navigate', (event) => {
    const from = [event.initiator, event.frame].map((frame) => frame?.url || '')
    if (from.some((url) => url.startsWith(`${SCHEME}:`))) event.preventDefault()
  })
}

module.exports = { PRIVILEGES, register, lockFrames }
