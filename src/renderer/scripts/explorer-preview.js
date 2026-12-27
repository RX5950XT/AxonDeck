/**
 * 檔案大預覽（檔案頁按空白鍵、Axon 點檔案卡片）。
 * 圖片／PDF／影音／Office 走 vi-media 串流；文字只讀受限的一段；網頁檔在不可信的 vi-preview 框裡開。
 */

import '../styles/file-preview.css'
import '../styles/csv-table.css'
import { openImageViewer } from './image-viewer.js'
import { previewSlice, renderMarkdown, resolveLinkPath } from './markdown.js'
import { openPdfViewer, pdfErrorMessage } from './pdf-viewer.js'
import { withMarkdownToc } from './doc-toc.js'
import { renderCsv } from './editor-csv.js'
import { highlightCode } from './markdown-code.js'

// 跟專案頁（main `workspace/files.js` 的 IMAGE_MIME／VIDEO_MIME）同一份清單
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif', 'apng'])
const VIDEO_EXT = new Set(['mp4', 'webm', 'm4v', 'mov', 'mkv'])
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'])
const MARKDOWN_EXT = new Set(['md', 'markdown', 'mdown', 'mkd'])
const OFFICE_EXT = new Set(['docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm', 'odt', 'ods', 'odp'])
const TEXT_EXT = new Set(('txt log text rst tex json jsonl ndjson geojson ipynb xml yml yaml toml ini cfg conf env properties srt vtt ass lrc diff patch '
  + 'js mjs cjs ts tsx jsx vue svelte css scss sass less py rs c h cpp cc hpp cs java kt go rb php swift dart lua r jl scala sql graphql proto '
  + 'sh bash zsh fish ps1 psm1 bat cmd mmd').split(' '))
/** 上色要整份掃過，太長的就單色顯示 */
const MAX_COLOR_CHARS = 200 * 1000

/** @type {{ root: HTMLElement, stage: HTMLElement, caption: HTMLElement } | null} */
let ui = null
/** @type {Array<{ path: string, name: string, ext?: string, dir?: boolean }>} */
let items = []
let index = 0
let generation = 0
/** @type {(() => void) | null} */
let release = null

function extOf(item) {
  return String(item?.ext || item?.name?.split('.').pop() || '').toLowerCase()
}

export function previewKind(item) {
  if (!item || item.dir) return ''
  const ext = extOf(item)
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (ext === 'pdf') return 'pdf'
  if (MARKDOWN_EXT.has(ext)) return 'markdown'
  if (ext === 'csv' || ext === 'tsv') return 'csv'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (OFFICE_EXT.has(ext)) return 'office'
  if (TEXT_EXT.has(ext)) return 'text'
  return ''
}

export function isPreviewable(item) {
  return Boolean(previewKind(item))
}

function button(label, title) {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = 'btn-icon ex-preview-btn'
  el.textContent = label
  el.title = title
  return el
}

function hint(text) {
  const el = document.createElement('p')
  el.className = 'ex-preview-hint'
  el.textContent = text
  return el
}

function clearRelease() {
  const fn = release
  release = null
  fn?.()
}

function cleanupMedia(stage) {
  for (const node of stage.querySelectorAll('video, audio')) {
    const media = /** @type {HTMLMediaElement} */ (node)
    media.pause()
    media.removeAttribute('src')
    media.load()
  }
}

function createUi() {
  const root = document.createElement('div')
  root.className = 'ex-preview-root'
  root.tabIndex = -1
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-modal', 'true')
  root.setAttribute('aria-label', '檔案預覽')
  const bar = document.createElement('header')
  bar.className = 'ex-preview-bar'
  const caption = document.createElement('div')
  caption.className = 'ex-preview-caption'
  const close = button('✕', '關閉（Esc）')
  close.addEventListener('click', closePreview)
  const buttons = current.actions.map(({ label, run }) => {
    const node = document.createElement('button')
    node.type = 'button'
    node.className = 'ex-preview-action'
    node.textContent = label
    node.addEventListener('click', () => { const item = items[index]; closePreview(); run(item) })
    return node
  })
  bar.append(caption, ...buttons, close)
  const stage = document.createElement('main')
  stage.className = 'ex-preview-stage'
  const prev = button('‹', '上一個（←）')
  prev.classList.add('ex-preview-nav', 'is-prev')
  const next = button('›', '下一個（→）')
  next.classList.add('ex-preview-nav', 'is-next')
  prev.addEventListener('click', () => step(-1))
  next.addEventListener('click', () => step(1))
  root.append(bar, stage)
  if (items.length > 1) root.append(prev, next)
  stage.addEventListener('pointerdown', (event) => {
    if (event.target === stage) closePreview()
  })
  document.body.appendChild(root)
  ui = { root, stage, caption }
  return ui
}

