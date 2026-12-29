/**
 * 側欄：整頁往右滑拉出左邊的、往左滑拉出右邊的（有的話），不必按按鈕。
 * 剛開始動的方向決定這一下是誰的：往上下就完全讓給捲動，往左右才動側欄；
 * 手指下面有可以左右捲的東西（程式碼、表格）而且還捲得動時，也讓給它。
 */
import { haptic, onBack } from './ui.js'

const SLOP = 9
const FLING = 0.35

function scrollsSideways(target, page, direction) {
  for (let node = target; node && node !== page; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth + 1 || !/auto|scroll/.test(getComputedStyle(node).overflowX)) continue
    if (direction > 0 ? node.scrollLeft > 0 : node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true
  }
  return false
}

/**
 * @param {HTMLElement} page
 * @param {{ left: HTMLElement, right?: HTMLElement }} panels
 * @param {{ onOpen?: (side: 'left' | 'right') => void }} [on]
 */
export function createDrawer(page, panels, { onOpen } = {}) {
  const scrim = document.createElement('div')
  scrim.className = 'drawer-scrim'
  page.append(scrim)
  for (const [side, panel] of Object.entries(panels)) {
    panel.classList.add('drawer', `is-${side}`)
    panel.inert = true
    page.append(panel)
  }
  /** 開著哪一邊，沒開是空字串 @type {'' | 'left' | 'right'} */
  let shown = ''
  let release = null
  /** @type {{ id: number, x: number, y: number, at: number, lastX: number, lastAt: number, speed: number, side: '' | 'left' | 'right' } | null} */
  let touch = null

  /** 往開的方向是正的 */
  const toward = (side) => (side === 'left' ? 1 : -1)
  const width = (side) => panels[side].offsetWidth || 320
  const place = (side, ratio) => {
    panels[side].style.transform = `translateX(${(ratio - 1) * 100 * toward(side)}%)`
    scrim.style.opacity = String(ratio)
  }

  /** @param {'' | 'left' | 'right'} next */
  function set(next, quiet = false) {
    page.classList.remove('is-dragging')
    page.classList.toggle('has-drawer', Boolean(next))
    scrim.style.opacity = ''
    for (const [side, panel] of Object.entries(panels)) {
      panel.style.transform = ''
      panel.classList.remove('is-dragged')
      panel.classList.toggle('is-open', side === next)
      panel.inert = side !== next
    }
    if (next === shown) return
    release?.()
    release = null
    shown = next
    if (!quiet) haptic('edge')
    if (next) { release = onBack(() => set('')); onOpen?.(next) }
  }
  scrim.addEventListener('click', () => set(''))

  const ratioAt = ({ side, x }, now) => (shown ? 1 : 0) + ((now - x) * toward(side)) / width(side)

  page.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.pointerType === 'mouse' || /** @type {Element} */ (event.target).closest('input[type="range"], [data-no-drawer]')) return
    touch = { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, lastX: event.clientX, lastAt: event.timeStamp, speed: 0, side: '' }
  })
  page.addEventListener('pointermove', (event) => {
    if (!touch || event.pointerId !== touch.id) return
    const dx = event.clientX - touch.x
    const dy = event.clientY - touch.y
    if (!touch.side) {
      if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return
      const side = shown || (dx > 0 ? 'left' : 'right')
      const mine = panels[side] && Math.abs(dx) > Math.abs(dy) * 1.3 && (shown ? dx * toward(side) < 0 : true) && !scrollsSideways(event.target, page, dx)
      if (!mine) { touch = null; return }
      touch.side = side
      touch.x = event.clientX
      page.classList.add('is-dragging')
      panels[side].classList.add('is-dragged')
      page.setPointerCapture(event.pointerId)
      return
    }
    touch.speed = (event.clientX - touch.lastX) / Math.max(1, event.timeStamp - touch.lastAt)
    touch.lastX = event.clientX
    touch.lastAt = event.timeStamp
    place(touch.side, Math.min(1, Math.max(0, ratioAt(touch, event.clientX))))
  })
  const end = (event) => {
    if (!touch || event.pointerId !== touch.id) return
    const { side, speed } = touch
    const ratio = side && ratioAt(touch, event.clientX)
    touch = null
    if (!side) return
    set((Math.abs(speed) > FLING ? speed * toward(side) > 0 : ratio > 0.5) ? side : '')
    // 滑動結束的那一下不算點擊
    const swallow = (click) => { click.stopPropagation(); click.preventDefault() }
    page.addEventListener('click', swallow, { capture: true })
    setTimeout(() => page.removeEventListener('click', swallow, { capture: true }), 60)
  }
  page.addEventListener('pointerup', end)
  page.addEventListener('pointercancel', (event) => { if (touch?.side) end(event); touch = null })

  return { open: (side = 'left') => set(side, true), close: () => set('', true), get shown() { return shown } }
}
