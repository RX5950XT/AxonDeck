/**
 * 風扇控制的機殼圖：照真實尺寸（單位 mm）擺零件，再用平行投影畫成 SVG，拖曳可以轉。
 *
 * 平行投影是仿射變換，所以每個平面都只是一個 `<g transform="matrix(…)">`，裡面照平常的 2D 畫
 * （風扇就是正圓、鎖孔就是方的），壓扁與傾斜全交給矩陣。轉視角只重算矩陣與前後順序，不重建節點，
 * 扇葉動畫不會斷。
 *
 * 主機板只給得出接頭名稱，給不出風扇裝在哪，所以這是通用的 ATX 直立機殼，不是某一台的實圖；
 * 槽位由使用者指派（main 的 `fans.js` SLOTS，id 要對得上）。
 *
 * 座標：x＝後 0 → 前 430、y＝底 0 → 頂 460、z＝主機板托盤 0 → 玻璃側板 215（朝向看的人）。
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const CASE = [430, 460, 215]
const VIEW = { yaw: 34, pitch: 17 }
const VIEW_BOX = '-256 -290 512 580'
/** 扇葉動畫是慢動作：照真實轉速畫，60fps 只會糊成一團。週期跟 RPM 成正比，整體放慢這麼多倍 */
const SPIN_SCALE = 6

/** 風扇：位置是厚 25mm 的方框 `[x, y, z, 寬x, 高y, 深z]`；flow＝風往哪吹；short＝圖上的短名 */
const FANS = {
  'front-1': { box: [405, 310, 37, 25, 140, 140], flow: 'in', short: '前 1' },
  'front-2': { box: [405, 165, 37, 25, 140, 140], flow: 'in', short: '前 2' },
  'front-3': { box: [405, 20, 37, 25, 140, 140], flow: 'in', short: '前 3' },
  rear: { box: [0, 298, 50, 25, 120, 120], flow: 'out', short: '後' },
  'top-1': { box: [50, 435, 37, 140, 25, 140], flow: 'out', short: '上 1' },
  'top-2': { box: [200, 435, 37, 140, 25, 140], flow: 'out', short: '上 2' },
  bottom: { box: [215, 0, 37, 140, 25, 140], flow: 'in', short: '底' },
  side: { box: [235, 45, 190, 140, 140, 25], flow: 'in', short: '側' },
  cpu: { box: [141, 298, 52, 25, 120, 120], flow: '', short: 'CPU' },
  'cpu-opt': { box: [64, 298, 52, 25, 120, 120], flow: '', short: 'CPU 2' },
  pump: { box: [322, 92, 50, 62, 62, 60], flow: '', short: '泵' },
  pch: { box: [170, 161, 10, 56, 56, 14], flow: '', short: 'PCH' }
}
/** 顯示卡一張一格往下排；風扇在卡的下面（朝下吸風） */
const GPU_IDS = ['gpu', 'gpu-2', 'gpu-3', 'gpu-4']
const gpuBox = (i) => [14, 226 - i * 45, 14, 285, 36, 126]

const node = (tag, attrs = {}, children = []) => {
  const out = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) out.setAttribute(key, String(value))
  out.append(...children)
  return out
}
const rect = (x, y, width, height, cls, rx = 0) => node('rect', { x, y, width, height, rx, class: cls })
const circle = (cx, cy, r, cls) => node('circle', { cx, cy, r, class: cls })
const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i))

// ===== 投影 =====

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** @param {{ yaw: number, pitch: number }} view 角度 */
function camera({ yaw, pitch }) {
  const [y, p] = [yaw, pitch].map((deg) => (deg * Math.PI) / 180)
  const [sy, cy, sp, cp] = [Math.sin(y), Math.cos(y), Math.sin(p), Math.cos(p)]
  return { right: [cy, 0, -sy], up: [-sy * sp, cp, -cy * sp], eye: [sy * cp, sp, cy * cp] }
}