/** 跟 main 要資料；失敗就丟出它給的原因 */
async function ask(promise) {
  const result = await promise
  if (!result.ok) throw Object.assign(new Error('preview'), { userMessage: result.error?.message })
  return result.data
}

async function drawMarkdown(item) {
  const data = await ask(current.files.readText(item.path))
  const shown = previewSlice(data.text)
  const article = document.createElement('article')
  article.className = 'ex-preview-markdown md-content'
  article.append(renderMarkdown(shown.text, 0, data.imageBase, { html: true, openLink: (link) => openLinkFrom(item.path, link) }))
  if (data.cut || shown.cut) article.append(hint('檔案很大，這裡只顯示開頭一段'))
  return withMarkdownToc(article).root
}

async function loadPdf(url, host, isCurrent) {
  try {
    const viewer = await openPdfViewer(host, url, isCurrent)
    if (!viewer) return
    const dispose = () => {
      viewer.dispose()
      if (release === dispose) release = null
    }
    release = dispose
  } catch (error) {
    if (isCurrent()) host.replaceChildren(hint(pdfErrorMessage(error)))
  }
}

/** 一張紙：文字、表格、文件都畫在上面 */
function page(className, ...children) {
  const box = document.createElement('div')
  box.className = `ex-preview-page ${className}`
  box.append(...children)
  return box
}

/** json 常存成一整行，排好才看得懂 */
function tidy(text, ext) {
  if (ext !== 'json' || text.trim().includes('\n')) return text
  try { return JSON.stringify(JSON.parse(text), null, 2) } catch { return text }
}

async function drawText(item, kind) {
  const { text, cut } = await ask(current.files.readText(item.path))
  if (kind === 'csv') return page('is-table', renderCsv(text, item.name, cut))
  const shown = cut ? text : tidy(text, extOf(item))
  const pre = document.createElement('pre')
  pre.className = 'md-pre ex-preview-text'
  const code = document.createElement('code')
  code.textContent = shown
  pre.append(code)
  if (shown.length <= MAX_COLOR_CHARS) highlightCode(code, extOf(item), shown)
  return page('is-text', ...(cut ? [hint('檔案很大，這裡只顯示開頭一段')] : []), pre)
}

async function drawHtml(item) {
  const { url } = await ask(current.files.previewHtml(item.path))
  const frame = document.createElement('iframe')
  frame.className = 'ex-preview-html'
  frame.title = item.name
  frame.setAttribute('sandbox', 'allow-scripts allow-forms')
  frame.src = url
  return frame
}

async function drawOffice(item) {
  const [{ url }, { renderOffice }] = await Promise.all([ask(current.files.mediaUrl(item.path)), import('./ws-office.js')])
  return page('is-office', await renderOffice(url, extOf(item)))
}

async function drawMedia(item, kind) {
  const { url } = await ask(current.files.mediaUrl(item.path))
  const image = kind === 'image'
  const node = image ? new Image() : document.createElement(kind)
  node.className = `ex-preview-${kind}`
  if (image) node.alt = item.name
  else Object.assign(node, { controls: true, preload: 'metadata' })
  // 容器認得、編碼解不了（例如部分 .mov／.mkv）：說清楚，不要留一個黑框
  node.addEventListener('error', () => {
    node.replaceWith(hint(image ? '這張圖片打不開（格式不支援或檔案損壞）' : '這個檔案的編碼預覽播不了，請用播放器開啟'))
  }, { once: true })
  node.src = url
  return node
}

/** 每一種怎麼畫；PDF 自己管畫面，另外走 `loadPdf` */
const DRAW = {
  markdown: drawMarkdown, text: drawText, csv: drawText, html: drawHtml, office: drawOffice,
  image: drawMedia, video: drawMedia, audio: drawMedia
}

