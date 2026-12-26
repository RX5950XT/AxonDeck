/**
 * 選取文字多段引用追問：
 * 在對話區反白任意文字，跳出「追問」浮動按鈕；點了把這段文字掛在輸入框上方，
 * 可以連續選 A、選 B 帶進多段，打完問題一起送出。
 */
import { showToast } from './app.js'
import { el } from './axon-view.js'
import { toolIcon } from './ws-tool-icons.js'

const MAX_QUOTES = 12
const MAX_QUOTE_CHARS = 4000
const MARGIN = 10

const tidy = (raw) => String(raw || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

/**
 * @param {{ messagesEl: HTMLElement, boxEl: HTMLElement, popupEl: HTMLButtonElement, onChange: () => void, onPick?: () => void }} deps
 */
export function initQuotes({ messagesEl, boxEl, popupEl, onChange, onPick }) {
  /** @type {string[]} */
  let quotes = []
  let pendingText = ''

  const icon = toolIcon('quote')
  if (icon) popupEl.prepend(icon)

  function hidePopup() {
    pendingText = ''
    popupEl.classList.remove('is-open')
    popupEl.hidden = true
  }

  function validSelection() {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null
    const text = tidy(sel.toString())
    if (!text) return null
    const range = sel.getRangeAt(0)
    const ancestor = range.commonAncestorContainer
    const host = ancestor.nodeType === Node.ELEMENT_NODE ? /** @type {HTMLElement} */ (ancestor) : ancestor.parentElement
    if (!host || !messagesEl.contains(host)) return null
    if (host.closest('.chat-msg-actions, button, input, textarea')) return null
    if (!host.closest('.chat-msg')) return null
    const rect = range.getBoundingClientRect()
    if (!rect || (!rect.width && !rect.height)) return null
    return { text, rect }
  }

  function showPopup(rect) {
    popupEl.hidden = false
    const w = popupEl.offsetWidth || 84
    const h = popupEl.offsetHeight || 32
    const left = Math.max(MARGIN, Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - MARGIN))
    const above = rect.top - h - 8
    const below = rect.bottom + 8
    const flip = above < MARGIN && below + h < window.innerHeight - MARGIN
    const top = flip ? below : Math.max(MARGIN, above)
    popupEl.dataset.side = flip ? 'bottom' : 'top'
    popupEl.style.left = `${Math.round(left)}px`
    popupEl.style.top = `${Math.round(top)}px`
    requestAnimationFrame(() => { if (!popupEl.hidden) popupEl.classList.add('is-open') })
  }

  function refreshPopup() {
    const found = validSelection()
    if (!found) { hidePopup(); return }
    pendingText = found.text
    showPopup(found.rect)
  }

  function render() {
    boxEl.hidden = !quotes.length
    boxEl.replaceChildren(...quotes.map((text, index) => {
      const card = el('div', 'axon-quote-chip')
      card.title = text
      const content = el('div', 'axon-quote-chip-body')
      if (quotes.length > 1) content.append(el('span', 'axon-quote-index', `引用 ${index + 1}`))
      content.append(el('span', 'axon-quote-text', text.replace(/\s+/g, ' ')))
      const remove = el('button', 'axon-chip-remove', '×')
      remove.type = 'button'
      remove.setAttribute('aria-label', `拿掉第 ${index + 1} 段引用`)
      remove.addEventListener('click', () => {
        quotes = quotes.filter((_, i) => i !== index)
        render()
        onChange()
      })
      card.append(content, remove)
      return card
    }))
  }

  /** 回傳要告訴使用者的話；順利加進去就是空字串 */
  function add(text) {
    const quote = text.slice(0, MAX_QUOTE_CHARS)
    if (quotes.includes(quote)) return '這段已經引用了'
    if (quotes.length >= MAX_QUOTES) return `最多引用 ${MAX_QUOTES} 段，先拿掉幾段再加`
    quotes = [...quotes, quote]
    render()
    onChange()
    return text.length > MAX_QUOTE_CHARS ? `這段太長，只引用前 ${MAX_QUOTE_CHARS} 字` : ''
  }

  // mousedown preventDefault 讓反白選取不會在點下「追問」瞬間被清掉
  popupEl.addEventListener('mousedown', (event) => event.preventDefault())
  popupEl.addEventListener('click', () => {
    const picked = pendingText || tidy(window.getSelection()?.toString())
    hidePopup()
    window.getSelection()?.removeAllRanges()
    if (!picked) return
    const note = add(picked)
    if (note) showToast(note)
    onPick?.()
  })

  messagesEl.addEventListener('mouseup', () => setTimeout(refreshPopup, 0))
  messagesEl.addEventListener('keyup', () => setTimeout(refreshPopup, 0))
  messagesEl.addEventListener('scroll', hidePopup, { passive: true })
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed) hidePopup()
  })
  document.addEventListener('pointerdown', (event) => {
    if (!popupEl.hidden && !popupEl.contains(/** @type {Node} */ (event.target))) hidePopup()
  }, true)
  window.addEventListener('resize', hidePopup)

  return {
    get: () => [...quotes],
    set: (list) => {
      quotes = Array.isArray(list) ? list.map((text) => tidy(text).slice(0, MAX_QUOTE_CHARS)).filter(Boolean).slice(0, MAX_QUOTES) : []
      render()
    },
    hidePopup,
    hasQuotes: () => quotes.length > 0
  }
}
