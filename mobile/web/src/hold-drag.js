/**
 * 長按提起來、拖到新位置：給側欄的分類與專案用。
 * 沒按夠久就動了＝在捲動或拉側欄，完全不管；提起來之後這一下就只屬於拖曳。
 */
import { haptic } from './ui.js'

const HOLD_MS = 380
const SLOP = 8
/** 拖到清單上下緣這麼近就自己捲 */
const EDGE = 56

/**
 * @param {HTMLElement} list 會捲動的清單
 * @param {{ pick: (target: Element) => HTMLElement | null, lift?: (node: HTMLElement) => void, move: (node: HTMLElement, y: number) => void, drop: (node: HTMLElement) => void }} on
 *   `pick` 回要提起來的那塊（不能提就回 null）；`move` 自己把它放到新位置
 */
export function holdDrag(list, { pick, lift, move, drop }) {
  /** @type {{ node: HTMLElement, id: number, x: number, y: number, timer: number, active: boolean } | null} */
  let held = null
  let frame = 0

  const roll = () => {
    if (!held?.active) return
    const { top, bottom } = list.getBoundingClientRect()
    const push = held.y < top + EDGE ? held.y - top - EDGE : held.y > bottom - EDGE ? held.y - bottom + EDGE : 0
    if (push) { list.scrollTop += push / 6; move(held.node, held.y) }
    frame = requestAnimationFrame(roll)
  }
  function begin() {
    if (!held) return
    held.active = true
    list.setPointerCapture(held.id)
    held.node.classList.add('is-lifted')
    haptic('long')
    lift?.(held.node)
    frame = requestAnimationFrame(roll)
  }
  function finish() {
    if (!held) return
    const { node, timer, active } = held
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    held = null
    if (!active) return
    node.classList.remove('is-lifted')
    // 放開的那一下不算點擊
    const swallow = (click) => { click.stopPropagation(); click.preventDefault() }
    list.addEventListener('click', swallow, { capture: true })
    setTimeout(() => list.removeEventListener('click', swallow, { capture: true }), 60)
    drop(node)
  }

  list.addEventListener('pointerdown', (event) => {
    const node = event.isPrimary && pick(/** @type {Element} */ (event.target))
    if (node) held = { node, id: event.pointerId, x: event.clientX, y: event.clientY, timer: window.setTimeout(begin, HOLD_MS), active: false }
  })
  list.addEventListener('pointermove', (event) => {
    if (!held || event.pointerId !== held.id) return
    if (!held.active) {
      if (Math.hypot(event.clientX - held.x, event.clientY - held.y) > SLOP) finish()
      return
    }
    event.stopPropagation()
    held.y = event.clientY
    move(held.node, held.y)
  })
  list.addEventListener('pointerup', finish)
  list.addEventListener('pointercancel', finish)
  list.addEventListener('contextmenu', (event) => event.preventDefault())
  // 提起來之後不准清單跟著捲；要在捲動開始前就擋，所以不能是 passive
  list.addEventListener('touchmove', (event) => { if (held?.active) event.preventDefault() }, { passive: false })
  return { get active() { return Boolean(held?.active) } }
}