/** 世界座標 → 畫面（以機殼中心為原點） */
function project(cam, p) {
  const q = [p[0] - CASE[0] / 2, p[1] - CASE[1] / 2, p[2] - CASE[2] / 2]
  return [dot(q, cam.right), -dot(q, cam.up)]
}

// ===== 平面與方塊 =====

/** 方塊六個面：原點在該面左上角、u 往右、v 往下，n 是朝外的方向 */
function boxFaces([x, y, z, w, h, d]) {
  return {
    zp: { o: [x, y + h, z + d], u: [1, 0, 0], v: [0, -1, 0], n: [0, 0, 1], size: [w, h] },
    zn: { o: [x + w, y + h, z], u: [-1, 0, 0], v: [0, -1, 0], n: [0, 0, -1], size: [w, h] },
    xp: { o: [x + w, y + h, z + d], u: [0, 0, -1], v: [0, -1, 0], n: [1, 0, 0], size: [d, h] },
    xn: { o: [x, y + h, z], u: [0, 0, 1], v: [0, -1, 0], n: [-1, 0, 0], size: [d, h] },
    yp: { o: [x, y + h, z], u: [1, 0, 0], v: [0, 0, 1], n: [0, 1, 0], size: [w, d] },
    yn: { o: [x, y, z + d], u: [1, 0, 0], v: [0, 0, -1], n: [0, -1, 0], size: [w, d] }
  }
}

/**
 * @param {number[]} box @param {string} material 決定顏色的 class
 * @param {Record<string, (w: number, h: number) => SVGElement[]>} [details] 哪個面上要多畫什麼
 */
function solid(box, material, details = {}) {
  const el = node('g', { class: `case-solid ${material}` })
  const faces = Object.entries(boxFaces(box)).map(([key, face]) => {
    const [w, h] = face.size
    const g = node('g', { class: `case-face is-${key}` }, [rect(0, 0, w, h, 'case-skin', Math.min(3, w / 8, h / 8)), ...(details[key]?.(w, h) || [])])
    el.append(g)
    return { ...face, g }
  })
  return { el, faces, center: [box[0] + box[3] / 2, box[1] + box[4] / 2, box[2] + box[5] / 2] }
}

// ===== 風扇 =====

/** 一片扇葉：從輪轂往外掃一個弧度，根窄尾寬 */
function blade(angle, hub, tip) {
  const at = (r, deg) => `${(r * Math.cos((angle + deg) * Math.PI / 180)).toFixed(1)},${(r * Math.sin((angle + deg) * Math.PI / 180)).toFixed(1)}`
  return `M${at(hub, 0)} Q${at((hub + tip) * 0.52, 6)} ${at(tip, 34)} A${tip},${tip} 0 0 1 ${at(tip, 66)} Q${at((hub + tip) * 0.56, 44)} ${at(hub, 34)} Z`
}

/** @param {number} size 邊長 @param {boolean} framed 有沒有方框（顯示卡上的只有圓） */
function fanArt(size, framed) {
  const c = size / 2
  const r = size * 0.46
  const rotor = node('g', { class: 'fan-rotor' }, [
    ...range(9, (i) => node('path', { d: blade(i * 40, r * 0.36, r * 0.94), class: 'fan-blade' })),
    circle(0, 0, r * 0.38, 'fan-hub'), circle(0, 0, r * 0.2, 'fan-cap')
  ])
  const holes = framed ? [[0.07, 0.07], [0.93, 0.07], [0.07, 0.93], [0.93, 0.93]].map(([x, y]) => circle(x * size, y * size, size * 0.026, 'fan-screw')) : []
  return [circle(c, c, r, 'fan-ring'), node('g', { transform: `translate(${c} ${c})` }, [rotor]), ...holes]
}

function slotGroup(id, item) {
  item.el.classList.add('fan-slot')
  item.el.dataset.slot = id
  item.el.setAttribute('role', 'button')
  item.el.setAttribute('tabindex', '0')
  item.el.append(node('title'))
  return { ...item, id }
}