async function show() {
  if (!ui) return
  const item = items[index]
  const seq = ++generation
  const isCurrent = () => seq === generation && Boolean(ui)
  clearRelease()
  cleanupMedia(ui.stage)
  ui.stage.replaceChildren(hint('載入中…'))
  ui.caption.textContent = items.length > 1 ? `${item.name}（${index + 1}／${items.length}）` : item.name
  const kind = previewKind(item)
  try {
    if (kind === 'pdf') {
      const { url } = await ask(current.files.mediaUrl(item.path))
      if (isCurrent()) await loadPdf(url, ui.stage, isCurrent)
      return
    }
    const node = await DRAW[kind](item, kind)
    if (isCurrent()) ui.stage.replaceChildren(node)
  } catch (error) {
    if (isCurrent()) ui.stage.replaceChildren(hint(error?.userMessage || '預覽打不開'))
  }
}

function step(delta) {
  if (items.length < 2) return
  index = (index + delta + items.length) % items.length
  void show()
}

/**
 * 現在這次預覽的來源與按鈕
 * @type {{ files: any, openPath: ((path: string, dir: boolean) => void) | null, actions: Array<{ label: string, run: (item: any) => void }> }}
 */
let current = { files: null, openPath: null, actions: [] }
/** 焦點在預覽的網頁裡時由 main 轉來的 Esc @type {(() => void) | null | undefined} */
let offEscape = null

/**
 * Markdown 裡點到相對路徑連結：解成同一顆磁碟上的完整路徑。
 * 預覽得了的檔案就地換過去；資料夾和其他檔案關掉預覽、交給檔案頁打開那一層。
 */
function openLinkFrom(fromPath, link) {
  // macOS 的根目錄就是 `/`：把它當成沒有代號的磁碟，其餘規則一樣
  const posix = String(fromPath).startsWith('/')
  const drive = posix ? ['', '', String(fromPath).slice(1)] : /^([A-Za-z]:)\\(.*)$/.exec(fromPath)
  const target = drive && resolveLinkPath(drive[2], link)
  if (!target) return // 網路磁碟（\\server\share）上的相對連結不處理
  const full = posix ? `/${target.path}` : `${drive[1]}\\${target.path.replace(/\//g, '\\')}`
  const next = { path: full, name: full.split(/[\\/]/).pop() || full }
  if (!target.dir && isPreviewable(next)) {
    openPreview({ item: next, list: [next], ...current })
    return
  }
  const open = current.openPath
  closePreview()
  open?.(full, target.dir)
}

function onKey(event) {
  if (!ui) return
  // PDF 的頁碼／搜尋框：方向鍵是移游標，Esc 先交給輸入框自己清空收起
  if (event.target instanceof HTMLInputElement) return
  if (event.key === 'Escape') {
    event.preventDefault()
    closePreview()
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    step(event.key === 'ArrowLeft' ? -1 : 1)
  }
}

export function previewOpen() {
  return Boolean(ui)
}

export function closePreview() {
  if (!ui) return
  generation += 1
  clearRelease()
  cleanupMedia(ui.stage)
  ui.root.remove()
  ui = null
  items = []
  document.removeEventListener('keydown', onKey, true)
  offEscape?.()
  offEscape = null
}

/**
 * 圖片用可以縮放的看圖視窗，其他在這裡看；←／→ 走 `list`。
 * @param {{ item: any, list: any[], files: any, openPath?: ((path: string, dir: boolean) => void) | null, actions?: Array<{ label: string, run: (item: any) => void }> }} options
 *   files＝`electronAPI.explorer`；openPath＝文件裡的連結預覽不了時去哪；actions＝右上角多放的按鈕
 */
export function openPreview({ item, list, files, openPath = null, actions = [] }) {
  if (!isPreviewable(item)) return false
  closePreview()
  const candidates = list.filter(isPreviewable)
  if (previewKind(item) === 'image') {
    const images = candidates.filter((entry) => previewKind(entry) === 'image')
    return openImageViewer({ items: images, index: images.findIndex((entry) => entry.path === item.path), mediaUrl: files.mediaUrl })
  }
  current = { files, openPath, actions }
  items = candidates
  index = Math.max(0, items.findIndex((entry) => entry.path === item.path))
  createUi()
  document.addEventListener('keydown', onKey, true)
  offEscape = files.onPreviewEscape?.(closePreview)
  ui.root.focus({ preventScroll: true })
  void show()
  return true
}
