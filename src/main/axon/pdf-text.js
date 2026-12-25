'use strict'

/**
 * 讀 PDF 裡的字；掃描的（整頁是一張圖、沒有字）就把那張圖拿出來給模型看。
 * pdf.js 是給瀏覽器用的，這裡只用它解析，不畫頁面，所以缺的東西給空殼就好。
 */

const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')
const { picture, toJpeg } = require('./image-tools')
const { fromPdf } = require('./pixels')

/** 一頁的字少於這麼多就當成掃描的 */
const FEW_CHARS = 20
const MAX_PICTURES = 6
/** 掃描的字要看得清楚 */
const PAGE_EDGE = 1600
const MAX_PAGES = 3000

const root = path.dirname(require.resolve('pdfjs-dist/package.json'))

/** pdf.js 要的字碼表、字型：直接讀檔（這裡沒有網頁可以下載） */
class FileFactory {
  constructor({ cMapUrl, standardFontDataUrl, wasmUrl }) { this.places = { cMapUrl, standardFontDataUrl, wasmUrl } }

  async fetch({ kind, filename }) { return new Uint8Array(await fs.promises.readFile(path.join(this.places[kind], filename))) }
}

let loading = null
function loadLib() {
  loading ||= (async () => {
    globalThis.DOMMatrix ??= class { constructor() { Object.assign(this, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) } }
    globalThis.Path2D ??= class {}
    globalThis.ImageData ??= class {}
    const at = (name) => pathToFileURL(path.join(root, 'build', name)).href
    // 先把解析的那一半放好，它就不會去開網頁才有的 Worker
    globalThis.pdfjsWorker = await import(at('pdf.worker.min.mjs'))
    return import(at('pdf.min.mjs'))
  })()
  loading.catch(() => { loading = null })
  return loading
}

async function openPdf(lib, file) {
  // pdf.js 規定資料夾要用斜線結尾
  const folder = (name) => `${path.join(root, name)}/`
  const task = lib.getDocument({
    data: new Uint8Array(await fs.promises.readFile(file)),
    cMapUrl: folder('cmaps'), cMapPacked: true, standardFontDataUrl: folder('standard_fonts'), wasmUrl: folder('wasm'),
    BinaryDataFactory: FileFactory, useWorkerFetch: false, useWasm: false, useSystemFonts: false, isEvalSupported: false,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false, verbosity: 0
  })
  try {
    return { task, doc: await task.promise }
  } catch (error) {
    await task.destroy().catch(() => {})
    if (error?.name === 'PasswordException') throw new Error('這份 PDF 有密碼，請使用者先把密碼拿掉再給。')
    throw new Error('這份 PDF 打不開，可能壞掉了。')
  }
}

/** 這一頁最大的那張圖；沒有就 null */
async function biggestImage(lib, page) {
  const { fnArray, argsArray } = await page.getOperatorList()
  const kinds = new Set([lib.OPS.paintImageXObject, lib.OPS.paintInlineImageXObject])
  const found = fnArray.flatMap((fn, index) => (kinds.has(fn) ? [argsArray[index][0]] : []))
  const images = await Promise.all(found.map((one) => (typeof one === 'string' ? new Promise((resolve) => { (one.startsWith('g_') ? page.commonObjs : page.objs).get(one, resolve) }) : one)))
  return images.filter((image) => image?.data).sort((a, b) => b.width * b.height - a.width * a.height)[0] || null
}

/** 「3-5,8」→ [3, 4, 5, 8]；沒寫就是全部 */
function pagesOf(range, total) {
  if (!range) return Array.from({ length: Math.min(total, MAX_PAGES) }, (_, index) => index + 1)
  const picked = String(range).split(/[,、，]/).flatMap((part) => {
    const [, from, to = from] = part.trim().match(/^(\d+)(?:\s*[-–~到]\s*(\d+))?$/) || []
    return from ? Array.from({ length: Math.max(0, Math.min(Number(to), total) - Number(from) + 1) }, (_, index) => Number(from) + index) : []
  })
  const pages = [...new Set(picked)].filter((number) => number >= 1).sort((a, b) => a - b)
  if (!pages.length) throw new Error(`pages 要寫成「3-5」這樣，這份 PDF 有 ${total} 頁。`)
  return pages
}

/**
 * @param {string} file
 * @param {{ pages?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<{ text: string, about: string, pictures: any[] }>}
 */
async function readPdf(file, { pages = '', signal } = {}) {
  const lib = await loadLib()
  const { task, doc } = await openPdf(lib, file)
  try {
    const out = []
    const pictures = []
    const unseen = []
    for (const number of pagesOf(pages, doc.numPages)) {
      if (signal?.aborted) throw new Error('使用者按了停止')
      const page = await doc.getPage(number)
      const { items } = await page.getTextContent()
      const text = items.map((item) => `${item.str || ''}${item.hasEOL ? '\n' : ''}`).join('').trim()
      let note = ''
      if (text.length < FEW_CHARS) {
        const image = pictures.length < MAX_PICTURES ? await biggestImage(lib, page) : null
        if (image) {
          pictures.push(picture(toJpeg(fromPdf(image, page.rotate), PAGE_EDGE)))
          note = `（掃描的，看第 ${pictures.length} 張圖）`
        } else if (pictures.length >= MAX_PICTURES) unseen.push(number)
      }
      page.cleanup()
      out.push(`## 第 ${number} 頁${note}\n${text}`)
    }
    const more = unseen.length ? `第 ${unseen[0]} 頁起還有 ${unseen.length} 頁幾乎沒有字，可能也是掃描的；要看就用 pages 指定，一次最多 ${MAX_PICTURES} 頁。` : ''
    return { text: out.join('\n\n'), about: `共 ${doc.numPages} 頁。${more}`, pictures }
  } finally {
    await task.destroy().catch(() => {})
  }
}

module.exports = { readPdf, pagesOf }
