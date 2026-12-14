/**
 * 整機檔案總管的 Quick Look 預覽。
 * 圖片／PDF／影音走 vi-media 串流；Markdown 只讀受限文字，不轉 base64。
 */

import { renderMarkdown, resolveLinkPath } from './markdown.js'
import { openPdfViewer, pdfErrorMessage } from './pdf-viewer.js'
import { withMarkdownToc } from './doc-toc.js'

// 跟專案頁（main `workspace/files.js` 的 IMAGE_MIME／VIDEO_MIME）同一份清單
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif', 'apng'])
const VIDEO_EXT = new Set(['mp4', 'webm', 'm4v', 'mov', 'mkv'])
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'])
const MARKDOWN_EXT = new Set(['md', 'markdown', 'mdown', 'mkd'])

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
  const bar = document.createElement('header')
  bar.className = 'ex-preview-bar'
  const caption = document.createElement('div')
  caption.className = 'ex-preview-caption'
  const close = button('✕', '關閉（Esc）')
  close.addEventListener('click', closePreview)
  bar.append(caption, close)
  const stage = document.createElement('main')
  stage.className = 'ex-preview-stage'
  const prev = button('‹', '上一個（←）')
  prev.classList.add('ex-preview-nav', 'is-prev')
  const next = button('›', '下一個（→）')
  next.classList.add('ex-preview-nav', 'is-next')
  prev.addEventListener('click', () => step(-1))
  next.addEventListener('click', () => step(1))
  root.append(bar, stage, prev, next)
  stage.addEventListener('pointerdown', (event) => {
    if (event.target === stage) closePreview()
  })
  document.body.appendChild(root)
  ui = { root, stage, caption }
  return ui
}

function mediaUrlFor(resolveUrl, item) {
  return Promise.resolve(resolveUrl(item.path)).then((result) => (
    result?.ok === false ? '' : String(result?.data?.url || result?.url || '')
  ))
}

async function loadMarkdown(item, readMarkdown, host, seq) {
  if (typeof readMarkdown !== 'function') {
    host.replaceChildren(hint('沒有 Markdown 讀取功能'))
    return
  }
  try {
    const result = await readMarkdown(item.path)
    if (seq !== generation || !ui) return
    const data = result?.ok === false ? null : (result?.data || result)
    if (!data || typeof data.text !== 'string') throw new Error('markdown')
    const article = document.createElement('article')
    article.className = 'ex-preview-markdown md-content'
    article.appendChild(renderMarkdown(data.text, 0, '', { html: true, openLink: (link) => openLinkFrom(item.path, link) }))
    if (data.truncated) article.appendChild(hint('內容已截到預覽上限'))
    host.replaceChildren(withMarkdownToc(article).root)
  } catch {
    if (seq === generation && ui) host.replaceChildren(hint('Markdown 打不開'))
  }
}

async function loadPdf(url, host, seq) {
  try {
    if (!url) throw new Error('url')
    const viewer = await openPdfViewer(host, url, () => seq === generation && Boolean(ui))
    if (!viewer) return
    const dispose = () => {
      viewer.dispose()
      if (release === dispose) release = null
    }
    release = dispose
  } catch (error) {
    if (seq === generation && ui) host.replaceChildren(hint(pdfErrorMessage(error)))
  }
}

async function show(resolveUrl, readMarkdown) {
  if (!ui) return
  const item = items[index]
  if (!item) return
  const seq = ++generation
  clearRelease()
  cleanupMedia(ui.stage)
  ui.stage.replaceChildren(hint('載入中…'))
  ui.caption.textContent = items.length > 1 ? `${item.name}（${index + 1}／${items.length}）` : item.name
  const kind = previewKind(item)
  if (kind === 'markdown') {
    await loadMarkdown(item, readMarkdown, ui.stage, seq)
    return
  }
  try {
    const url = await mediaUrlFor(resolveUrl, item)
    if (seq !== generation || !ui || !url) throw new Error('url')
    if (kind === 'pdf') {
      await loadPdf(url, ui.stage, seq)
      return
    }
    if (kind === 'image') {
      const image = document.createElement('img')
      image.className = 'ex-preview-image'
      image.alt = item.name
      image.addEventListener('error', () => {
        if (seq === generation && ui) ui.stage.replaceChildren(hint('這張圖片打不開（格式不支援或檔案損壞）'))
      }, { once: true })
      image.src = url
      ui.stage.replaceChildren(image)
      return
    }
    const media = document.createElement(kind)
    media.className = `ex-preview-${kind}`
    media.controls = true
    media.preload = 'metadata'
    // 容器認得、編碼解不了（例如部分 .mov／.mkv）：說清楚，不要留一個黑框
    media.addEventListener('error', () => {
      if (seq === generation && ui) ui.stage.replaceChildren(hint('這個檔案的編碼預覽播不了，請用播放器開啟'))
    }, { once: true })
    media.src = url
    ui.stage.replaceChildren(media)
  } catch {
    if (seq === generation && ui) ui.stage.replaceChildren(hint('預覽打不開'))
  }
}

function step(delta) {
  if (items.length < 2) return
  index = (index + delta + items.length) % items.length
  void show(currentResolveUrl, currentReadMarkdown)
}

/** @type {((path: string) => Promise<any>) | null} */
let currentResolveUrl = null
/** @type {((path: string) => Promise<any>) | null} */
let currentReadMarkdown = null
/** @type {((path: string, dir: boolean) => void) | null} */
let currentOpenPath = null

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
    openPreview({ item: next, list: [next], mediaUrl: currentResolveUrl, readMarkdown: currentReadMarkdown, openPath: currentOpenPath })
    return
  }
  const open = currentOpenPath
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
  currentResolveUrl = null
  currentReadMarkdown = null
  currentOpenPath = null
  document.removeEventListener('keydown', onKey, true)
}

export function openPreview({ item, list, mediaUrl, readMarkdown, openPath }) {
  const candidates = (Array.isArray(list) ? list : [item]).filter(isPreviewable)
  if (!item || !isPreviewable(item) || typeof mediaUrl !== 'function') return false
  closePreview()
  items = candidates.length ? candidates : [item]
  index = Math.max(0, items.findIndex((entry) => entry.path === item.path))
  currentResolveUrl = mediaUrl
  currentReadMarkdown = readMarkdown
  currentOpenPath = typeof openPath === 'function' ? openPath : null
  createUi()
  document.addEventListener('keydown', onKey, true)
  ui.root.focus({ preventScroll: true })
  void show(mediaUrl, readMarkdown)
  return true
}
