/**
 * 左側欄：整頁往右滑就拉出來，不必按按鈕。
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

/** @param {HTMLElement} page @param {HTMLElement} panel @param {{ onOpen?: () => void }} [on] */
export function createDrawer(page, panel, { onOpen } = {}) {
  const scrim = document.createElement('div')
  scrim.className = 'drawer-scrim'
  panel.classList.add('drawer')
  page.append(scrim, panel)
  let shown = false
  let release = null
  /** @type {{ id: number, x: number, y: number, at: number, lastX: number, lastAt: number, speed: number, locked: boolean, from: number } | null} */
  let touch = null

  const width = () => panel.offsetWidth || 320
  const place = (ratio) => {
    panel.style.transform = `translateX(${(ratio - 1) * 100}%)`
    scrim.style.opacity = String(ratio)
  }

  function set(next, quiet = false) {
    page.classList.remove('is-dragging')
    page.classList.toggle('has-drawer', next)
    panel.style.transform = ''
    scrim.style.opacity = ''
    panel.inert = !next
    if (next === shown) return
    shown = next
    if (!quiet) haptic('edge')
    if (next) { release = onBack(() => set(false)); onOpen?.() } else { release?.(); release = null }
  }
  panel.inert = true
  scrim.addEventListener('click', () => set(false))

  page.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.pointerType === 'mouse' || /** @type {Element} */ (event.target).closest('input[type="range"], [data-no-drawer]')) return
    touch = { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, lastX: event.clientX, lastAt: event.timeStamp, speed: 0, locked: false, from: shown ? 1 : 0 }
  })
  page.addEventListener('pointermove', (event) => {
    if (!touch || event.pointerId !== touch.id) return
    const dx = event.clientX - touch.x
    const dy = event.clientY - touch.y
    if (!touch.locked) {
      if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return
      const mine = Math.abs(dx) > Math.abs(dy) * 1.3 && (shown ? dx < 0 : dx > 0) && !scrollsSideways(event.target, page, dx)
      if (!mine) { touch = null; return }
      touch.locked = true
      touch.x = event.clientX
      page.classList.add('is-dragging')
      page.setPointerCapture(event.pointerId)
      return
    }
    touch.speed = (event.clientX - touch.lastX) / Math.max(1, event.timeStamp - touch.lastAt)
    touch.lastX = event.clientX
    touch.lastAt = event.timeStamp
    place(Math.min(1, Math.max(0, touch.from + (event.clientX - touch.x) / width())))
  })
  const end = (event) => {
    if (!touch || event.pointerId !== touch.id) return
    const { locked, speed, from, x } = touch
    touch = null
    if (!locked) return
    const ratio = from + (event.clientX - x) / width()
    set(Math.abs(speed) > FLING ? speed > 0 : ratio > 0.5)
    // 滑動結束的那一下不算點擊
    const swallow = (click) => { click.stopPropagation(); click.preventDefault() }
    page.addEventListener('click', swallow, { capture: true })
    setTimeout(() => page.removeEventListener('click', swallow, { capture: true }), 60)
  }
  page.addEventListener('pointerup', end)
  page.addEventListener('pointercancel', (event) => { if (touch?.locked) end(event); touch = null })

  return { open: () => set(true, true), close: () => set(false, true), get shown() { return shown } }
}
