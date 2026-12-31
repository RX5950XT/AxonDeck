/**
 * 工作區／檔案總管共用的右鍵選單。
 *
 * 同一時間只會有一個選單活著——開新的先關舊的，`Esc`、點外面、捲動都關掉。
 * 殼層擴充（7-Zip／WinRAR／傳送到）需要子選單與小圖示，所以這份有這兩樣；
 * 鍵盤：上下鍵走、右鍵／Enter 進子選單、左鍵退回、Esc 關掉並把焦點還回去。
 */

import { platformWords } from './key-hint.js'
import { setIcon } from './ws-tool-icons.js'

/** @type {HTMLElement | null} */
let open = null
/** @type {(() => void) | null} */
let onCloseCb = null
/** @type {HTMLElement | null} 開選單前的焦點 */
let returnTo = null
/** 子選單 → 打開它的那一項 @type {WeakMap<Element, HTMLElement>} */
const subOwner = new WeakMap()

export function closeMenu() {
  if (!open) return
  // 選了「重新命名」這類會自己搬焦點的動作時，焦點已經不在選單裡，不能搶回來
  const back = open.contains(document.activeElement) ? returnTo : null
  returnTo = null
  open.remove()
  open = null
  back?.focus({ preventScroll: true })
  window.removeEventListener('pointerdown', onOutside, true)
  window.removeEventListener('keydown', onKey, true)
  window.removeEventListener('resize', closeMenu)
  const cb = onCloseCb
  onCloseCb = null
  if (typeof cb === 'function') cb()
}

/**
 * @param {PointerEvent} event
 */
function onOutside(event) {
  if (open && !open.contains(/** @type {Node} */ (event.target))) closeMenu()
}

/**
 * @param {KeyboardEvent} event
 */
function onKey(event) {
  if (!open) return
  if (event.key === 'Tab') { closeMenu(); return }
  const handled = event.key === 'Escape' ? closeMenu : menuKeys[event.key]
  if (!handled) return
  event.preventDefault()
  event.stopPropagation()
  handled()
}

/** 焦點所在的那一層（子選單住在上一層的 DOM 裡）與這一層可以選的項目 */
function currentLevel() {
  const active = /** @type {HTMLElement | null} */ (document.activeElement)
  const level = open?.contains(active) ? active?.closest('.ws-menu') || open : open
  const items = /** @type {HTMLElement[]} */ ([...(level?.querySelectorAll(':scope > .ws-menu-item:not(:disabled)') || [])])
  return { level, items, at: active ? items.indexOf(active) : -1 }
}

function step(delta) {
  const { items, at } = currentLevel()
  if (!items.length) return
  const next = at < 0 ? (delta > 0 ? 0 : items.length - 1) : (at + delta + items.length) % items.length
  items[next].focus()
}

function enterSub() {
  const { items, at } = currentLevel()
  const item = items[at]
  if (!item?.classList.contains('has-sub')) return false
  item.dispatchEvent(new PointerEvent('pointerenter'))
  const sub = item.parentElement?.querySelector(':scope > .ws-menu-sub')
  const first = /** @type {HTMLElement | null} */ (sub?.querySelector(':scope > .ws-menu-item:not(:disabled)') || null)
  first?.focus()
  return true
}

function leaveSub() {
  const { level } = currentLevel()
  const owner = level ? subOwner.get(level) : null
  if (!owner) return
  owner.focus()
  level?.remove()
}

function choose() {
  if (enterSub()) return
  const { items, at } = currentLevel()
  items[at]?.click()
}

/** @type {Record<string, () => void>} */
const menuKeys = {
  ArrowDown: () => step(1),
  ArrowUp: () => step(-1),
  Home: () => currentLevel().items[0]?.focus(),
  End: () => currentLevel().items.at(-1)?.focus(),
  ArrowRight: enterSub,
  ArrowLeft: leaveSub,
  Enter: choose,
  ' ': choose
}

function clearSubs(host) {
  host.querySelectorAll(':scope > .ws-menu-sub').forEach((node) => node.remove())
}

/**
 * @param {HTMLElement} host
 * @param {object[]} items
 */
