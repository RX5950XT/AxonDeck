/**
 * Axon 收藏側邊欄（靠在左側對話清單的右邊）：
 * 從左欄底部的「收藏」按鈕展開／收合，支援目前對話／全部切換、展開全文、複製、跳到原訊息與取消收藏。
 */
import { el } from './axon-view.js'
import { initResizer } from './pane-resize.js'
import { toolIcon } from './ws-tool-icons.js'

const OPEN_KEY = 'axonRightOpen'
const FILTER_KEY = 'axonBookmarkFilter'
/** 卡片平常只露五行；側欄最窄時五行大約放得下這麼多字 */
const SHORT_CHARS = 70

function formatTime(ms) {
  if (!ms) return ''
  try {
    return new Date(ms).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

/**
 * @param {{
 *   panel: HTMLElement,
 *   resizer: HTMLElement,
 *   listEl: HTMLElement,
 *   emptyEl: HTMLElement,
 *   sideBtn: HTMLButtonElement,
 *   countEl: HTMLElement,
 *   closeBtn: HTMLButtonElement,
 *   filterBtns: NodeListOf<HTMLButtonElement>,
 *   onRemove: (id: string) => void,
 *   onJump: (row: any) => void,
 *   onCopy: (text: string, btn: HTMLElement) => void
 * }} deps
 */
export function initBookmarks(deps) {
  let open = localStorage.getItem(OPEN_KEY) === '1'
  let filter = localStorage.getItem(FILTER_KEY) === 'current' ? 'current' : 'all'
  let rows = []
  let currentId = 'daily'
  let resolveSource = (_threadId) => ({ label: '主對話', exists: true })
  const expanded = new Set()

  initResizer({
    handleId: deps.resizer.id,
    panelSelector: '.axon-right',
    cssVar: '--axon-right-w',
    storageKey: 'axonRightWidth',
    invert: false,
    min: 240,
    max: 520
  })

  function syncOpen() {
    deps.panel.hidden = !open
    deps.resizer.hidden = !open
    deps.sideBtn.classList.toggle('is-current', open)
    deps.sideBtn.setAttribute('aria-expanded', String(open))
    try { localStorage.setItem(OPEN_KEY, open ? '1' : '0') } catch { /* 略過 */ }
  }

  function setOpen(next) {
    open = Boolean(next)
    syncOpen()
  }

  function syncFilterButtons() {
    for (const btn of deps.filterBtns) {
      const active = btn.dataset.filter === filter
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
  }

  function cardNode(row) {
    const source = resolveSource(row.threadId)
    const card = el('article', 'axon-bm-card')

    const head = el('div', 'axon-bm-head')
    head.append(
      el('span', `axon-bm-source${source.exists ? '' : ' is-gone'}`, source.label),
      el('span', 'axon-bm-time', formatTime(row.createdAt))
    )

    const body = el('div', 'axon-bm-text')
    const more = el('button', 'axon-bm-btn')
    more.type = 'button'
    more.hidden = row.text.length <= SHORT_CHARS && !row.text.includes('\n')
    const paint = () => {
      const isExpanded = expanded.has(row.id)
      body.classList.toggle('is-expanded', isExpanded)
      body.textContent = isExpanded ? row.text : (row.preview || row.text)
      more.textContent = isExpanded ? '收起' : '看全文'
      more.setAttribute('aria-expanded', String(isExpanded))
    }
    more.addEventListener('click', () => {
      if (!expanded.delete(row.id)) expanded.add(row.id)
      paint()
    })
    paint()

    const actions = el('div', 'axon-bm-actions')
    const copy = el('button', 'axon-bm-btn', '複製')
    copy.type = 'button'
    copy.addEventListener('click', () => deps.onCopy(row.text, copy))
    actions.append(more, copy)

    if (source.exists) {
      const jump = el('button', 'axon-bm-btn', '跳到原處')
      jump.type = 'button'
      jump.addEventListener('click', () => deps.onJump(row))
      actions.append(jump)
    }

    const remove = el('button', 'axon-bm-btn is-danger', '取消收藏')
    remove.type = 'button'
    remove.addEventListener('click', () => deps.onRemove(row.id))
    actions.append(remove)

    card.append(head, body, actions)
    return card
  }

  function renderList() {
    const total = rows.length
    deps.countEl.textContent = total ? String(total) : ''

    const visible = filter === 'current' ? rows.filter((row) => row.threadId === currentId) : rows
    deps.listEl.replaceChildren(...visible.map(cardNode))
    deps.emptyEl.hidden = visible.length > 0
    deps.emptyEl.textContent = filter === 'current' && total
      ? '這段對話還沒有收藏的回應。切換到「全部」可看其他頻道的收藏。'
      : '在回答底下點「收藏」，就能把重要內容收在這裡。'
  }

  const closeIcon = toolIcon('close')
  if (closeIcon) deps.closeBtn.replaceChildren(closeIcon)

  deps.sideBtn.addEventListener('click', () => setOpen(!open))
  deps.closeBtn.addEventListener('click', () => setOpen(false))
  for (const btn of deps.filterBtns) {
    btn.addEventListener('click', () => {
      filter = btn.dataset.filter === 'current' ? 'current' : 'all'
      try { localStorage.setItem(FILTER_KEY, filter) } catch { /* 略過 */ }
      syncFilterButtons()
      renderList()
    })
  }

  syncFilterButtons()
  syncOpen()

  return {
    render(nextRows, threadId, resolver) {
      rows = Array.isArray(nextRows) ? nextRows : []
      currentId = threadId || 'daily'
      if (resolver) resolveSource = resolver
      renderList()
    },
    isBookmarked(threadId, itemKey) {
      return rows.some((row) => row.threadId === threadId && row.itemKey === itemKey)
    }
  }
}
