/**
 * 風扇轉速曲線的編輯圖：橫軸是來源（溫度或使用率，都是 0~100）、縱軸是 PWM%。
 *
 * 縱軸不是 RPM：能寫進晶片的只有 PWM，標成 RPM 是騙人。
 * 點空白加點、拖點調整、右鍵或 Delete 刪點；方向鍵也能移（Shift 一次 5）。
 */

const PLOT_W = 600
const PLOT_H = 250
const PAD = { l: 40, r: 14, t: 12, b: 26 }
const MAX_POINTS = 10

/** 現成的曲線。橫軸 0~100，低於通道下限的會被墊高 */
export const CURVE_PRESETS = [
  { id: 'quiet', label: '安靜', points: [[35, 25], [55, 35], [68, 55], [78, 80], [86, 100]] },
  { id: 'balanced', label: '平衡', points: [[30, 35], [50, 50], [62, 65], [72, 85], [80, 100]] },
  { id: 'cool', label: '強冷', points: [[30, 50], [45, 65], [55, 80], [65, 92], [72, 100]] }
]

/** @param {number[][]} points @param {number} floor */
export const aboveFloor = (points, floor) => points.map(([x, y]) => [x, Math.max(floor, y)])

export const samePoints = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const svgEl = (name, attrs = {}, text = '') => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  if (text) node.textContent = text
  return node
}

const toPx = ([x, y]) => [
  PAD.l + (x / 100) * (PLOT_W - PAD.l - PAD.r),
  PLOT_H - PAD.b - (y / 100) * (PLOT_H - PAD.t - PAD.b)
]

/** 指標座標 → 0~100 的資料座標。SVG 等比縮放，一個比例就夠 */
function toData(svg, event) {
  const rect = svg.getBoundingClientRect()
  const scale = rect.width / PLOT_W
  const x = (((event.clientX - rect.left) / scale - PAD.l) / (PLOT_W - PAD.l - PAD.r)) * 100
  const y = ((PLOT_H - PAD.b - (event.clientY - rect.top) / scale) / (PLOT_H - PAD.t - PAD.b)) * 100
  return [x, y].map((n) => Math.round(Math.min(100, Math.max(0, n))))
}

/** 橫向不可越過左右鄰居，縱向不可低於下限 */
function movePoint(points, index, [x, y], floor) {
  const lo = index === 0 ? 0 : points[index - 1][0] + 1
  const hi = index === points.length - 1 ? 100 : points[index + 1][0] - 1
  const moved = [Math.min(Math.max(x, lo), Math.max(lo, hi)), Math.min(100, Math.max(floor, y))]
  return points.map((point, i) => (i === index ? moved : point))
}

function buildFrame(unit) {
  const svg = svgEl('svg', { viewBox: `0 0 ${PLOT_W} ${PLOT_H}`, class: 'fan-curve', role: 'group', 'aria-label': '轉速曲線，可拖曳調整' })
  const [x0, y0] = toPx([0, 0])
  const [x1, y1] = toPx([100, 100])
  svg.append(svgEl('rect', { class: 'fan-plot-bg', x: x0, y: y1, width: x1 - x0, height: y0 - y1 }))
  for (const tick of [0, 25, 50, 75, 100]) {
    const [gx, gy] = toPx([tick, tick])
    svg.append(
      svgEl('line', { x1: x0, y1: gy, x2: x1, y2: gy, class: 'fan-grid' }),
      svgEl('text', { x: x0 - 8, y: gy + 4, class: 'fan-tick', 'text-anchor': 'end' }, `${tick}%`),
      svgEl('text', { x: gx, y: y0 + 18, class: 'fan-tick', 'text-anchor': tick === 100 ? 'end' : 'middle' }, `${tick}${unit}`)
    )
  }
  const parts = {
    floor: svgEl('line', { x1: x0, x2: x1, class: 'fan-floor' }),
    area: svgEl('polygon', { class: 'fan-curve-area' }),
    line: svgEl('polyline', { class: 'fan-curve-line' }),
    live: svgEl('line', { class: 'fan-live-line', y1, y2: y0 }),
    points: svgEl('g'),
    dot: svgEl('circle', { r: 5, class: 'fan-live-dot' }),
    tip: svgEl('text', { class: 'fan-curve-tip', 'text-anchor': 'middle' })
  }
  svg.append(...Object.values(parts))
  return { svg, parts }
}

/**
 * @param {{ points: number[][], floor: number, unit: string,
 *   onSave: (points: number[][]) => void, onDrag: (dragging: boolean) => void }} options
 */
