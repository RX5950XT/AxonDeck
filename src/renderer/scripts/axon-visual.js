/**
 * Axon 回答裡的圖：模型在文字中間寫 ```visual（或 ```svg、```html）碼塊，這裡切出來放進沙箱 iframe。
 * 一邊寫一邊畫；框一旦放進頁面就不搬動、不重建（iframe 搬動會整個重載，拉到一半的滑桿就沒了）。
 */

import { isLightTheme } from '../../shared/app-themes.mjs'
import { askConfirm } from './app-dialog.js'
import { creditOf } from './axon-images.js'
import { renderMarkdown } from './markdown.js'

const LANGS = ['visual', 'svg', 'html']
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w-]*)/
/** 模型有時忘了包碼塊，直接在文字中間寫 HTML：從這些標籤開頭的那行起也當成圖 */
const BARE = /^\s{0,3}<(x-chart|x-marks|svg|table|div|ol|style|script|section|figure)\b/i
const MAX_HEIGHT = 3000
const MAX_ASK = 500
const MAX_LINK = 2000
/** 圖裡用到的照片與截圖 */
const USED_IMAGES = /\bp\d{1,6}\.(?:jpg|png|webp|gif)\b/g
/** 離畫面這麼近才真的建框：往回翻幾百則對話不必一次開幾十個；要趕在看到之前長好，不然會把眼前的字擠走 */
const NEAR = '800px'
/** 框裡用的名稱 → App 主題的名稱 */
const VARS = {
  '--text': '--text-primary', '--text-2': '--text-secondary', '--line': '--glass-border', '--line-2': '--glass-border-strong',
  '--surface': '--surface-subtle', '--surface-2': '--surface-hover', '--solid': '--surface-solid', '--accent': '--accent-primary', '--accent-soft': '--accent-soft',
  '--good': '--success', '--warn': '--warning', '--bad': '--danger', '--font': '--font-sans', '--mono': '--font-mono'
}

/**
 * 把回答切成一段文字、一張圖、一段文字…
 * @param {string} text
 * @param {boolean} writing 還在寫：最後一行可能是還沒打完的碼塊開頭，先不畫，免得閃一下
 * @returns {Array<{ lang: string, text: string, closed: boolean }>} `lang` 空字串＝文字
 */
export function splitVisuals(text, writing) {
  const parts = []
  const lines = text.split('\n')
  let part = null
  let close = null
  /** 沒包碼塊的 HTML 寫到哪個標籤、還有幾層沒收 */
  let bare = null
  const add = (lang) => { part = { lang, lines: [], closed: !lang }; parts.push(part) }
  lines.forEach((line, index) => {
    if (close) {
      const ends = close.test(line)
      if (part.lang) {
        if (!ends) part.lines.push(line)
        else { part.closed = true; part = null }
      } else part.lines.push(line)
      if (ends) close = null
      return
    }
    const tag = bare?.depth > 0 ? bare.tag : BARE.exec(line)?.[1]
    if (tag) {
      if (!bare) add('visual')
      bare = { tag, depth: (bare?.depth || 0) + (line.match(new RegExp(`<${tag}\\b`, 'gi'))?.length || 0) - (line.match(new RegExp(`</${tag}>`, 'gi'))?.length || 0) }
      part.lines.push(line)
      return
    }
    // 後面可能還接著同一張圖的 <script>，碰到一般文字才算寫完
    if (bare && !line.trim()) return
    if (bare) { part.closed = true; bare = null; part = null }
    const [, mark, name = ''] = FENCE.exec(line) || []
    const lang = name.toLowerCase()
    if (mark && writing && index === lines.length - 1 && LANGS.some((known) => known.startsWith(lang))) return
    if (mark) close = new RegExp(`^ {0,3}\\${mark[0]}{${mark.length},}\\s*$`)
    if (mark && LANGS.includes(lang)) { add(lang); return }
    if (!part) add('')
    part.lines.push(line)
  })
  return parts.map((row) => ({ lang: row.lang, text: row.lines.join('\n'), closed: row.closed })).filter((row) => row.lang || row.text.trim())
}

/** 複製回答時不要帶著一大段程式與只有這裡看得到的圖名 */
export const withoutVisuals = (text) => splitVisuals(text, false).filter((row) => !row.lang)
  .map((row) => row.text.replace(/!\[([^\]\n]*)\]\(p\d+\.\w+\)/g, '$1').trim()).join('\n\n')

/* ── 框 ── */

/** 框的視窗 → 它的訊息交給誰 @type {WeakMap<Window, (data: any) => void>} */
const owners = new WeakMap()
window.addEventListener('message', (event) => owners.get(/** @type {Window} */ (event.source))?.(event.data))

function themeNow() {
  const style = getComputedStyle(document.documentElement)
  return {
    light: isLightTheme(document.documentElement.getAttribute('data-theme')),
    vars: Object.fromEntries(Object.entries(VARS).map(([name, source]) => [name, style.getPropertyValue(source).trim()]))
  }
}

new MutationObserver(() => {
  const theme = themeNow()
  for (const frame of document.querySelectorAll('.axon-visual iframe')) frame.contentWindow.postMessage({ theme }, '*')
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

const whenNear = new WeakMap()
const watcher = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue
    watcher.unobserve(target)
    whenNear.get(target)()
  }
}, { rootMargin: NEAR, scrollMargin: NEAR })

const make = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