/** 風扇方框：薄的那一軸兩面都畫扇葉 */
function buildFan(id) {
  const { box } = FANS[id]
  const thin = box.slice(3).indexOf(Math.min(...box.slice(3)))
  const art = (w) => fanArt(w, true)
  const sides = id === 'pump' ? { zp: (w) => fanArt(w, false) } : id === 'pch' ? { zp: art } : [{ xp: art, xn: art }, { yp: art, yn: art }, { zp: art, zn: art }][thin]
  return slotGroup(id, solid(box, id === 'pump' ? 'm-pump' : 'm-fan', sides))
}

function buildGpu(id, i) {
  const box = gpuBox(i)
  const fans = () => [55, 142, 229].map((x) => node('g', { transform: `translate(${x - 40} 23)` }, fanArt(80, false)))
  const item = solid(box, 'm-gpu', {
    zp: (w, h) => [rect(8, h / 2 - 1.5, w * 0.42, 3, 'case-glow', 1.5), ...range(9, (k) => rect(w * 0.55 + k * 13, 9, 7, h - 18, 'case-vent', 2))],
    yp: (w, h) => [rect(6, 6, w - 12, h - 12, 'case-line', 4)]
  })
  // 風扇朝下，從上面看被卡擋住：另外疊一層在最上面，隔著卡看得到它在轉
  const under = boxFaces(box).yn
  const g = node('g', { class: 'case-face is-under' }, fans())
  item.el.append(g)
  item.faces.push({ ...under, g, always: true })
  return slotGroup(id, item)
}

// ===== 固定的零件 =====

/** 主機板：ATX 244×305，照常見的擺法 */
function boardArt() {
  return [
    rect(0, 0, 244, 305, 'board-pcb', 3),
    rect(0, 4, 44, 126, 'board-shroud', 3), rect(50, 8, 100, 24, 'board-sink', 3), rect(50, 38, 20, 88, 'board-sink', 3),
    rect(78, 60, 54, 54, 'board-part', 2),
    ...range(4, (i) => rect(166 + i * 10, 40, 6, 134, 'board-slot', 1)),
    rect(231, 60, 8, 54, 'board-part', 1),
    ...range(3, (i) => rect(38, 186 + i * 45, 92, 7, 'board-slot', 1)),
    rect(52, 202, 100, 18, 'board-sink', 3), rect(52, 246, 100, 18, 'board-sink', 3),
    ...range(3, (i) => rect(226, 190 + i * 24, 14, 18, 'board-part', 1)),
    ...range(5, (i) => rect(24 + i * 40, 293, 26, 6, 'board-part', 1)),
    ...[[8, 8], [122, 5], [236, 8], [8, 150], [122, 150], [236, 150], [8, 297], [236, 297]].map(([x, y]) => circle(x, y, 2.6, 'board-screw'))
  ]
}

/** 殼的內側：背對看的人那幾面先畫（牆），朝著看的人那幾面最後畫（只留框線的玻璃） */
function buildShell() {
  const outer = solid([0, 0, 0, ...CASE], 'm-shell', {
    zn: () => [node('g', { transform: 'translate(420 15) scale(-1 1)' }, boardArt())],
    xn: (w) => [rect(24, 22, 44, 118, 'case-line', 2), ...range(7, (i) => rect(16, 196 + i * 23, w * 0.55, 13, 'case-line', 1.5))],
    yn: (w, h) => range(8, (i) => rect(200 + i * 22, 30, 10, h - 60, 'case-vent', 3))
  })
  return outer
}

