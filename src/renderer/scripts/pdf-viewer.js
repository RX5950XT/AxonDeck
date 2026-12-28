/**
 * 共用 PDF 檢視器：專案頁預覽（含 Office 原始版面）與檔案頁 Quick Look 都用這一份。
 *
 * - 連續捲動、預設符合寬度；工具列可跳頁、縮放、切「符合寬度／整頁」。
 * - 只畫畫面附近的頁（IntersectionObserver），離開的頁把 canvas 放掉，上千頁也不會吃爆記憶體。
 * - 依 devicePixelRatio 畫，高解析螢幕不糊；縮放時先拉伸舊圖、畫好再換，不閃白。
 * - 疊一層 pdf.js 的 TextLayer，文字可以選取、複製；Ctrl+F 全文搜尋（`pdf-search.js`）。
 * - PDF 有內建書籤（outline）就在左邊放目錄，跟著捲動標出目前這一節。
 *
 * ponytail: pdf.js 跑 fake worker（file:// 開不出真 Worker，會自己退回主執行緒），很大的 PDF 會卡一下。
 */

import { nextZoom, ZOOM_MIN, ZOOM_MAX } from './ws-zoom.js'
import { createPdfSearch } from './pdf-search.js'
import { createToc, createTocToggle } from './doc-toc.js'
import { IS_MAC, keyHint, zoomKey } from './key-hint.js'

/** 單張 canvas 的像素上限（約 1600 萬）；超過就降低清晰度，不然 GPU 記憶體會爆 */
const MAX_CANVAS_PIXELS = 16_777_216
/** 頁與頁之間、頁與邊框的距離（CSS px），要跟 main.css 的 .pdfv-pages 對上 */
const PAGE_GAP = 12

let pdfLib = null

// Vite 會改寫 new URL(…, import.meta.url)：帶變數的變成 undefined、指到套件資料夾的變成它的主檔。
// 只指到 node_modules 這一層才會原樣留著（打包版跟著 asar 裡的 node_modules）
const MODULES = new URL('../../../node_modules/', import.meta.url).href
const asset = (rel) => `${MODULES}pdfjs-dist/${rel}`

/** pdf.js 只在真的開了 PDF 才載（那支 min 檔快 500KB，不該進開機路徑） */
async function loadLib() {
  if (!pdfLib) {
    const lib = await import('../../../node_modules/pdfjs-dist/build/pdf.min.mjs')
    // pdf.js v6 一定要有 workerSrc（給空字串會直接拋）
    lib.GlobalWorkerOptions.workerSrc = asset('build/pdf.worker.min.mjs')
    pdfLib = lib
  }
  return pdfLib
}

/** 打不開時給使用者看的原因 */
export function pdfErrorMessage(error) {
  if (error?.name === 'PasswordException') return '這份 PDF 有密碼保護，請用系統程式開啟。'
  return '這份 PDF 打不開。'
}

/**
 * 在 host 裡開一份 PDF。打不開會拋例外（訊息用 `pdfErrorMessage` 轉）。
 *
 * @param {HTMLElement} host
 * @param {string} url `vi-media://` 網址：pdf.js 用 Range 只讀看得到的那幾頁
 * @param {() => boolean} isCurrent 載入途中使用者換檔了就回 false，這份直接丟掉
 * @param {PdfViewState | null} [initial] 上次看到哪（切回分頁時接著看）
 * @returns {Promise<{ dispose: () => void, openSearch: () => void, state: () => PdfViewState | null } | null>}
 */
