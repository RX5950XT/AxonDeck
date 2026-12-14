/**
 * 文件左側目錄：Markdown 預覽（專案頁、Quick Look）與 PDF 檢視器共用。
 *
 * 開或關記在 localStorage，所有預覽共用同一個設定。
 * 外框太窄時（見 main.css 的 container query）目錄和開關一起收起來，不擠壓內容。
 */

const PREF_KEY = 'docTocOpen'

function preferred() {
  try {
    return localStorage.getItem(PREF_KEY) !== '0'
  } catch {
    return true
  }
}

function remember(open) {
  try {
    localStorage.setItem(PREF_KEY, open ? '1' : '0')
  } catch (error) {
    console.warn('[目錄] 開關狀態存不起來', error)
  }
}

/**
 * @param {{ title: string, depth: number }[]} entries 依文件順序；depth 0 是最上層
 * @param {(index: number) => void} onPick
 * @returns {{ el: HTMLElement, setActive: (index: number) => void }}
 */
export function createToc(entries, onPick) {
  const nav = document.createElement('nav')
  nav.className = 'doc-toc'
  nav.setAttribute('aria-label', '目錄')
  const list = document.createElement('ol')
  list.className = 'doc-toc-list'
  const items = entries.map((entry, index) => {
    const li = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'doc-toc-item'
    button.textContent = entry.title
    button.title = entry.title
    button.style.setProperty('--depth', String(Math.min(entry.depth, 5)))
    button.addEventListener('click', () => onPick(index))
    li.appendChild(button)
    list.appendChild(li)
    return button
  })
  nav.appendChild(list)

  let active = -1
  const setActive = (index) => {
    if (index === active) return
    items[active]?.classList.remove('is-active')
    items[active]?.removeAttribute('aria-current')
    active = index
    const item = items[index]
    if (!item) return
    item.classList.add('is-active')
    item.setAttribute('aria-current', 'location')
    // 目前這一節捲出目錄可見範圍時才捲目錄本身（不用 scrollIntoView：會連外層一起捲）
    const top = item.offsetTop
    if (top < nav.scrollTop || top + item.offsetHeight > nav.scrollTop + nav.clientHeight) {
      nav.scrollTop = top - nav.clientHeight / 3
    }
  }
  return { el: nav, setActive }
}

/**
 * 開關目錄的按鈕：切換 container 的 `is-toc-open`，並記住選擇。
 * @param {HTMLElement} container
 * @param {string} className
 */
export function createTocToggle(container, className) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  button.textContent = '☰'
  const paint = () => {
    const open = container.classList.contains('is-toc-open')
    button.setAttribute('aria-pressed', String(open))
    button.title = open ? '隱藏目錄' : '顯示目錄'
  }
  button.addEventListener('click', () => {
    const open = !container.classList.contains('is-toc-open')
    container.classList.toggle('is-toc-open', open)
    remember(open)
    paint()
  })
  container.classList.add('has-toc')
  container.classList.toggle('is-toc-open', preferred())
  paint()
  return button
}

/**
 * Markdown 預覽：內容放進自己的捲動區，左邊加標題目錄。標題不到 2 個就不加目錄。
 *
 * @param {HTMLElement} article 畫好的 Markdown（本身不捲動）
 * @returns {{ root: HTMLElement, body: HTMLElement }} body 是捲動區（Ctrl+滾輪縮放要放在它身上）
 */
export function withMarkdownToc(article) {
  const root = document.createElement('div')
  root.className = 'mdv'
  const body = document.createElement('div')
  body.className = 'mdv-body'
  body.appendChild(article)
  const heads = /** @type {HTMLElement[]} */ ([...article.querySelectorAll('h1.md-h, h2.md-h, h3.md-h, h4.md-h')])
  if (heads.length < 2) {
    root.appendChild(body)
    return { root, body }
  }
  const levelOf = (h) => Number(h.tagName.slice(1))
  const top = Math.min(...heads.map(levelOf))
  const toc = createToc(
    heads.map((h) => ({ title: h.textContent.replace(/\s+/g, ' ').trim() || '（無標題）', depth: levelOf(h) - top })),
    (index) => {
      heads[index].scrollIntoView({ block: 'start' })
      toc.setActive(index)
    }
  )
  const toggle = createTocToggle(root, 'mdv-toc-toggle')
  root.append(toc.el, body, toggle)

  // 畫面上方三分之一那條線以上、最後一個標題就是目前這一節
  let frame = 0
  const track = () => {
    frame = 0
    const view = body.getBoundingClientRect()
    if (!view.height) return
    const line = view.top + view.height / 3
    let active = 0
    for (let i = 0; i < heads.length; i++) {
      const rect = heads[i].getBoundingClientRect()
      if (!rect.height) continue // 收合的 <details> 裡的標題
      if (rect.top > line) break
      active = i
    }
    toc.setActive(active)
  }
  body.addEventListener('scroll', () => {
    if (!frame) frame = requestAnimationFrame(track)
  }, { passive: true })
  toc.setActive(0)
  return { root, body }
}