function buildParts() {
  const fins = (w, h) => range(Math.floor(h / 7) - 1, (i) => rect(3, 6 + i * 7, w - 6, 1.4, 'case-line'))
  const cooler = solid([90, 298, 36, 50, 120, 156], 'm-metal', {
    zp: (w, h) => [rect(5, 5, w - 10, h - 10, 'case-line', 3), ...range(4, (i) => circle(w / 2 + (i % 2 ? 9 : -9), 24 + i * 24, 4.5, 'case-pipe'))],
    yp: (w, h) => fins(w, h), xp: (w, h) => fins(w, h), xn: (w, h) => fins(w, h), yn: (w, h) => fins(w, h)
  })
  const ram = [0, 2].map((i) => solid([177 + i * 10, 271, 11, 6, 134, 40], 'm-ram', { zp: (w, h) => [rect(1, 6, w - 2, h - 12, 'case-glow', 1)] }))
  const psu = solid([4, 4, 22, 160, 84, 152], 'm-metal', {
    zp: (w, h) => [rect(8, 8, w - 16, h - 16, 'case-line', 3), rect(18, h / 2 - 9, 64, 18, 'case-line', 2)],
    yp: (w, h) => [circle(w / 2, h / 2, 58, 'case-line'), circle(w / 2, h / 2, 38, 'case-line'), circle(w / 2, h / 2, 18, 'case-line')]
  })
  return [cooler, ...ram, psu]
}

/** 風往哪吹：穿過風扇中心的一支箭頭。`in` 吹進機殼、`out` 吹出去 */
const FLOWS = { front: [-1, 0, 0], rear: [-1, 0, 0], top: [0, 1, 0], bottom: [0, 1, 0], side: [0, 0, -1] }

// ===== 對外 =====

/**
 * @param {HTMLElement} host
 * @param {{ onSlot: (slot: string) => void }} options 點了哪個槽位（空的也會叫）
 */
