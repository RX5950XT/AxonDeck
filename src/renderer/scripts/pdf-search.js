/**
 * PDF 檢視器的文字搜尋（Ctrl+F）。由 `pdf-viewer.js` 建立。
 *
 * - 比對忽略大小寫與空白：PDF 抽出來的字常被換行、字距拆開（中文尤其多），
 *   「繁體中文」在檔案裡可能是「繁 體 中\n文」，照字面比會找不到。
 * - 全文索引逐頁抽字、邊抽邊報數量；換關鍵字就丟掉舊的那一輪。
 * - 標示只畫在已經建好文字層的頁：viewer 每畫好一頁就呼叫 `paint(page)`。
 */

/** 每處理幾頁讓出一次主執行緒（pdf.js 跑 fake worker，抽字也在主執行緒） */
const YIELD_EVERY = 4

/**
 * 把一頁的文字項目攤平成「去空白、轉小寫」的字串，並記住每個字元原本在哪一項第幾個字。
 * @param {string[]} items
 * @returns {{ flat: string, map: Array<[number, number]> }}
 */
export function flattenItems(items) {
  let flat = ''
  /** @type {Array<[number, number]>} */
  const map = []
  items.forEach((str, item) => {
    for (let i = 0; i < str.length; i++) {
      const ch = str[i]
      if (/\s/.test(ch)) continue
      const lower = ch.toLowerCase()
      flat += lower.length === 1 ? lower : ch
      map.push([item, i])
    }
  })
  return { flat, map }
}

/** 查詢字也一樣去空白、轉小寫 */
export function normalizeQuery(query) {
  let out = ''
  for (const ch of String(query || '')) {
    if (/\s/.test(ch)) continue
    const lower = ch.toLowerCase()
    out += lower.length === ch.length ? lower : ch
  }
  return out
}

/**
 * 一頁裡所有命中，每個命中拆成「第幾項的第幾到第幾個字」的片段（跨行的命中會有好幾段）。
 * @param {string[]} items
 * @param {string} needle normalizeQuery 過的查詢字
 * @returns {Array<Array<{ item: number, start: number, end: number }>>}
 */
export function findInItems(items, needle) {
  if (!needle) return []
  const { flat, map } = flattenItems(items)
  const hits = []
  let from = 0
  for (;;) {
    const at = flat.indexOf(needle, from)
    if (at < 0) break
    const segs = []
    for (let k = at; k < at + needle.length; k++) {
      const [item, offset] = map[k]
      const last = segs[segs.length - 1]
      if (last && last.item === item) last.end = offset + 1
      else segs.push({ item, start: offset, end: offset + 1 })
    }
    hits.push(segs)
    from = at + needle.length
  }
  return hits
}

/**
 * @param {{
 *   doc: any,
 *   scroller: HTMLElement,
 *   ui: { input: HTMLInputElement, count: HTMLElement, prev: HTMLButtonElement, next: HTMLButtonElement },
 *   currentPage: () => number,
 *   pageOf: (num: number) => { num: number, text: any, div: HTMLElement },
 *   goTo: (num: number) => void
 * }} opts
 */