export async function openPdfViewer(host, url, isCurrent, initial = null) {
  const lib = await loadLib()
  if (!isCurrent()) return null
  // 關掉串流與自動預抓，幾百 MB 的 PDF 也不會整份搬進記憶體。
  // cmaps／standard_fonts 讓沒內嵌字型的中日韓文字、標準字型畫得出來。
  // JPEG2000／JBIG2 圖走 wasm 資料夾裡的純 JS 版：CSP 沒開 'wasm-unsafe-eval'，wasm 本來就編譯不了。
  const task = lib.getDocument({
    url,
    isEvalSupported: false,
    disableStream: true,
    disableAutoFetch: true,
    cMapUrl: asset('cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: asset('standard_fonts/'),
    useWasm: false,
    wasmUrl: asset('wasm/')
  })
  let doc
  try {
    doc = await task.promise
  } catch (error) {
    void task.destroy().catch(() => {})
    throw error
  }
  // pdf.js 6 的 PDFDocumentProxy 沒有 destroy()，要從 loadingTask 收
  if (!isCurrent()) {
    void task.destroy().catch(() => {})
    return null
  }
  const first = await doc.getPage(1)
  if (!isCurrent()) {
    void task.destroy().catch(() => {})
    return null
  }
  return createViewer(host, lib, doc, task, first, initial)
}

/** @returns {HTMLButtonElement} */
function barButton(text, title) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'pdfv-btn'
  button.textContent = text
  button.title = title
  return button
}

function buildDom(host, numPages) {
  const root = document.createElement('div')
  root.className = 'pdfv'
  const bar = document.createElement('div')
  bar.className = 'pdfv-bar'
  const prev = barButton('‹', '上一頁')
  const pageInput = document.createElement('input')
  pageInput.className = 'pdfv-page-input'
  pageInput.inputMode = 'numeric'
  pageInput.setAttribute('aria-label', '目前頁碼')
  const total = document.createElement('span')
  total.className = 'pdfv-total'
  total.textContent = `/ ${numPages}`
  const next = barButton('›', '下一頁')
  const sep = document.createElement('span')
  sep.className = 'pdfv-sep'
  const zoomOut = barButton('−', keyHint('縮小（Ctrl+滾輪）'))
  const zoomLabel = document.createElement('span')
  zoomLabel.className = 'pdfv-zoom'
  const zoomIn = barButton('+', keyHint('放大（Ctrl+滾輪）'))
  const fitWidth = barButton('符合寬度', '頁寬貼齊視窗')
  const fitPage = barButton('整頁', '一次看到整頁')
  const find = document.createElement('span')
  find.className = 'pdfv-find'
  const findInput = document.createElement('input')
  findInput.className = 'pdfv-find-input'
  findInput.type = 'search'
  findInput.placeholder = keyHint('搜尋（Ctrl+F）')
  findInput.spellcheck = false
  findInput.setAttribute('aria-label', '在 PDF 裡搜尋')
  const findCount = document.createElement('span')
  findCount.className = 'pdfv-find-count'
  findCount.setAttribute('aria-live', 'polite')
  const findPrev = barButton('↑', keyHint('上一個（Shift+Enter）'))
  const findNext = barButton('↓', keyHint('下一個（Enter／F3）'))
  find.append(findInput, findCount, findPrev, findNext)
  bar.append(prev, pageInput, total, next, sep, zoomOut, zoomLabel, zoomIn, fitWidth, fitPage, find)
  const scroller = document.createElement('div')
  scroller.className = 'pdfv-scroll'
  scroller.tabIndex = 0
  const pages = document.createElement('div')
  pages.className = 'pdfv-pages'
  scroller.appendChild(pages)
  // 目錄載到了才插到捲動區左邊（見 loadOutline）
  const main = document.createElement('div')
  main.className = 'pdfv-main'
  main.appendChild(scroller)
  root.append(bar, main)
  host.replaceChildren(root)
  return { root, bar, main, prev, pageInput, next, zoomOut, zoomLabel, zoomIn, fitWidth, fitPage, scroller, pages,
    find: { input: findInput, count: findCount, prev: findPrev, next: findNext } }
}

/**
 * @param {HTMLElement} host
 * @param {any} lib
 * @param {any} doc
 * @param {any} task
 * @param {any} first 第 1 頁：還沒量到的頁先用它的尺寸佔位（絕大多數 PDF 每頁一樣大）
 * @param {PdfViewState | null} initial
 */