export function createFanCase(host, { onSlot }) {
  const svg = node('svg', { viewBox: VIEW_BOX, class: 'fan-case', role: 'group', 'aria-label': '機殼配置圖' })
  const shell = buildShell()
  const parts = buildParts()
  const fans = Object.keys(FANS).map(buildFan)
  const gpus = GPU_IDS.map(buildGpu)
  const slots = [...fans, ...gpus]
  const walls = node('g', { class: 'case-walls' })
  const glass = node('g', { class: 'case-glass' })
  const inside = node('g')
  const flows = node('g', { class: 'case-flows' })
  const labels = node('g', { class: 'case-labels' })
  svg.append(walls, inside, glass, flows, labels)
  host.replaceChildren(svg)

  for (const item of slots) {
    item.label = node('text', { class: 'case-label' })
    labels.append(item.label)
    const dir = FLOWS[item.id.split('-')[0]]
    if (dir) {
      item.dir = dir
      item.flow = node('path', { class: `case-flow is-${FANS[item.id].flow}` })
      flows.append(item.flow)
    }
  }

  let view = { ...VIEW }

  function place(face, cam) {
    const [e, f] = project(cam, face.o)
    const m = [dot(face.u, cam.right), -dot(face.u, cam.up), dot(face.v, cam.right), -dot(face.v, cam.up), e, f]
    face.g.setAttribute('transform', `matrix(${m.map((n) => n.toFixed(4)).join(' ')})`)
    return dot(face.n, cam.eye) > 0
  }

  function draw() {
    const cam = camera(view)
    for (const face of shell.faces) (place(face, cam) ? glass : walls).append(face.g)
    const items = [...parts, ...slots]
    for (const item of items) for (const face of item.faces) face.g.toggleAttribute('hidden', !place(face, cam) && !face.always)
    inside.append(...items.sort((a, b) => dot(a.center, cam.eye) - dot(b.center, cam.eye)).map((item) => item.el))
    for (const item of slots) {
      const [x, y] = project(cam, item.center)
      const half = Math.max(...item.faces.map((face) => Math.abs(dot(face.v, cam.up)) * face.size[1])) / 2
      item.label.setAttribute('x', x.toFixed(1))
      item.label.setAttribute('y', (y + Math.min(half, 60) + 13).toFixed(1))
      if (item.flow) drawFlow(item, cam)
    }
  }

  function drawFlow(item, cam) {
    const reach = FANS[item.id].flow === 'in' ? [-62, 30] : [-30, 62]
    const [from, to] = reach.map((n) => project(cam, item.center.map((c, i) => c + item.dir[i] * n)))
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
    const [ux, uy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length]
    const wing = (side) => `${(to[0] - ux * 9 - uy * 6 * side).toFixed(1)},${(to[1] - uy * 9 + ux * 6 * side).toFixed(1)}`
    item.flow.setAttribute('d', `M${from.map((n) => n.toFixed(1)).join(',')} L${to.map((n) => n.toFixed(1)).join(',')} M${wing(1)} L${to.map((n) => n.toFixed(1)).join(',')} L${wing(-1)}`)
  }

  bindRotate(svg, () => view, (next) => { view = next; draw() })
  svg.addEventListener('click', (event) => {
    const slot = /** @type {Element} */ (event.target).closest('.fan-slot')
    if (slot && !svg.classList.contains('is-turning')) onSlot(/** @type {SVGElement} */ (slot).dataset.slot)
  })
  svg.addEventListener('keydown', (event) => {
    const slot = /** @type {Element} */ (event.target).closest('.fan-slot')
    if (!slot || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    onSlot(/** @type {SVGElement} */ (slot).dataset.slot)
  })
  draw()

  return {
    resetView() { view = { ...VIEW }; draw() },
    /** @param {any} data `sysmon:fanList` 的回應 @param {string} selectedId */
    update(data, selectedId) {
      const selected = data.channels.find((channel) => channel.id === selectedId)
      for (const item of slots) paint(item, data, selected)
    }
  }
}

/** 一個槽位的狀態：裝了誰、轉多快、選到沒 */
function paint(item, data, selected) {
  const on = data.channels.filter((channel) => channel.slot === item.id)
  const channel = on.find((one) => one.id === selected?.id) || on[0]
  const name = data.slots.find((slot) => slot.id === item.id)?.label || item.id
  const spinning = Boolean(channel?.rpm)
  const { classList } = item.el
  classList.toggle('is-empty', !channel)
  // 多張顯示卡是少數：第二張以後沒裝就不畫，免得擋住下面
  classList.toggle('is-absent', !channel && /^gpu-/.test(item.id))
  classList.toggle('is-selected', Boolean(channel) && channel.id === selected?.id)
  classList.toggle('is-spinning', spinning)
  classList.toggle('is-panic', Boolean(channel?.panic))
  classList.toggle('is-identifying', Boolean(channel?.identifying))
  if (spinning) item.el.style.setProperty('--spin', `${Math.max(0.35, (60 / channel.rpm) * SPIN_SCALE).toFixed(2)}s`)
  item.flow?.classList.toggle('is-on', spinning)
  item.label.textContent = channel ? FANS[item.id]?.short || (item.id === 'gpu' ? 'GPU' : `GPU ${item.id.slice(4)}`) : ''
  item.label.classList.toggle('is-selected', classList.contains('is-selected'))
  const text = channel
    ? `${name}：${on.map((one) => `${one.label || one.name} ${one.rpm === null ? '無訊號' : `${Math.round(one.rpm)} RPM`}`).join('、')}`
    : selected ? `${name}（空的）：點一下把「${selected.label || selected.name}」放到這裡` : `${name}（空的）`
  const title = item.el.querySelector('title')
  if (title.textContent !== text) {
    title.textContent = text
    item.el.setAttribute('aria-label', text)
  }
}

/** 拖曳轉機殼。移動超過 4px 才算轉，不然是點選 */
function bindRotate(svg, get, set) {
  const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value))
  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    const start = { x: event.clientX, y: event.clientY, ...get() }
    svg.classList.remove('is-turning')
    const move = (e) => {
      const [dx, dy] = [e.clientX - start.x, e.clientY - start.y]
      if (!svg.classList.contains('is-turning') && Math.hypot(dx, dy) < 4) return
      svg.classList.add('is-turning')
      set({ yaw: clamp(start.yaw - dx * 0.4, -62, 74), pitch: clamp(start.pitch + dy * 0.3, -28, 52) })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      // click 在 pointerup 之後才來：下一輪才拿掉，那次 click 就不會被當成點選
      setTimeout(() => svg.classList.remove('is-turning'))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  })
}