function paintItems(host, items) {
  const linedUp = (items || []).some((item) => item && (item.icon || item.glyph || item.checked !== undefined))
  for (const item of items) {
    if (item.sep) {
      const hr = document.createElement('div')
      hr.className = 'ws-menu-sep'
      hr.setAttribute('role', 'separator')
      host.appendChild(hr)
      continue
    }
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = item.danger ? 'ws-menu-item is-danger' : 'ws-menu-item'
    btn.setAttribute('role', 'menuitem')
    if (item.disabled) btn.disabled = true
    if (item.icon) {
      const img = document.createElement('img')
      img.className = 'ws-menu-icon'
      img.src = item.icon
      img.alt = ''
      img.draggable = false
      btn.appendChild(img)
    } else if (linedUp) {
      const slot = document.createElement('span')
      slot.className = 'ws-menu-icon-slot'
      // 勾選項（編碼、換行字元這類「選其中一個」）：打勾放在圖示那一格
      if (item.glyph || item.checked) setIcon(slot, item.checked ? 'check' : item.glyph)
      if (item.checked) slot.classList.add('is-checked')
      btn.appendChild(slot)
    }
    if (item.checked !== undefined) btn.setAttribute('role', 'menuitemcheckbox')
    if (item.checked !== undefined) btn.setAttribute('aria-checked', String(Boolean(item.checked)))
    const text = document.createElement('span')
    text.className = 'ws-menu-label'
    text.textContent = platformWords(item.label)
    btn.appendChild(text)
    if (item.hint) {
      const hint = document.createElement('span')
      hint.className = 'ws-menu-hint'
      hint.textContent = item.hint
      btn.appendChild(hint)
    }
    if (item.children && item.children.length) {
      btn.classList.add('has-sub')
      btn.setAttribute('aria-haspopup', 'menu')
      btn.addEventListener('pointerenter', () => openSub(host, btn, item.children))
    } else {
      btn.addEventListener('pointerenter', () => clearSubs(host))
      btn.addEventListener('click', () => {
        if (item.disabled) return
        const selectedMenu = open
        // 先跑動作再關：殼層項目的 IContextMenu 活在 token 上，onClose 會 release
        Promise.resolve(typeof item.onSelect === 'function' ? item.onSelect() : undefined)
          .catch(() => {})
          .finally(() => { if (open === selectedMenu) closeMenu() })
      })
    }
    host.appendChild(btn)
  }
}

function openSub(host, btn, children) {
  clearSubs(host)
  const fly = document.createElement('div')
  fly.className = 'ws-menu ws-menu-sub'
  fly.setAttribute('role', 'menu')
  paintItems(fly, children)
  host.appendChild(fly)
  subOwner.set(fly, btn)
  const br = btn.getBoundingClientRect()
  const fr = fly.getBoundingClientRect()
  let x = br.right - 4
  let y = br.top
  if (x + fr.width > window.innerWidth - 4) x = br.left - fr.width + 4
  if (y + fr.height > window.innerHeight - 4) y = Math.max(4, window.innerHeight - fr.height - 4)
  fly.style.left = `${Math.max(4, x)}px`
  fly.style.top = `${Math.max(4, y)}px`
}

/**
 * @typedef {{ label: string, danger?: boolean, disabled?: boolean, icon?: string, glyph?: string, children?: object[], onSelect?: () => void, sep?: boolean, checked?: boolean, hint?: string }} MenuItem
 * icon＝圖片網址（殼層項目）；glyph＝ws-tool-icons 的圖示名
 */

/**
 * 在滑鼠位置開一個選單。
 *
 * 位置用 `position: fixed` 直接寫視窗座標——工作區這一塊沒有 `backdrop-filter`
 * 的祖先（那會讓 fixed 的定位基準變成那個祖先，`custom-select.js` 踩過），
 * 收邊界則是免得選單掉出畫面外。
 *
 * @param {{ x: number, y: number }} at
 * @param {MenuItem[]} items
 * @param {{ onClose?: () => void }} [opts]
 */
export function showMenu(at, items, opts = {}) {
  closeMenu()
  onCloseCb = typeof opts.onClose === 'function' ? opts.onClose : null
  const menu = document.createElement('div')
  menu.className = 'ws-menu'
  menu.setAttribute('role', 'menu')
  menu.tabIndex = -1
  paintItems(menu, items)
  // 全螢幕時只有那個元素裡面的東西看得到
  ;(document.fullscreenElement || document.body).appendChild(menu)
  open = menu
  returnTo = /** @type {HTMLElement | null} */ (document.activeElement)

  const rect = menu.getBoundingClientRect()
  const x = Math.max(4, Math.min(at.x, window.innerWidth - rect.width - 4))
  const y = Math.max(4, Math.min(at.y, window.innerHeight - rect.height - 4))
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
  menu.focus({ preventScroll: true })

  window.addEventListener('pointerdown', onOutside, true)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', closeMenu)
}