function createViewer(host, lib, doc, task, first, initial) {
  const CSS_UNITS = lib.PixelsPerInch.PDF_TO_CSS_UNITS
  const dom = buildDom(host, doc.numPages)
  const base = first.getViewport({ scale: CSS_UNITS })
  /** @type {'width' | 'page' | 'custom'} */
  let mode = 'width'
  let scale = 1
  let current = 1
  let disposed = false
  let frame = 0
  /** @type {PdfViewState | null} 最後一次看得見時的位置；分頁切走時 scroller 已經 display:none，當下量不到 */
  let lastState = null

  const pages = Array.from({ length: doc.numPages }, (_, i) => {
    const div = document.createElement('div')
    div.className = 'pdfv-page'
    div.dataset.page = String(i + 1)
    dom.pages.appendChild(div)
    return { num: i + 1, div, w: base.width, h: base.height, page: i === 0 ? first : null,
      canvas: null, text: null, links: false, drawnScale: 0, task: null, token: 0, near: false }
  })

  const fitScale = (which) => {
    // 多扣 2px：高 DPI 下頁寬取整會多出零點幾 px，剛好撐出一條橫向捲軸
    const width = Math.max(50, dom.scroller.clientWidth - PAGE_GAP * 2 - 2)
    const height = Math.max(50, dom.scroller.clientHeight - PAGE_GAP * 2 - 2)
    const byWidth = width / base.width
    const value = which === 'page' ? Math.min(byWidth, height / base.height) : byWidth
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value))
  }

  const sizePage = (p) => {
    p.div.style.width = `${Math.floor(p.w * scale)}px`
    p.div.style.height = `${Math.floor(p.h * scale)}px`
    // TextLayer 用這個 CSS 變數算字的大小與位置
    p.div.style.setProperty('--total-scale-factor', String(scale * CSS_UNITS))
  }

  const paintBar = () => {
    if (document.activeElement !== dom.pageInput) dom.pageInput.value = String(current)
    dom.prev.disabled = current <= 1
    dom.next.disabled = current >= doc.numPages
    dom.zoomLabel.textContent = `${Math.round(scale * 100)}%`
    dom.zoomOut.disabled = scale <= ZOOM_MIN
    dom.zoomIn.disabled = scale >= ZOOM_MAX
    dom.fitWidth.classList.toggle('is-active', mode === 'width')
    dom.fitPage.classList.toggle('is-active', mode === 'page')
  }

  /** 捲動區內容座標 y 落在哪一頁（回傳索引） */
  const pageAt = (y) => {
    let lo = 0
    let hi = pages.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (pages[mid].div.offsetTop <= y) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /** 畫面上方三分之一那條線落在哪一頁 */
  const saveState = () => {
    const { scroller } = dom
    if (!scroller.clientHeight) return
    const p = pages[pageAt(scroller.scrollTop)]
    const within = (scroller.scrollTop - p.div.offsetTop) / Math.max(1, p.div.offsetHeight)
    lastState = { page: p.num, within, mode, scale }
  }

  const trackCurrent = () => {
    saveState()
    outline.track()
    const num = pageAt(dom.scroller.scrollTop + dom.scroller.clientHeight / 3) + 1
    if (current !== num) {
      current = num
      paintBar()
    }
  }

  /**
   * @param {number} num
   * @param {number | null} [top] 頁內位置（PDF 座標，目的地給的那個 y）；沒給就到頁首
   */
  const goTo = (num, top = null) => {
    const target = pages[Math.min(doc.numPages, Math.max(1, num)) - 1]
    const offset = top === null ? -PAGE_GAP : fractionOf(target, top) * target.div.offsetHeight
    dom.scroller.scrollTop = target.div.offsetTop + offset
    current = target.num
    paintBar()
  }

  /** PDF 座標的 y 在頁面的幾成高度；頁還沒載進來就先照第 1 頁的大小估 */
  const fractionOf = (p, top) => {
    if (p.page) {
      const view = p.page.getViewport({ scale: 1 })
      return Math.min(1, Math.max(0, view.convertToViewportPoint(0, top)[1] / view.height))
    }
    return Math.min(1, Math.max(0, 1 - (top * CSS_UNITS) / p.h))
  }

  const releasePage = (p) => {
    p.token += 1
    try {
      p.task?.cancel()
    } catch {
      console.warn('[PDF] 繪圖取消失敗')
    }
    p.task = null
    p.text?.cancel()
    p.text = null
    search.forget(p.num)
    if (p.canvas) {
      // 寬高歸零才會立刻放掉點陣記憶體；只移除節點要等 GC
      p.canvas.width = 0
      p.canvas.height = 0
    }
    p.canvas = null
    p.drawnScale = 0
    p.links = false
    p.div.replaceChildren()
  }

  const renderPage = async (p) => {
    if (disposed || !p.near || p.drawnScale === scale) return
    const token = ++p.token
    const wanted = scale
    try {
      p.page ??= await doc.getPage(p.num)
      if (token !== p.token || disposed) return
      const viewport = p.page.getViewport({ scale: wanted * CSS_UNITS })
      // 這頁跟第 1 頁不一樣大：照實際尺寸修正佔位
      const real = p.page.getViewport({ scale: CSS_UNITS })
      if (real.width !== p.w || real.height !== p.h) {
        p.w = real.width
        p.h = real.height
        sizePage(p)
      }
      await drawCanvas(p, viewport, token)
      if (token !== p.token || disposed) return
      p.drawnScale = wanted
      if (!p.links) {
        p.links = true
        void drawLinks(p, doc, (target) => goTo(target.page, target.top))
      }
      if (p.text) p.text.update({ viewport })
      else await drawText(p, viewport, token)
    } catch (error) {
      if (error?.name !== 'RenderingCancelledException' && token === p.token) {
        console.warn('[PDF] 第', p.num, '頁畫不出來', error)
      }
    }
  }

  /** 畫在新的 canvas 上、畫好再換掉舊的：縮放時舊圖先拉伸頂著，不會閃白 */
  const drawCanvas = async (p, viewport, token) => {
    const ratio = window.devicePixelRatio || 1
    const pixels = viewport.width * viewport.height * ratio * ratio
    const output = pixels > MAX_CANVAS_PIXELS ? Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)) : ratio
    const canvas = document.createElement('canvas')
    canvas.className = 'pdfv-canvas'
    canvas.width = Math.floor(viewport.width * output)
    canvas.height = Math.floor(viewport.height * output)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    p.task?.cancel()
    p.task = p.page.render({
      canvasContext: ctx,
      viewport,
      transform: output !== 1 ? [output, 0, 0, output, 0, 0] : undefined
    })
    await p.task.promise
    p.task = null
    if (token !== p.token || disposed) {
      canvas.width = 0
      return
    }
    if (p.canvas) {
      p.canvas.width = 0
      p.canvas.replaceWith(canvas)
    } else {
      p.div.prepend(canvas)
    }
    p.canvas = canvas
  }

  /** 透明文字層：能選取、複製；字型與位置都跟著 --total-scale-factor 縮放，換倍率不用重建 */
  const drawText = async (p, viewport, token) => {
    const layer = document.createElement('div')
    layer.className = 'textLayer'
    const text = new lib.TextLayer({ textContentSource: p.page.streamTextContent(), container: layer, viewport })
    p.text = text
    p.div.appendChild(layer)
    try {
      await text.render()
      if (token === p.token && !disposed) search.paint(p)
    } catch (error) {
      if (token === p.token) console.warn('[PDF] 文字層失敗', error)
    }
  }

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const p = pages[Number(/** @type {HTMLElement} */ (entry.target).dataset.page) - 1]
      p.near = entry.isIntersecting
      if (p.near) void renderPage(p)
      else releasePage(p)
    }
  }, { root: dom.scroller, rootMargin: '100% 0px' })

  /**
   * 換倍率。anchor 是要釘住不動的那一點（相對捲動區左上角）；沒給就釘畫面左上。
   * @param {number} nextScale
   * @param {{ x: number, y: number }} [anchor]
   */
  const setScale = (nextScale, anchor = { x: 0, y: 0 }) => {
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, nextScale))
    if (Math.abs(clamped - scale) < 0.001) {
      paintBar()
      saveState()
      return
    }
    // 頁與頁的間距不跟著縮放，所以用「錨點在第幾頁、頁內幾成」來還原，不是整段乘倍率
    const { scroller } = dom
    const y = scroller.scrollTop + anchor.y
    const anchorPage = pages[pageAt(y)]
    const within = (y - anchorPage.div.offsetTop) / Math.max(1, anchorPage.div.offsetHeight)
    const x = (scroller.scrollLeft + anchor.x) * (clamped / scale) - anchor.x
    scale = clamped
    for (const p of pages) sizePage(p)
    scroller.scrollLeft = x
    scroller.scrollTop = anchorPage.div.offsetTop + within * anchorPage.div.offsetHeight - anchor.y
    paintBar()
    for (const p of pages) if (p.near) void renderPage(p)
    saveState()
  }

  const applyFit = () => {
    if (mode !== 'custom') setScale(fitScale(mode))
  }

  const zoomBy = (deltaY, anchor) => {
    mode = 'custom'
    setScale(nextZoom(scale, deltaY), anchor)
  }

  const search = createPdfSearch({
    doc,
    scroller: dom.scroller,
    ui: dom.find,
    currentPage: () => current,
    pageOf: (num) => pages[num - 1],
    goTo
  })
  const outline = createOutline({ doc, dom, goTo, pageOf: (num) => pages[num - 1], fractionOf })
  const onKey = (event) => findShortcut(event, dom.root, search)
  document.addEventListener('keydown', onKey)

  bindControls({ dom, goTo, zoomBy, setMode: (m) => { mode = m; applyFit() },
    current: () => current, onScroll: () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; trackCurrent() })
    } })

  const resize = new ResizeObserver(() => {
    if (!disposed) applyFit()
  })

  if (initial?.mode) mode = initial.mode
  scale = mode === 'custom' && initial?.scale ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, initial.scale)) : fitScale(mode)
  for (const p of pages) {
    sizePage(p)
    observer.observe(p.div)
  }
  if (initial?.page) {
    const p = pages[Math.min(doc.numPages, Math.max(1, initial.page)) - 1]
    dom.scroller.scrollTop = p.div.offsetTop + (initial.within || 0) * p.div.offsetHeight
    current = p.num
  }
  resize.observe(dom.scroller)
  paintBar()
  saveState()
  void outline.load(() => disposed)

  return {
    dispose() {
      if (disposed) return
      disposed = true
      outline.dispose()
      document.removeEventListener('keydown', onKey)
      search.dispose()
      if (frame) cancelAnimationFrame(frame)
      observer.disconnect()
      resize.disconnect()
      for (const p of pages) releasePage(p)
      void task.destroy().catch(() => {})
    },
    openSearch: () => search.open(),
    state: () => lastState
  }
}

