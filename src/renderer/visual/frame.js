/**
 * 對話裡一張圖的框（沙箱 iframe，由 main 的 axon/visual.js 送出）。
 * 裡面是模型寫的 HTML：沒有網路、碰不到外面的頁面，只能用 postMessage 說「多高、出錯了、點了什麼」。
 */
(() => {
  const root = document.getElementById('axon-visual-root')
  const page = document.documentElement
  /** 跟 axon-visual.js 的上限一致：再高就在框裡捲 */
  const MAX_HEIGHT = 3000
  /** 圖的高度跟著內容走，沒有「一個畫面高」可言；模型寫了 vh 就當畫面高 600 */
  const VH = 6
  /** frame.css 給的上下留白 */
  const PADDING = 2
  const SCROLLBAR = 14
  /** 照片解碼通常幾十毫秒；真的壞了也不要一直等 */
  const IMAGE_WAIT_MS = 3000
  let done = false
  /** 照片也解好了，這時候的高度才算數 */
  let settled = false
  /** 圖名 → 這個框裡能用的網址 @type {Map<string, string>} */
  const pictures = new Map()
  /** 圖的網址 → 上面可以圈的東西（marks.js 用） */
  const items = new Map()
  window.pictureItems = (url) => items.get(url) || []

  // CSP 管不到 WebRTC，它一樣能往外送東西：整組拿掉，也不准再開一層框去拿新的。
  // shadow DOM 裡面看不到，所以不給用；要用的方法先收著，模型寫的程式才換不掉
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) delete window[name]
  for (const [owner, names] of [[Element.prototype, ['attachShadow', 'setHTMLUnsafe']], [ShadowRoot.prototype, ['setHTMLUnsafe']], [Document, ['parseHTMLUnsafe']], [Document.prototype, ['write', 'writeln', 'open']]]) {
    for (const name of names) delete owner[name]
  }
  const { apply } = Reflect
  const [find, remove] = [Document.prototype.querySelector, Element.prototype.remove]
  new MutationObserver(() => {
    for (let inner; (inner = apply(find, document, ['iframe, frame, object, embed']));) apply(remove, inner, [])
  }).observe(document, { childList: true, subtree: true })

  const tell = (type, detail) => window.parent.postMessage({ type, ...detail }, '*')

  function measure() {
    // 圈選圖要等照片解好才知道多高，這時候量會先縮成一條再彈回來；畫好它會自己再叫一次
    if ([...root.querySelectorAll('x-marks')].some((marks) => marks.drawing)) return
    // 只剩上下留白＝什麼都沒畫出來
    const content = root.scrollHeight - 2 * PADDING
    const height = content > 0 ? content + 2 * PADDING + (page.scrollWidth > page.clientWidth ? SCROLLBAR : 0) : 0
    page.style.overflowY = height > MAX_HEIGHT ? 'auto' : 'hidden'
    tell('size', { height, done: settled })
  }
  window.remeasure = measure

  /** 寫到一半的標籤先不畫；樣式、程式、圖表資料要整段到齊才有用。（這支檔案會放進行內 script，不能出現註解的開頭符號） */
  function finished(html) {
    let text = html.replace(/<!-{2}(?:(?!-{2}>)[\s\S])*$/, '').replace(/<[^<>]*$/, '')
    for (const tag of ['style', 'script', 'x-chart', 'x-marks']) {
      const open = text.toLowerCase().lastIndexOf(`<${tag}`)
      if (open > text.toLowerCase().lastIndexOf(`</${tag}`)) text = text.slice(0, open)
    }
    return text
  }

  /** 寫在 <svg> 裡面的 <script> 會被當成圖形標籤拆開，程式就壞了：一律搬到最後面 */
  function scriptsLast(html) {
    const scripts = []
    const rest = html.replace(/<script\b[\s\S]*?<\/script>/gi, (script) => { scripts.push(script); return '' })
    return rest + scripts.join('')
  }

  /** 模型常漏的小地方，直接補好 */
  function repair() {
    for (const table of root.querySelectorAll('table')) {
      if (table.parentElement.matches('.scroll, .pie')) continue
      const box = document.createElement('div')
      box.className = 'scroll'
      table.replaceWith(box)
      box.append(table)
    }
    for (const svg of root.querySelectorAll('svg:not([viewBox])')) {
      const [width, height] = ['width', 'height'].map((name) => Number.parseFloat(/%/.test(svg.getAttribute(name)) ? '' : svg.getAttribute(name)))
      if (width && height) svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
    }
  }

  /** innerHTML 放進去的 <script> 不會跑，照順序換成新的才會 */
  function runScripts() {
    for (const old of root.querySelectorAll('script')) {
      const script = document.createElement('script')
      if (old.type) script.type = old.type
      if (old.src) script.src = old.src
      script.textContent = old.textContent
      old.replaceWith(script)
    }
    // 模型習慣等「頁面載好」才動手，這時候早就載好了，補通知一次
    document.dispatchEvent(new Event('DOMContentLoaded'))
    window.dispatchEvent(new Event('load'))
  }

  function render(html, complete) {
    if (done) return
    const text = html.replace(/(\d*\.?\d+)[dsl]?vh\b/g, (_, count) => `${count * VH}px`)
      .replace(/(["'(=]|&quot;)(?:\.\/)?(p\d{1,6}\.(?:jpg|png|webp|gif))(?=["')\s>]|&quot;)/g, (whole, open, name) => (pictures.has(name) ? open + pictures.get(name) : whole))
    root.classList.toggle('is-drafting', !complete)
    // 圈好的圖原樣放回去，不然每來一批字就重畫一次
    const drawn = new Map([...root.querySelectorAll('x-marks')].filter((marks) => marks.spec).map((marks) => [marks.key, marks]))
    root.innerHTML = scriptsLast(complete ? text : finished(text))
    for (const fresh of root.querySelectorAll('x-marks')) {
      if (!drawn.has(fresh.key)) continue
      fresh.replaceWith(drawn.get(fresh.key))
      drawn.delete(fresh.key)
    }
    done = complete
    repair()
    if (complete) {
      runScripts()
      void waitImages().then(() => { settled = true; measure() })
    }
    measure()
  }

  const waitImages = () => Promise.race([
    Promise.all([...root.querySelectorAll('img')].map((img) => img.decode().catch(() => {}))),
    new Promise((resolve) => setTimeout(resolve, IMAGE_WAIT_MS))
  ])

  function applyTheme({ light, vars }) {
    page.toggleAttribute('data-light', light)
    page.style.colorScheme = light ? 'light' : 'dark'
    for (const [name, value] of Object.entries(vars)) page.style.setProperty(name, value)
  }

  window.addEventListener('message', ({ source, data }) => {
    if (source !== window.parent) return
    if (data.theme) applyTheme(data.theme)
    for (const [name, picture] of Object.entries(data.images || {})) {
      if (!picture) continue
      pictures.set(name, URL.createObjectURL(picture.blob))
      items.set(pictures.get(name), picture.items)
    }
    if (typeof data.html === 'string') render(data.html, data.done)
  })
  // ResizeObserver 那句是瀏覽器的例行通知，不是錯誤
  window.addEventListener('error', ({ message = '' }) => { if (!message.startsWith('ResizeObserver loop')) tell('error', { text: message }) })
  window.addEventListener('unhandledrejection', (event) => tell('error', { text: String(event.reason?.message || event.reason) }))
  document.addEventListener('securitypolicyviolation', (event) => tell('error', { text: `這裡不能連網，擋下了 ${event.blockedURI || event.violatedDirective}` }))
  document.addEventListener('click', (event) => {
    const link = event.target.closest?.('a[href]')
    if (link && !link.getAttribute('href').startsWith('#')) {
      event.preventDefault()
      tell('link', { url: link.href })
    }
    const ask = event.target.closest?.('[data-ask]')
    if (ask) tell('ask', { text: ask.dataset.ask })
    else if (!link && event.target.matches?.('img')) tell('zoom', { name: [...pictures].find(([, url]) => url === event.target.src)?.[0] })
  })
  new ResizeObserver(measure).observe(root)
  tell('ready')
})()
