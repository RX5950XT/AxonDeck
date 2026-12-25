/**
 * <x-marks src="p4.jpg">[{"id":3,"text":"按這裡"}]</x-marks>
 * 在截圖或照片上圈出來。模型只給編號（它自己看圖說的位置常常差一顆按鈕），位置在圖的說明檔裡，是千分比；
 * 框、箭頭、編號與放大到看得清楚都在這裡做：整個螢幕縮到對話那麼寬，字會小到看不見。
 */
(() => {
  /** 放大後至少留這麼多原圖像素寬，才看得出那顆按鈕在哪 */
  const MIN_WIDTH = 700
  const MIN_HEIGHT = 300
  const AROUND = 90
  /** 重點超過整張這個比例就不裁了 */
  const NEARLY_ALL = 0.8
  const PAD = 5
  /** 編號圓圈的大小、露在框外多少 */
  const BADGE = 24
  const BADGE_OUT = 10

  const el = (tag, className, text) => {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text) node.textContent = text
    return node
  }
  const clamp = (value, low, high) => Math.min(Math.max(value, low), high)

  function parse(raw, items) {
    const list = JSON.parse(raw)
    const rows = Array.isArray(list) ? list : [list]
    if (!rows.length) throw new Error('沒有說要標哪裡')
    return rows.map(({ id, text = '' }) => {
      const item = items[Number(id) - 1]
      if (!item) throw new Error(`這張圖沒有編號 ${id} 的東西`)
      const [x1, y1, x2, y2] = item.box
      return { x1, y1, x2, y2, guess: item.guess, text: String(text) }
    })
  }

  /** 要顯示原圖的哪一塊（原圖像素） */
  function cropOf(marks, width, height) {
    const xs = marks.flatMap(({ x1, x2 }) => [x1, x2].map((x) => x * width / 1000))
    const ys = marks.flatMap(({ y1, y2 }) => [y1, y2].map((y) => y * height / 1000))
    const w = Math.min(width, Math.max(MIN_WIDTH, Math.max(...xs) - Math.min(...xs) + AROUND * 2))
    const h = Math.min(height, Math.max(MIN_HEIGHT, w * 0.45, Math.max(...ys) - Math.min(...ys) + AROUND * 2))
    if (w * h > width * height * NEARLY_ALL) return { x: 0, y: 0, w: width, h: height }
    const middle = (list) => (Math.min(...list) + Math.max(...list)) / 2
    return { x: clamp(middle(xs) - w / 2, 0, width - w), y: clamp(middle(ys) - h / 2, 0, height - h), w, h }
  }

  /** 只標一個地方：說明放在比較空的那一側，用箭頭指過去 */
  function callout(rect, text, stage) {
    const above = rect.top > stage.height - rect.bottom
    const box = el('div', `mark-callout${above ? ' is-above' : ''}`)
    box.append(...(above ? [el('span', '', text), el('i')] : [el('i'), el('span', '', text)]))
    const middle = (rect.left + rect.right) / 2
    // 靠邊時說明往裡面挪，箭頭還是要對準
    const side = middle < stage.width / 3 ? 'start' : middle > stage.width * 2 / 3 ? 'end' : 'center'
    box.dataset.side = side
    if (side === 'end') box.style.right = `${Math.max(0, stage.width - middle - 14)}px`
    else box.style.left = `${side === 'start' ? Math.max(0, middle - 14) : middle}px`
    if (above) box.style.bottom = `${stage.height - rect.top + 2}px`
    else box.style.top = `${rect.bottom + 2}px`
    return box
  }

  /** 說明放得下才留在圖上 */
  function fits(box, rect, text, stage) {
    const note = callout(rect, text, stage)
    box.append(note)
    const room = note.classList.contains('is-above') ? rect.top : stage.height - rect.bottom
    if (note.offsetHeight + 4 <= room) return true
    note.remove()
    return false
  }

  /** 編號掛在框的角上；那一角貼著圖邊就換另一角，都貼邊就放裡面 */
  function badge(ring, rect, number, stage) {
    const place = (low, high, size) => clamp(low > BADGE_OUT ? low - BADGE_OUT : high + BADGE_OUT < size ? high - BADGE + BADGE_OUT : low + 5, 1, size - BADGE - 1)
    const mark = el('b', '', String(number))
    // 減 3 是框線：絕對定位從框線裡面算起
    mark.style.left = `${place(rect.left, rect.right, stage.width) - rect.left - 3}px`
    mark.style.top = `${place(rect.top, rect.bottom, stage.height) - rect.top - 3}px`
    ring.append(mark)
  }

  function paint(host) {
    const { image, marks, whole } = host.spec
    const [width, height] = [image.naturalWidth, image.naturalHeight]
    const crop = whole ? { x: 0, y: 0, w: width, h: height } : cropOf(marks, width, height)
    const stage = { width: host.clientWidth, height: Math.round(host.clientWidth * crop.h / crop.w) }
    const scale = stage.width / crop.w
    const box = el('div', 'mark-stage')
    box.style.height = `${stage.height}px`
    Object.assign(image.style, { width: `${width * scale}px`, height: `${height * scale}px`, left: `${-crop.x * scale}px`, top: `${-crop.y * scale}px` })
    box.append(image)
    const rings = marks.map(({ x1, y1, x2, y2 }) => {
      const rect = {
        left: clamp((x1 * width / 1000 - crop.x) * scale - PAD, 2, stage.width - 12), top: clamp((y1 * height / 1000 - crop.y) * scale - PAD, 2, stage.height - 12),
        right: clamp((x2 * width / 1000 - crop.x) * scale + PAD, 12, stage.width - 2), bottom: clamp((y2 * height / 1000 - crop.y) * scale + PAD, 12, stage.height - 2)
      }
      const ring = el('div', 'mark-ring')
      Object.assign(ring.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.right - rect.left}px`, height: `${rect.bottom - rect.top}px` })
      box.append(ring)
      return { ring, rect }
    })
    host.replaceChildren(box)
    // 只標一個地方又放得下，就用箭頭指；不然標編號，說明列在圖下面
    const numbered = marks.length > 1 || (marks[0].text && !fits(box, rings[0].rect, marks[0].text, stage))
    if (numbered) rings.forEach(({ ring, rect }, index) => badge(ring, rect, index + 1, stage))
    if (numbered && marks.some((mark) => mark.text)) {
      const list = el('ol', 'mark-list')
      list.append(...marks.map((mark) => el('li', '', mark.text)))
      host.append(list)
    }
    if (marks.some((mark) => mark.guess)) host.append(el('p', 'mark-guess', '位置是看圖估的，可能差一點'))
    if (crop.w === width && crop.h === height && !whole) return
    const button = el('button', 'mark-toggle', whole ? '放大重點' : '看整張')
    button.type = 'button'
    button.addEventListener('click', () => { host.spec.whole = !whole; paint(host); host.querySelector('.mark-toggle').focus() })
    host.append(button)
  }

  const watcher = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (target.drawnWidth === target.clientWidth) continue
      target.drawnWidth = target.clientWidth
      paint(target)
    }
  })

  customElements.define('x-marks', class extends HTMLElement {
    connectedCallback() {
      const raw = this.textContent.trim()
      if (this.spec || !raw) return
      this.key = `${this.getAttribute('src')} ${raw}`
      this.drawing = true
      this.replaceChildren(el('p', 'muted', '正在標出來'))
      void this.draw(raw).catch((error) => {
        this.replaceChildren(el('p', 'muted', '這張圖標不出來。'))
        throw error
      }).finally(() => { this.drawing = false; window.remeasure() })
    }

    async draw(raw) {
      const image = el('img')
      image.src = this.getAttribute('src') || ''
      const marks = parse(raw, window.pictureItems(image.src))
      image.alt = marks.map((mark) => mark.text).filter(Boolean).join('、')
      await image.decode().catch(() => { throw new Error('找不到要標的那張圖') })
      this.spec = { marks, image, whole: false }
      this.drawnWidth = this.clientWidth
      paint(this)
      watcher.observe(this)
    }
  })
})()