/**
 * @typedef {{ page: number, within: number, mode: 'width' | 'page' | 'custom', scale: number }} PdfViewState
 */

/**
 * 連結層：目錄、交互參照跳頁；http(s) 網址交給 window.open（main 轉成 App 裡的瀏覽器分頁）。
 * 位置用百分比，換倍率不用重畫。
 */
async function drawLinks(p, doc, goTo) {
  try {
    const annots = await p.page.getAnnotations({ intent: 'display' })
    const base = p.page.getViewport({ scale: 1 })
    const layer = document.createElement('div')
    layer.className = 'pdfv-links'
    for (const annot of annots) {
      if (annot.subtype !== 'Link') continue
      const url = typeof annot.url === 'string' && /^https?:\/\//i.test(annot.url) ? annot.url : ''
      if (!url && !annot.dest) continue
      // pdf.js 6 只剩 convertToViewportPoint：兩個角各轉一次
      const [x1, y1] = base.convertToViewportPoint(annot.rect[0], annot.rect[1])
      const [x2, y2] = base.convertToViewportPoint(annot.rect[2], annot.rect[3])
      const link = document.createElement('a')
      link.className = 'pdfv-link'
      link.style.left = `${(Math.min(x1, x2) / base.width) * 100}%`
      link.style.top = `${(Math.min(y1, y2) / base.height) * 100}%`
      link.style.width = `${(Math.abs(x2 - x1) / base.width) * 100}%`
      link.style.height = `${(Math.abs(y2 - y1) / base.height) * 100}%`
      link.href = url || '#'
      link.title = url || '跳到文件裡的位置'
      link.addEventListener('click', (event) => {
        event.preventDefault()
        if (url) window.open(url, '_blank', 'noopener')
        else void resolveDest(doc, annot.dest).then((target) => { if (target) goTo(target) })
      })
      layer.appendChild(link)
    }
    if (layer.childElementCount && p.links) p.div.appendChild(layer)
  } catch (error) {
    console.warn('[PDF] 連結讀不到', error)
  }
}

