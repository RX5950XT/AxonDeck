/**
 * <x-chart>{"type":"line","title":"","unit":"元","labels":[…],"series":[{"name":"","data":[…]}]}</x-chart>
 * 模型只給數字，座標、刻度、配色、提示框都在這裡算：它自己畫長短會不準，也慢。
 * 互動要換資料時用 `drawChart(元素, 規格)`。
 */
(() => {
  const NS = 'http://www.w3.org/2000/svg'
  const TOP = 20
  const BOTTOM = 26
  const HEIGHT = 230
  const BAR_MAX = 24
  const ROW = 34
  const MAX_SERIES = 8
  const PIE_MAX = 6

  const color = (index) => `var(--c${index + 1})`
  const el = (tag, className, text) => {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }
  const svg = (tag, attrs, text) => {
    const node = document.createElementNS(NS, tag)
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
    if (text !== undefined) node.textContent = text
    return node
  }
  /** 中文字約一個字寬，英數約 0.56 */
  const widthOf = (text) => [...String(text)].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e80 ? 12.2 : 6.9), 0)
  const full = (value) => value.toLocaleString('zh-TW', { maximumFractionDigits: 2 })
  const short = (value) => {
    const size = Math.abs(value)
    if (size >= 1e8) return `${full(+(value / 1e8).toFixed(1))}億`
    return size >= 1e4 ? `${full(+(value / 1e4).toFixed(1))}萬` : full(value)
  }

  function numberOf(value) {
    if (value === null || value === undefined || value === '') return null
    const number = Number(String(value).replace(/,/g, ''))
    if (!Number.isFinite(number)) throw new Error(`圖表裡有不是數字的資料：${String(value).slice(0, 20)}`)
    return number
  }

  function parse(raw) {
    const spec = typeof raw === 'string' ? JSON.parse(raw) : raw
    const labels = (spec.labels || []).map(String)
    const list = Array.isArray(spec.series) ? spec.series : [{ data: spec.data }]
    if (!labels.length || !list.every((row) => Array.isArray(row?.data))) throw new Error('圖表要有 labels 和 series')
    if (list.length > MAX_SERIES) throw new Error(`一張圖最多 ${MAX_SERIES} 組資料`)
    const series = list.map((row, index) => ({ name: String(row.name || ''), color: color(index), data: labels.map((_, at) => numberOf(row.data[at])) }))
    return { type: spec.type || 'bar', title: spec.title || '', unit: spec.unit || '', labels, series }
  }

  /** 刻度取 1、2、5 的倍數 */
  function ticksOf(low, high, count = 4) {
    const rough = (high - low || Math.abs(high) || 1) / count
    const power = 10 ** Math.floor(Math.log10(rough))
    const step = [1, 2, 5, 10].map((n) => n * power).find((n) => n >= rough * 0.999)
    const first = Math.floor(low / step + 1e-9)
    const last = Math.ceil(high / step - 1e-9)
    return Array.from({ length: last - first + 1 }, (_, index) => +((first + index) * step).toPrecision(12))
  }

  function domainOf({ type, series }) {
    const values = series.flatMap((row) => row.data).filter((value) => value !== null)
    const low = Math.min(...values)
    const high = Math.max(...values)
    // 長條一定從 0 開始，長度才有意義；折線看的是起伏，離 0 很遠時不必硬拉到 0
    const flat = type === 'line' && low > 0 && low > high * 0.6
    return flat ? [low, high] : [Math.min(0, low), Math.max(0, high)]
  }

  /* ── 提示框 ── */

  function tooltip(host, spec) {
    const tip = el('div', 'chart-tip')
    tip.hidden = true
    host.append(tip)
    const hide = () => {
      tip.hidden = true
      host.classList.remove('has-focus')
      host.querySelectorAll('.is-on').forEach((node) => node.classList.remove('is-on'))
    }
    const show = (index, x, y) => {
      hide()
      tip.replaceChildren(el('span', 'muted', spec.labels[index]), ...spec.series.filter((row) => row.data[index] !== null).map((row) => {
        const line = el('div')
        const key = el('i')
        key.style.background = row.color
        line.append(...(spec.series.length > 1 ? [key] : []), el('b', '', `${full(row.data[index])}${spec.unit && ` ${spec.unit}`}`), ...(row.name && spec.series.length > 1 ? [el('span', '', row.name)] : []))
        return line
      }))
      tip.hidden = false
      host.querySelectorAll(`[data-at='${index}']`).forEach((node) => node.classList.add('is-on'))
      host.classList.add('has-focus')
      const left = x + 14 + tip.offsetWidth > host.clientWidth ? x - 14 - tip.offsetWidth : x + 14
      tip.style.transform = `translate(${Math.max(0, left)}px, ${Math.max(0, Math.min(y, host.clientHeight - tip.offsetHeight))}px)`
    }
    return { show, hide }
  }

  /** 一格一塊透明的感應區，比圖上的線和點好對準 */
  function hitAreas(host, plot, tip, rects) {
    rects.forEach(({ x, y, width, height }, index) => {
      const area = svg('rect', { x, y, width, height, class: 'chart-hit' })
      const at = () => tip.show(index, x + width / 2, plot.offsetTop + y + Math.min(height / 3, 40))
      area.addEventListener('pointermove', at)
      area.addEventListener('pointerleave', tip.hide)
      plot.append(area)
    })
  }

  /* ── 三種圖 ── */

  function frame(spec, width, height) {
    const words = spec.series.map((row) => `${row.name} ${spec.labels.map((label, index) => `${label} ${row.data[index] === null ? '沒有資料' : full(row.data[index])}`).join('、')}`).join('；')
    return svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${spec.title}${spec.unit && `（${spec.unit}）`}：${words}` })
  }

  function axes(spec, width) {
    const ticks = ticksOf(...domainOf(spec))
    const left = Math.max(...ticks.map((tick) => widthOf(short(tick)))) + 10
    const [low, high] = [ticks[0], ticks.at(-1)]
    const y = (value) => TOP + (HEIGHT - TOP - BOTTOM) * (1 - (value - low) / (high - low))
    const band = (width - left) / spec.labels.length
    const plot = frame(spec, width, HEIGHT)
    for (const tick of ticks) {
      plot.append(svg('line', { x1: left, x2: width, y1: y(tick), y2: y(tick), stroke: tick === 0 ? 'var(--line-2)' : 'var(--line)' }))
      plot.append(svg('text', { x: left - 8, y: y(tick) + 4, 'text-anchor': 'end' }, short(tick)))
    }
    // 標籤太擠就隔幾個寫一個
    const every = Math.ceil((Math.max(...spec.labels.map(widthOf)) + 10) / band)
    spec.labels.forEach((label, index) => {
      if (index % every) return
      const x = left + band * (index + 0.5)
      const half = widthOf(label) / 2
      plot.append(svg('text', { x: Math.min(Math.max(x, half), width - half), y: HEIGHT - 6, 'text-anchor': 'middle' }, label))
    })
    return { plot, left, band, y }
  }

  /** 靠基準線那頭是直角，另一頭圓角 */
  function barPath(x, base, width, tip) {
    const radius = Math.min(4, width / 2, Math.abs(base - tip))
    const turn = tip < base ? radius : -radius
    return `M${x} ${base}V${tip + turn}Q${x} ${tip} ${x + radius} ${tip}H${x + width - radius}Q${x + width} ${tip} ${x + width} ${tip + turn}V${base}Z`
  }

  function drawBars(spec, width) {
    const { plot, left, band, y } = axes(spec, width)
    const size = Math.max(2, Math.min(BAR_MAX, (band * 0.72) / spec.series.length - 2))
    const group = (size + 2) * spec.series.length - 2
    const roomy = spec.series.length === 1 && band > Math.max(...spec.series[0].data.map((value) => widthOf(short(value ?? 0)))) + 6
    spec.series.forEach((row, order) => row.data.forEach((value, index) => {
      if (value === null) return
      const x = left + band * (index + 0.5) - group / 2 + order * (size + 2)
      const mark = svg('path', { d: barPath(x, y(0), size, y(value)), class: 'chart-mark', 'data-at': index })
      mark.style.fill = row.color
      plot.append(mark)
      if (roomy) plot.append(svg('text', { x: x + size / 2, y: y(value) + (value < 0 ? 15 : -6), 'text-anchor': 'middle', class: 'is-value' }, short(value)))
    }))
    return { plot, rects: spec.labels.map((_, index) => ({ x: left + band * index, y: 0, width: band, height: HEIGHT })) }
  }

  function drawLines(spec, width) {
    const { plot, left, band, y } = axes(spec, width)
    const x = (index) => left + band * (index + 0.5)
    for (const row of spec.series) {
      const path = row.data.map((value, index) => (value === null ? '' : `${index === 0 || row.data[index - 1] === null ? 'M' : 'L'}${x(index)} ${y(value)}`)).join('')
      const line = svg('path', { d: path, fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' })
      line.style.stroke = row.color
      plot.append(line)
      const last = row.data.findLastIndex((value) => value !== null)
      row.data.forEach((value, index) => {
        if (value === null || (row.data.length > 14 && index !== last)) return
        const dot = svg('circle', { cx: x(index), cy: y(value), r: 4, 'stroke-width': 2 })
        dot.style.cssText = `fill:${row.color};stroke:var(--solid)`
        plot.append(dot)
      })
      if (spec.series.length === 1 && last >= 0) plot.append(svg('text', { x: x(last), y: y(row.data[last]) - 11, 'text-anchor': 'middle', class: 'is-value' }, short(row.data[last])))
    }
    return { plot, rects: spec.labels.map((_, index) => ({ x: left + band * index, y: 0, width: band, height: HEIGHT })) }
  }

  /** 橫的長條：排名、名稱比較長的時候用。名稱寫在長條上面那行，再長都放得下 */
  function drawRows(spec, width) {
    const [row] = spec.series
    const many = spec.series.length
    const block = ROW + many * 14
    const values = spec.series.flatMap((item) => item.data).map((value) => value ?? 0)
    const low = Math.min(0, ...values)
    const span = Math.max(0, ...values) - low || 1
    const room = width - Math.max(...values.map((value) => widthOf(short(value)))) - 10
    const x = (value) => ((value - low) / span) * room
    const plot = frame(spec, width, block * spec.labels.length)
    spec.labels.forEach((label, index) => {
      const top = block * index
      plot.append(svg('text', { x: 0, y: top + 15, class: 'is-value' }, label))
      spec.series.forEach((item, order) => {
        const value = item.data[index]
        if (value === null) return
        const at = top + 23 + order * 14
        const size = Math.max(2, Math.abs(x(value) - x(0)))
        const mark = svg('rect', { x: Math.min(x(value), x(0)), y: at, width: size, height: 12, rx: 3, class: 'chart-mark', 'data-at': index })
        mark.style.fill = item.color
        plot.append(mark, svg('text', { x: Math.max(x(value), x(0)) + 7, y: at + 10, class: row === item ? 'is-value' : '' }, short(value)))
      })
    })
    return { plot, rects: spec.labels.map((_, index) => ({ x: 0, y: block * index, width, height: block })) }
  }

  /** 占比：旁邊一定列出名稱與數字，不必靠顏色猜；太多塊時小的併成「其他」 */
  function drawPie(spec) {
    const rows = spec.labels.map((label, index) => ({ label, value: Math.max(0, spec.series[0].data[index] ?? 0) })).sort((a, b) => b.value - a.value)
    const rest = rows.splice(rows.length > PIE_MAX ? PIE_MAX - 1 : PIE_MAX)
    if (rest.length) rows.push({ label: '其他', value: rest.reduce((sum, row) => sum + row.value, 0) })
    const total = rows.reduce((sum, row) => sum + row.value, 0) || 1
    const box = el('div', 'pie')
    const ring = svg('svg', { width: 168, height: 168, viewBox: '0 0 168 168', role: 'img', 'aria-label': spec.title })
    const around = 2 * Math.PI * 62
    const table = el('table')
    let from = 0
    rows.forEach((row, index) => {
      const share = row.value / total
      const arc = svg('circle', { cx: 84, cy: 84, r: 62, fill: 'none', 'stroke-width': 34, 'stroke-dasharray': `${Math.max(0, share * around - (rows.length > 1 ? 2 : 0))} ${around}`, 'stroke-dashoffset': -from * around, transform: 'rotate(-90 84 84)' })
      arc.style.stroke = color(index)
      ring.append(arc)
      from += share
      const line = el('tr')
      const name = el('td')
      const key = el('i')
      key.style.background = color(index)
      name.append(key, row.label)
      line.append(name, el('td', 'num', `${full(row.value)}${spec.unit && ` ${spec.unit}`}`), el('td', 'num', `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`))
      table.append(line)
    })
    box.append(ring, table)
    return box
  }

  /* ── 組起來 ── */

  function legend(spec) {
    const box = el('div', 'chart-legend')
    for (const row of spec.series) {
      const item = el('span')
      const key = el('i', spec.type === 'line' ? '' : 'is-box')
      key.style.background = row.color
      item.append(key, row.name)
      box.append(item)
    }
    return box
  }

  function paint(host, spec) {
    host.replaceChildren()
    const title = spec.type === 'pie' || !spec.unit || spec.title.includes(spec.unit) ? spec.title : `${spec.title}（${spec.unit}）`
    if (title) host.append(el('p', 'chart-title', title))
    if (spec.type === 'pie') { host.append(drawPie(spec)); return }
    if (spec.series.length > 1) host.append(legend(spec))
    const draw = { line: drawLines, hbar: drawRows }[spec.type] || drawBars
    const { plot, rects } = draw(spec, Math.max(240, host.clientWidth))
    host.append(plot)
    hitAreas(host, { append: (node) => plot.append(node), get offsetTop() { return plot.getBoundingClientRect().top - host.getBoundingClientRect().top } }, tooltip(host, spec), rects)
  }

  const watcher = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (!target.spec || target.drawnWidth === target.clientWidth) continue
      target.drawnWidth = target.clientWidth
      paint(target, target.spec)
    }
  })

  function drawChart(host, raw) {
    host.spec = parse(raw)
    host.drawnWidth = host.clientWidth
    paint(host, host.spec)
    watcher.observe(host)
  }
  window.drawChart = drawChart

  customElements.define('x-chart', class extends HTMLElement {
    connectedCallback() {
      const raw = this.textContent.trim()
      if (this.spec || !raw) return
      // 資料寫壞了：錯誤交給 frame.js 回報，圖的位置寫一句話，不要露出一坨原始資料
      try { drawChart(this, raw) } catch (error) {
        this.replaceChildren(el('p', 'muted', '這張圖表的資料有問題，畫不出來。'))
        throw error
      }
    }
  })
})()
