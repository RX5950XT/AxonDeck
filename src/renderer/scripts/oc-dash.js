/**
 * 系統監控 ▸ 效能與壓力測試的即時卡：處理器一張、每張顯示卡一張。
 *
 * 每張四格（負載、溫度、時脈、功耗），一格一個大數字加這一分鐘的走勢，各用各的尺規，
 * 不把兩種單位疊在同一張圖上。節點只建一次，之後只改字與線。
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const HISTORY = 60
const SPARK = [120, 34]
/** 這個溫度以上用警告色 */
const HOT_C = 85

/** @type {Map<string, any>} 卡片鍵 → 節點與歷史 */
const cards = new Map()
let lastAt = 0

const el = (tag, className = '', text = '') => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

/** 第一個讀得到的數字；都沒有就 null（不拿 0 佔位） */
export function pick(...values) {
  const found = values.find((value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)))
  return found === undefined ? null : Number(found)
}

const show = (value, digits = 0) => (value === null ? '—' : value.toFixed(digits))

function buildTile(label) {
  const node = el('div', 'oc-tile')
  const value = el('strong')
  const unit = el('i')
  const line = document.createElementNS(SVG_NS, 'polyline')
  const area = document.createElementNS(SVG_NS, 'polygon')
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', `0 0 ${SPARK.join(' ')}`)
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.append(area, line)
  const figure = el('span', 'oc-tile-value')
  figure.append(value, unit)
  node.append(el('span', 'oc-tile-label', label), figure, svg)
  return { node, value, unit, line, area, history: [] }
}

function buildCard() {
  const node = el('section', 'oc-live-card')
  const head = el('header', 'oc-live-head')
  const title = el('h3')
  const name = el('span')
  head.append(title, name)
  const tiles = el('div', 'oc-tiles')
  const cores = el('div', 'oc-cores-live')
  const facts = el('p', 'oc-live-facts')
  node.append(head, tiles, cores, facts)
  return { node, title, name, tiles, cores, facts, slots: new Map() }
}

/** 尺規：負載與溫度固定 0~100；時脈與功耗從 0 到看過的最高，才看得出是閒置還是全力 */
function paintSpark(tile, top) {
  const [w, h] = SPARK
  const max = Math.max(top || 0, ...tile.history, 1)
  const points = tile.history.map((value, i) => (
    `${(w - (tile.history.length - 1 - i) * (w / (HISTORY - 1))).toFixed(1)},${(h - 1 - (value / max) * (h - 3)).toFixed(1)}`))
  tile.line.setAttribute('points', points.join(' '))
  const start = points[0]?.split(',')[0]
  tile.area.setAttribute('points', points.length > 1 ? `${start},${h} ${points.join(' ')} ${w},${h}` : '')
}

function paintCores(card, clocks) {
  card.cores.hidden = !clocks.length
  if (!clocks.length) return
  if (card.cores.childElementCount !== clocks.length) card.cores.replaceChildren(...clocks.map(() => el('span')))
  const max = Math.max(...clocks)
  clocks.forEach((mhz, i) => {
    const bar = /** @type {HTMLElement} */ (card.cores.children[i])
    bar.style.setProperty('--level', (max > 0 ? mhz / Math.max(max, 1) : 0).toFixed(3))
    bar.title = `核心 ${i}：${Math.round(mhz)} MHz`
  })
}

/** @param {any} spec 一張卡要顯示的東西 @param {boolean} sample 這次要不要往走勢加一點 */
function paintCard(host, spec, sample) {
  if (!cards.has(spec.key)) cards.set(spec.key, buildCard())
  const card = cards.get(spec.key)
  if (card.node.parentElement !== host) host.append(card.node)
  card.title.textContent = spec.title
  card.name.textContent = spec.name
  for (const { label, value, unit, top, hot, digits } of spec.tiles) {
    if (!card.slots.has(label)) {
      card.slots.set(label, buildTile(label))
      card.tiles.append(card.slots.get(label).node)
    }
    const tile = card.slots.get(label)
    tile.value.textContent = show(value, digits)
    tile.unit.textContent = value === null ? '' : unit
    tile.node.classList.toggle('is-hot', Boolean(hot))
    if (!sample) continue
    if (value !== null) tile.history = [...tile.history, value].slice(-HISTORY)
    paintSpark(tile, top)
  }
  paintCores(card, spec.cores || [])
  card.facts.textContent = spec.facts.filter(Boolean).join('　')
}

const tempTile = (value) => ({ label: '溫度', value, unit: '°C', top: 100, hot: value !== null && value >= HOT_C })

function cpuSpec(cpu, feed, draft) {
  const wall = pick(cpu.pptW, draft?.pptW)
  const volt = pick(cpu.volt)
  const cores = Array.isArray(cpu.cores) ? cpu.cores.filter((mhz) => Number.isFinite(mhz)) : []
  return {
    key: 'cpu',
    title: '處理器',
    name: cpu.name || '',
    cores,
    tiles: [
      { label: '負載', value: pick(cpu.load, feed.cpuTotal), unit: '%', top: 100 },
      tempTile(pick(cpu.temp)),
      { label: '時脈', value: pick(cpu.clock), unit: 'MHz' },
      { label: '功耗', value: pick(cpu.powerW), unit: 'W', top: wall }
    ],
    facts: [
      cores.length ? `最快核心 ${Math.round(Math.max(...cores))} MHz` : '',
      wall === null ? '' : `功耗上限 ${Math.round(wall)} W`,
      volt === null ? '' : `電壓 ${volt.toFixed(3)} V`
    ]
  }
}

function gpuSpec(gpu, card, index, total) {
  const memory = pick(gpu.mem, card.clockMem)
  const volt = pick(gpu.volt)
  return {
    key: `gpu-${index}`,
    title: total > 1 ? `顯示卡 ${index + 1}` : '顯示卡',
    name: gpu.name || card.name || '',
    tiles: [
      { label: '負載', value: pick(gpu.load, card.utilization), unit: '%', top: 100 },
      tempTile(pick(gpu.temp, card.temperature)),
      { label: '時脈', value: pick(gpu.clock, card.clockSm), unit: 'MHz' },
      { label: '功耗', value: pick(gpu.powerW, card.power), unit: 'W' }
    ],
    facts: [memory === null ? '' : `記憶體 ${Math.round(memory)} MHz`, volt === null ? '' : `電壓 ${volt.toFixed(3)} V`]
  }
}

/**
 * @param {HTMLElement|null} host
 * @param {{ cpu: any, gpus: any[], feed: any, feedCards: any[], draftCpu: any }} data
 */
export function renderOcDash(host, { cpu, gpus, feed, feedCards, draftCpu }) {
  if (!host) return
  // 兩個來源（每秒輪詢與取樣推播）都會叫到：走勢一秒只加一點，不然時間軸忽快忽慢
  const now = Date.now()
  const sample = now - lastAt >= 800
  if (sample) lastAt = now
  const total = Math.max(gpus.length, feedCards.length)
  const specs = [cpuSpec(cpu, feed, draftCpu),
    ...Array.from({ length: total }, (_, i) => gpuSpec(gpus[i] || {}, feedCards[i] || {}, i, total))]
  for (const spec of specs) paintCard(host, spec, sample)
  const keys = new Set(specs.map((spec) => spec.key))
  for (const [key, card] of cards) {
    if (keys.has(key)) continue
    card.node.remove()
    cards.delete(key)
  }
}