export function createPdfSearch({ doc, scroller, ui, currentPage, pageOf, goTo }) {
  /** @type {Map<number, string[]>} 每頁抽出來的文字項目（換關鍵字不用重抽） */
  const textCache = new Map()
  /** @type {Array<{ page: number, segs: Array<{ item: number, start: number, end: number }> }>} */
  let matches = []
  let current = -1
  let token = 0
  let running = false
  let timer = 0
  let revealPending = false
  /** @type {Map<number, number[]>} 每頁改過哪幾個文字 span，下次要先還原 */
  const touched = new Map()

  const paintCount = () => {
    const query = ui.input.value.trim()
    const total = matches.length
    ui.count.textContent = !query ? ''
      : running ? `搜尋中… ${total}`
      : total ? `${current + 1} / ${total}` : '找不到'
    ui.count.classList.toggle('is-miss', Boolean(query) && !running && !total)
    ui.prev.disabled = !total
    ui.next.disabled = !total
  }

  const pageText = async (num) => {
    let items = textCache.get(num)
    if (!items) {
      const page = await doc.getPage(num)
      const content = await page.getTextContent()
      items = content.items.filter((item) => item.str !== undefined).map((item) => item.str)
      textCache.set(num, items)
    }
    return items
  }

  /** 把這頁的命中畫成 <mark>；先把上次改過的 span 還原 */
  const paint = (p) => {
    const layer = p.text
    if (!layer) return
    const divs = layer.textDivs
    const strs = layer.textContentItemsStr
    for (const i of touched.get(p.num) || []) if (divs[i]) divs[i].textContent = strs[i]
    touched.delete(p.num)
    const byItem = new Map()
    matches.forEach((match, index) => {
      if (match.page !== p.num) return
      for (const seg of match.segs) {
        if (!byItem.has(seg.item)) byItem.set(seg.item, [])
        byItem.get(seg.item).push({ ...seg, current: index === current })
      }
    })
    if (!byItem.size) return
    for (const [item, segs] of byItem) {
      const div = divs[item]
      const str = strs[item]
      if (!div || typeof str !== 'string') continue
      div.replaceChildren(...splitMarks(str, segs))
    }
    touched.set(p.num, [...byItem.keys()])
    if (revealPending && matches[current]?.page === p.num) {
      revealPending = false
      scrollToMark(p.div.querySelector('mark.pdfv-hit.is-current'))
    }
  }

  const scrollToMark = (mark) => {
    if (!mark) return
    const r = mark.getBoundingClientRect()
    const s = scroller.getBoundingClientRect()
    scroller.scrollTop += r.top - s.top - s.height / 2 + r.height / 2
    if (r.left < s.left || r.right > s.right) scroller.scrollLeft += r.left - s.left - s.width / 2
  }

  const select = (index) => {
    const before = matches[current]?.page
    current = index
    const after = matches[current]?.page
    for (const num of new Set([before, after])) if (num) paint(pageOf(num))
    paintCount()
    if (!after) return
    const mark = pageOf(after).div.querySelector('mark.pdfv-hit.is-current')
    if (mark) {
      scrollToMark(mark)
    } else {
      // 那頁還沒畫：先捲過去，文字層好了 paint() 再對準
      revealPending = true
      goTo(after)
    }
  }

  const step = (delta) => {
    if (!matches.length) return
    select((current + delta + matches.length) % matches.length)
  }

  const clearMarks = () => {
    const old = matches
    matches = []
    current = -1
    for (const num of new Set(old.map((m) => m.page))) paint(pageOf(num))
  }

  const run = async (query) => {
    const mine = ++token
    clearMarks()
    const needle = normalizeQuery(query)
    running = Boolean(needle)
    paintCount()
    if (!needle) return
    const start = currentPage()
    for (let num = 1; num <= doc.numPages; num++) {
      let items
      try {
        items = await pageText(num)
      } catch (error) {
        console.warn('[PDF] 第', num, '頁抽字失敗', error)
        continue
      }
      if (mine !== token) return
      const hits = findInItems(items, needle)
      if (hits.length) {
        for (const segs of hits) matches.push({ page: num, segs })
        paint(pageOf(num))
        // 從目前這頁往後的第一個命中先跳過去，不用等整份搜完
        if (current < 0 && num >= start) select(matches.length - hits.length)
      }
      paintCount()
      if (num % YIELD_EVERY === 0) await new Promise((resolve) => setTimeout(resolve, 0))
      if (mine !== token) return
    }
    running = false
    if (current < 0 && matches.length) select(0)
    paintCount()
  }

  ui.input.addEventListener('input', () => {
    clearTimeout(timer)
    timer = window.setTimeout(() => void run(ui.input.value), 200)
  })
  ui.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      clearTimeout(timer)
      // 還沒開始搜（打完字馬上按 Enter）就先搜；搜過了才是下一個
      if (normalizeQuery(ui.input.value) && !matches.length && !running) void run(ui.input.value)
      else step(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      ui.input.value = ''
      clearTimeout(timer)
      void run('')
      scroller.focus({ preventScroll: true })
    }
  })
  ui.prev.addEventListener('click', () => step(-1))
  ui.next.addEventListener('click', () => step(1))
  paintCount()

  return {
    paint,
    /** 頁的文字層被丟掉了（離開畫面）：改過的 span 也跟著沒了 */
    forget(num) {
      touched.delete(num)
    },
    open() {
      ui.input.focus()
      ui.input.select()
    },
    step,
    dispose() {
      token += 1
      clearTimeout(timer)
    }
  }
}

/**
 * 把一個文字項目切成「純文字 + <mark>」。片段可能重疊（同一頁連續命中），照起點排序後裁掉重疊的部分。
 * @param {string} str
 * @param {Array<{ start: number, end: number, current: boolean }>} segs
 */
function splitMarks(str, segs) {
  const nodes = []
  let at = 0
  for (const seg of [...segs].sort((a, b) => a.start - b.start)) {
    const start = Math.max(seg.start, at)
    if (seg.end <= start) continue
    if (start > at) nodes.push(document.createTextNode(str.slice(at, start)))
    const mark = document.createElement('mark')
    mark.className = seg.current ? 'pdfv-hit is-current' : 'pdfv-hit'
    mark.textContent = str.slice(start, seg.end)
    nodes.push(mark)
    at = seg.end
  }
  if (at < str.length) nodes.push(document.createTextNode(str.slice(at)))
  return nodes
}