/**
 * 文件內目的地 → 第幾頁（1 起算）與頁內 y（PDF 座標，沒指定是 null）；解不出來回 null
 * @returns {Promise<{ page: number, top: number | null } | null>}
 */
async function resolveDest(doc, dest) {
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest
    if (!Array.isArray(explicit)) return null
    const ref = explicit[0]
    let page = 0
    if (Number.isInteger(ref)) page = ref + 1
    else if (ref && typeof ref === 'object') page = (await doc.getPageIndex(ref)) + 1
    if (!page) return null
    // [頁, {name}, ...參數]：XYZ 是 left top zoom，FitH／FitBH 只有 top
    const kind = explicit[1]?.name
    const top = kind === 'XYZ' ? explicit[3] : (kind === 'FitH' || kind === 'FitBH') ? explicit[2] : null
    return { page, top: typeof top === 'number' ? top : null }
  } catch (error) {
    console.warn('[PDF] 目的地解不出來', error)
  }
  return null
}

/** 目錄最多列幾項：書籤上萬筆的 PDF 不值得整份塞進 DOM */
const OUTLINE_LIMIT = 3000

/** pdf.js 的 outline 樹攤平成照順序的一串，帶深度 */
function flattenOutline(items, depth = 0, out = []) {
  for (const item of items || []) {
    if (out.length >= OUTLINE_LIMIT) break
    out.push({ title: String(item.title || '').replace(/\s+/g, ' ').trim() || '（無標題）', depth, dest: item.dest, url: item.url })
    flattenOutline(item.items, depth + 1, out)
  }
  return out
}

