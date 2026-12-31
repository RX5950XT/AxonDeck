/** 處理程序頁右側：選中那一個的走勢、來歷與動作。文字一律 textContent。 */
import { safeIcon, FALLBACK_ICON } from './sysmon-procs.js'

const LOCK_TEXT = { core: '系統核心，結束會讓電腦當機或登出。', self: '這是 AxonDeck 自己。' }

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

function button(label, className, onClick) {
  const node = el('button', `btn ${className} btn-sm`, label)
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}

/** 走勢：滿格是這段時間的最高值，CPU 至少留 10% 免得 0.1% 的抖動看起來像爆量 */
function sparkPath(values, floor) {
  const top = Math.max(floor, ...values)
  const points = values.map((v, i) => `${(100 - (values.length - 1 - i) * 100 / 59).toFixed(2)},${(39 - v / top * 37).toFixed(2)}`)
  return points.length < 2 ? null : { line: `M${points.join('L')}`, area: `M${points[0].split(',')[0]},40L${points.join('L')}L100,40Z` }
}

function createSpark(label) {
  const NS = 'http://www.w3.org/2000/svg'
  const root = el('div', 'proc-spark')
  const value = el('strong')
  const head = el('div', 'proc-spark-head')
  head.append(el('span', '', label), value)
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 100 40')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const [area, line] = ['proc-spark-area', 'proc-spark-line'].map((name) => {
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('class', name)
    svg.appendChild(path)
    return path
  })
  root.append(head, svg)
  return {
    root,
    update(text, values, floor) {
      value.textContent = text
      const path = sparkPath(values, floor)
      area.setAttribute('d', path?.area || '')
      line.setAttribute('d', path?.line || '')
    }
  }
}

/**
 * @param {HTMLElement} host
 * @param {{ onClose: () => void, onQuit: () => void, onKill: (tree: boolean) => void, onReveal: () => void }} actions
 */
export function createProcPanel(host, actions) {
  const icon = el('img', 'proc-panel-icon')
  icon.alt = ''
  icon.addEventListener('error', () => { if (icon.src !== FALLBACK_ICON) icon.src = FALLBACK_ICON })
  const title = el('h2')
  const sub = el('p', 'proc-panel-sub')
  const names = el('div', 'proc-panel-names')
  names.append(title, sub)
  const close = button('×', 'btn-ghost proc-panel-close', actions.onClose)
  close.setAttribute('aria-label', '關閉詳細資料')
  const head = el('header', 'proc-panel-head')
  head.append(icon, names, close)

  const hung = el('p', 'proc-panel-hung', '沒有回應')
  const cpu = createSpark('CPU')
  const memory = createSpark('記憶體')
  const sparks = el('div', 'proc-sparks')
  sparks.append(cpu.root, memory.root)

  const quit = button('關閉程式', 'btn-secondary', actions.onQuit)
  quit.title = '請程式自己關，還能存檔'
  const kill = button('強制結束', 'btn-secondary sysmon-danger-btn', () => actions.onKill(false))
  const reveal = button('開啟檔案位置', 'btn-secondary', actions.onReveal)
  const buttons = el('div', 'proc-panel-actions')
  buttons.append(quit, kill, reveal)
  const lock = el('p', 'proc-panel-lock')
  const facts = el('dl', 'proc-facts')
  host.replaceChildren(head, hung, sparks, buttons, lock, facts)
  let factsKey = ''

  /** @param {any} view null＝沒選，整塊收起來 */
  function update(view) {
    host.hidden = !view
    if (!view) return
    const src = safeIcon(view.icon) || FALLBACK_ICON
    if (icon.getAttribute('src') !== src) icon.src = src
    title.textContent = view.title
    sub.textContent = view.sub
    sub.hidden = !view.sub
    hung.hidden = !view.hung
    cpu.update(view.cpuText, view.cpu, 10)
    memory.update(view.memoryText, view.memory, 1)
    quit.hidden = !view.canQuit
    kill.disabled = Boolean(view.locked)
    kill.textContent = view.count > 1 ? `強制結束全部 ${view.count} 個` : '強制結束'
    reveal.hidden = !view.path
    lock.textContent = LOCK_TEXT[view.locked] || ''
    lock.hidden = !view.locked
    // 內容沒變就不重建：每 2 秒重畫會把使用者正在選取的文字清掉
    const key = JSON.stringify(view.facts)
    if (key === factsKey) return
    factsKey = key
    facts.replaceChildren(...view.facts.flatMap(([name, value]) => [el('dt', '', name), el('dd', '', value)]))
  }

  return { update }
}