export function createCurve({ points: initial, floor, unit, onSave, onDrag }) {
  const { svg, parts } = buildFrame(unit)
  let points = initial
  const floorY = toPx([0, floor])[1]
  parts.floor.setAttribute('y1', String(floorY))
  parts.floor.setAttribute('y2', String(floorY))

  function paint(active = -1) {
    const screen = points.map(toPx)
    const [x0, y0] = toPx([0, 0])
    const [x1] = toPx([100, 0])
    const line = [[x0, screen[0][1]], ...screen, [x1, screen[screen.length - 1][1]]]
    parts.line.setAttribute('points', line.map((p) => p.join(',')).join(' '))
    parts.area.setAttribute('points', [[x0, y0], ...line, [x1, y0]].map((p) => p.join(',')).join(' '))
    parts.points.replaceChildren(...screen.map(([cx, cy], index) => svgEl('circle', {
      cx, cy, r: 7, class: 'fan-point', 'data-index': index, tabindex: '0', role: 'slider', 'aria-valuenow': points[index][1],
      'aria-label': `第 ${index + 1} 個點`, 'aria-valuetext': `${points[index][0]}${unit} 時 ${points[index][1]}%`
    })))
    showTip(active)
  }

  const commit = (next) => { points = next; paint(); onSave(next) }
  const indexOf = (event) => {
    const node = /** @type {Element} */ (event.target).closest?.('.fan-point')
    return node ? Number(node.getAttribute('data-index')) : -1
  }

  function drag(index) {
    onDrag(true)
    svg.classList.add('is-dragging')
    const move = (event) => { points = movePoint(points, index, toData(svg, event), floor); paint(index) }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      svg.classList.remove('is-dragging')
      onDrag(false)
      commit(points)
    }
    // 掛在 window：setPointerCapture 可能被隱式釋放
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    paint(index)
  }

  svg.addEventListener('pointerdown', (event) => {
    // 右鍵留給刪點，不能順手又在空白處加一個
    if (event.button !== 0) return
    const index = indexOf(event)
    event.preventDefault()
    if (index >= 0) return drag(index)
    const [x, y] = toData(svg, event)
    if (points.length >= MAX_POINTS || points.some((point) => point[0] === x)) return
    const added = [x, Math.max(floor, y)]
    points = [...points, added].sort((a, b) => a[0] - b[0])
    drag(points.indexOf(added))
  })
  svg.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    const index = indexOf(event)
    if (index >= 0 && points.length > 2) commit(points.filter((_, i) => i !== index))
  })
  svg.addEventListener('pointerover', (event) => {
    if (!svg.classList.contains('is-dragging')) showTip(indexOf(event))
  })
  function showTip(index) {
    const point = points[index]
    parts.tip.textContent = point ? `${point[0]}${unit} → ${point[1]}%` : ''
    if (!point) return
    const [x, y] = toPx(point)
    parts.tip.setAttribute('x', String(Math.min(PLOT_W - 50, Math.max(PAD.l + 40, x))))
    parts.tip.setAttribute('y', String(y < 40 ? y + 26 : y - 14))
  }
  svg.addEventListener('keydown', (event) => {
    const index = indexOf(event)
    if (index < 0) return
    const step = event.shiftKey ? 5 : 1
    const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[event.key]
    const remove = event.key === 'Delete' || event.key === 'Backspace'
    if (!delta && !remove) return
    event.preventDefault()
    if (remove && points.length <= 2) return
    const [x, y] = points[index]
    commit(remove ? points.filter((_, i) => i !== index) : movePoint(points, index, [x + delta[0], y + delta[1]], floor))
    // 點是重畫出來的，焦點要跟著回到同一個上
    const next = /** @type {SVGElement|null} */ (svg.querySelector(`[data-index="${Math.min(index, points.length - 1)}"]`))
    next?.focus()
  })
  paint()

  return {
    el: svg,
    /** 現在的溫度與輸出畫成一個點；讀不到就不畫 */
    live(value, pwm) {
      const show = value !== null && value !== undefined && pwm !== null && pwm !== undefined
      parts.dot.toggleAttribute('hidden', !show)
      parts.live.toggleAttribute('hidden', !show)
      if (!show) return
      const [x, y] = toPx([Number(value), Number(pwm)])
      parts.dot.setAttribute('cx', String(x))
      parts.dot.setAttribute('cy', String(y))
      parts.live.setAttribute('x1', String(x))
      parts.live.setAttribute('x2', String(x))
    }
  }
}