/**
 * PDF 內建書籤做成的左側目錄。沒有書籤就什麼都不加（工具列也不出現開關）。
 * 每一項的位置在背景解出來；捲動時拿「畫面上方三分之一那條線以上、最後一項」當目前這一節。
 */
function createOutline({ doc, dom, goTo, pageOf, fractionOf }) {
  /** @type {{ title: string, depth: number, dest: any, url?: string, target?: { page: number, top: number | null } | null }[]} */
  let entries = []
  let toc = null

  const pick = (index) => {
    const entry = entries[index]
    if (entry.url && /^https?:\/\//i.test(entry.url)) {
      window.open(entry.url, '_blank', 'noopener')
      return
    }
    const jump = (target) => {
      if (!target) return
      goTo(target.page, target.top)
      toc?.setActive(index)
    }
    if (entry.target !== undefined) jump(entry.target)
    else void resolveDest(doc, entry.dest).then(jump)
  }

  const track = () => {
    if (!toc) return
    const line = dom.scroller.scrollTop + dom.scroller.clientHeight / 3
    let best = -1
    let bestY = -Infinity
    entries.forEach((entry, index) => {
      if (!entry.target) return
      const p = pageOf(entry.target.page)
      const y = p.div.offsetTop + (entry.target.top === null ? 0 : fractionOf(p, entry.target.top) * p.div.offsetHeight)
      if (y <= line && y >= bestY) {
        best = index
        bestY = y
      }
    })
    toc.setActive(best)
  }

  const load = async (isDisposed) => {
    let tree = null
    try {
      tree = await doc.getOutline()
    } catch (error) {
      console.warn('[PDF] 書籤讀不到', error)
    }
    entries = flattenOutline(tree)
    if (isDisposed() || !entries.length) return
    toc = createToc(entries, pick)
    dom.main.prepend(toc.el)
    const sep = document.createElement('span')
    sep.className = 'pdfv-sep pdfv-toc-sep'
    dom.bar.prepend(createTocToggle(dom.root, 'pdfv-btn pdfv-toc-btn'), sep)
    for (const entry of entries) {
      entry.target = entry.dest ? await resolveDest(doc, entry.dest) : null
      if (isDisposed()) return
    }
    track()
  }

  return { load, track, dispose: () => { toc = null } }
}