/** ```html、```svg 可能是使用者要的程式碼，另外給一顆鈕看原始碼 */
function sourceToggle(box, frame, lang, source) {
  const code = make('div')
  // 圍欄要比內容裡最長的一串 ~ 還長，不然它會自己跳出碼塊
  const fence = '~'.repeat(Math.max(3, ...(source.match(/~+/g) || []).map((run) => run.length)) + 1)
  code.append(renderMarkdown(`${fence}${lang}\n${source}\n${fence}`, 0, '', { image: (label) => document.createTextNode(label) }))
  code.hidden = true
  const button = make('button', 'axon-visual-btn', '看原始碼')
  button.type = 'button'
  const toggle = () => {
    code.hidden = !code.hidden
    frame.hidden = !code.hidden
    button.textContent = code.hidden ? '看原始碼' : '看畫面'
  }
  button.addEventListener('click', toggle)
  box.append(code, button)
  return toggle
}

let asking = false
/** 框裡的程式也能說「有人點了連結」，網址又能夾帶資料：先給使用者看清楚要去哪 */
async function openLink(url) {
  if (asking || !/^https?:\/\//i.test(url) || url.length > MAX_LINK) return
  asking = true
  const yes = await askConfirm('要打開這個網頁嗎？', { desc: url, confirmText: '打開' })
  asking = false
  if (yes) window.open(url, '_blank', 'noreferrer')
}

/**
 * @param {string} lang
 * @param {{ onAsk: (text: string) => void, onImage: (url: string) => void,
 *   images: { get: (name: string) => Promise<import('./axon-images.js').Picture | null> } }} ctx
 * @returns {{ node: HTMLElement, update: (source: string, closed: boolean) => void }}
 */
export function createVisual(lang, ctx) {
  const box = make('div', 'axon-visual is-waiting')
  box.append(make('p', 'axon-visual-wait', '正在畫圖'))
  let frame = null
  let ready = false
  let failed = false
  let latest = { html: '', done: false }

  /** 圖名 → 照片；框裡沒有網路，用到的由這裡送進去 @type {Record<string, import('./axon-images.js').Picture | null>} */
  const pictures = {}
  const send = async () => {
    if (!ready) return
    const mine = latest
    const missing = [...new Set(mine.html.match(USED_IMAGES))].filter((name) => !Object.hasOwn(pictures, name))
    if (missing.length) {
      const rows = await Promise.all(missing.map((name) => ctx.images.get(name)))
      missing.forEach((name, index) => { pictures[name] = rows[index] })
      frame.contentWindow?.postMessage({ images: Object.fromEntries(missing.map((name, index) => [name, rows[index] && { blob: rows[index].blob, items: rows[index].about.items || [] }])) }, '*')
      // 等圖的時候又寫了新的，交給新的那次送
      if (latest !== mine) return
    }
    frame.contentWindow?.postMessage(mine, '*')
  }
  const showCredits = () => {
    const credits = Object.values(pictures).filter((row) => row?.about.kind === 'photo' || row?.about.kind === 'made').map((row) => creditOf(row.about))
    if (!credits.length) return
    const line = make('p', 'axon-visual-credits')
    line.append(...credits)
    box.append(line)
  }
  const fail = (text) => {
    if (failed || !latest.done) return
    failed = true
    const note = make('p', 'axon-visual-note', '這張圖有地方沒跑起來。')
    const button = make('button', 'axon-visual-btn', '請它修好')
    button.type = 'button'
    button.addEventListener('click', () => ctx.onAsk(`剛剛那張圖沒跑起來：${String(text).slice(0, 200)}。修好再畫一次。`))
    note.append(button)
    box.append(note)
  }
  const resize = ({ height, done }) => {
    if (height > 0) box.classList.remove('is-waiting')
    frame.style.height = `${Math.min(Math.max(0, Number(height) || 0), MAX_HEIGHT)}px`
    if (!done || box.dataset.done) return
    box.dataset.done = 'true'
    box.classList.remove('is-waiting')
    showCredits()
    const toggle = lang === 'visual' ? null : sourceToggle(box, frame, lang, latest.html)
    if (height > 0) return
    if (toggle) toggle()
    else fail('畫出來是空的')
  }
  // 框裡的程式也能送這些訊息，所以要使用者真的剛點在這張圖裡（點了框，焦點就在框上）
  const clicked = () => navigator.userActivation.isActive && document.activeElement === frame
  const handle = {
    ready: () => { ready = true; frame.contentWindow.postMessage({ theme: themeNow() }, '*'); void send() },
    size: resize,
    error: ({ text }) => fail(text),
    link: ({ url }) => { if (clicked()) void openLink(String(url)) },
    ask: ({ text }) => { if (clicked()) ctx.onAsk(String(text).slice(0, MAX_ASK)) },
    zoom: ({ name }) => { if (Object.hasOwn(pictures, name) && pictures[name]) ctx.onImage(pictures[name].url) }
  }

  whenNear.set(box, () => {
    frame = make('iframe')
    frame.title = 'Axon 畫的圖'
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.src = 'axon-visual://frame/'
    box.append(frame)
    owners.set(frame.contentWindow, (data) => { if (Object.hasOwn(handle, data?.type)) handle[data.type](data) })
  })
  watcher.observe(box)

  return {
    node: box,
    update(source, done) {
      if (latest.done || (latest.html === source && latest.done === done)) return
      latest = { html: source, done }
      void send()
    }
  }
}