/**
 * Ctrl+F／F3。掛在 document 上：焦點常常在檔案樹或預覽外框，不在 viewer 裡面。
 * 只在 viewer 看得見、而且焦點不在別的輸入框（終端機、聊天框、Monaco）時才接手。
 */
function findShortcut(event, root, search) {
  if (event.defaultPrevented || event.isComposing || !root.isConnected || root.offsetParent === null) return
  const ctrl = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
  const isFind = ctrl && (event.code === 'KeyF' || event.key.toLowerCase() === 'f')
  const isF3 = (event.key === 'F3' && !event.ctrlKey && !event.altKey && !event.metaKey) || (IS_MAC && event.metaKey && !event.altKey && event.code === 'KeyG')
  if (!isFind && !isF3) return
  const active = /** @type {HTMLElement | null} */ (document.activeElement)
  const typing = active && !root.contains(active) && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))
  if (typing) return
  // 被另一個 PDF 檢視器蓋住（例如 Quick Look 疊在上面）就讓給上面那個
  const rect = root.getBoundingClientRect()
  const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
  if (top?.closest('.pdfv') && !root.contains(top)) return
  event.preventDefault()
  if (isFind) search.open()
  else search.step(event.shiftKey ? -1 : 1)
}

/** 工具列、Ctrl+滾輪、捲動的事件。全部掛在 viewer 自己的節點上，節點被移除就跟著走 */
function bindControls({ dom, goTo, zoomBy, setMode, current, onScroll }) {
  dom.prev.addEventListener('click', () => goTo(current() - 1))
  dom.next.addEventListener('click', () => goTo(current() + 1))
  dom.pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      dom.scroller.focus({ preventScroll: true })
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    const num = Number.parseInt(dom.pageInput.value, 10)
    if (Number.isFinite(num)) goTo(num)
    dom.scroller.focus({ preventScroll: true })
  })
  dom.pageInput.addEventListener('focus', () => dom.pageInput.select())
  dom.pageInput.addEventListener('blur', () => { dom.pageInput.value = String(current()) })
  const center = () => ({ x: dom.scroller.clientWidth / 2, y: dom.scroller.clientHeight / 2 })
  dom.zoomOut.addEventListener('click', () => zoomBy(1, center()))
  dom.zoomIn.addEventListener('click', () => zoomBy(-1, center()))
  dom.fitWidth.addEventListener('click', () => setMode('width'))
  dom.fitPage.addEventListener('click', () => setMode('page'))
  // 點縮放比例：回到符合寬度
  dom.zoomLabel.addEventListener('click', () => setMode('width'))
  // 不 preventDefault 的話 Chromium 會去縮放整個視窗
  dom.scroller.addEventListener('wheel', (event) => {
    if (!zoomKey(event)) return
    event.preventDefault()
    const rect = dom.scroller.getBoundingClientRect()
    zoomBy(event.deltaY, { x: event.clientX - rect.left, y: event.clientY - rect.top })
  }, { passive: false })
  dom.scroller.addEventListener('scroll', onScroll, { passive: true })
}
