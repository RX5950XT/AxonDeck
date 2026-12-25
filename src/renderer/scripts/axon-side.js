/**
 * Axon 左欄：主對話＋Discord 風格的頻道與分類。
 * 支援就地命名新增頻道／分類（不跳彈窗）、直接拖曳頻道跨分類與調整順序、每列附「打開資料夾」按鈕。
 */
import { el } from './axon-view.js'
import { openChatMenu } from './chat-menu.js'
import { editInline, isInlineEditing } from './inline-edit.js'
import { toolIcon } from './ws-tool-icons.js'

const DAILY = 'daily'
const COLLAPSED_KEY = 'axonCollapsedCategories'

function loadCollapsed() {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')
    return new Set(Array.isArray(raw) ? raw : [])
  } catch {
    return new Set()
  }
}

function saveCollapsed(set) {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set])) } catch { /* 略過儲存錯誤 */ }
}

function iconButton(icon, label, onClick, extraClass = '') {
  const button = el('button', `chat-list-btn${extraClass ? ` ${extraClass}` : ''}`)
  button.type = 'button'
  button.title = label
  button.setAttribute('aria-label', label)
  const svg = toolIcon(icon)
  if (svg) button.append(svg)
  button.addEventListener('click', (event) => {
    event.stopPropagation()
    onClick(button)
  })
  return button
}

function badge(id, { busy, asking }) {
  const state = asking.has(id) ? 'waiting' : busy.has(id) ? 'running' : ''
  if (!state) return null
  const mark = el('span', 'chat-status', state === 'waiting' ? '等你回答' : '做事中')
  mark.dataset.state = state
  return mark
}

/**
 * @param {{ dailyRow: HTMLElement, dailyOpen: HTMLElement, dailyFolder: HTMLElement, headEl: HTMLElement, box: HTMLElement, on: {
 *   open: (id: string) => void,
 *   createChannel: (name: string, categoryId: string) => void,
 *   renameChannel: (id: string, name: string) => void,
 *   moveChannel: (id: string, categoryId: string, beforeId?: string) => void,
 *   pickFolder: (channel: any) => void,
 *   removeChannel: (channel: any) => void,
 *   createCategory: (name: string) => void,
 *   renameCategory: (id: string, name: string) => void,
 *   removeCategory: (category: any) => void,
 *   openFolder: (id: string) => void
 * } }} deps
 */
export function createSide({ dailyRow, dailyOpen, dailyFolder, headEl, box, on }) {
  const collapsed = loadCollapsed()
  let lastView = null
  let draggingId = ''

  dailyOpen.addEventListener('click', () => on.open(DAILY))
  dailyFolder.addEventListener('click', (event) => {
    event.stopPropagation()
    on.openFolder(DAILY)
  })

  function clearDropMarks() {
    headEl.classList.remove('is-drop-target')
    for (const node of box.querySelectorAll('.is-drop-target, .is-drop-before, .is-drop-after, .is-dragging')) {
      node.classList.remove('is-drop-target', 'is-drop-before', 'is-drop-after', 'is-dragging')
    }
  }

  function nextChannelInGroup(categoryId, afterId) {
    if (!lastView) return ''
    const list = lastView.channels.filter((row) => (row.categoryId || '') === (categoryId || ''))
    const idx = list.findIndex((row) => row.id === afterId)
    return idx >= 0 && idx + 1 < list.length ? list[idx + 1].id : ''
  }

  function finishDrop(categoryId, beforeId = '') {
    const id = draggingId
    draggingId = ''
    clearDropMarks()
    if (!id || id === beforeId) return
    if (categoryId && collapsed.has(categoryId)) {
      collapsed.delete(categoryId)
      saveCollapsed(collapsed)
    }
    on.moveChannel(id, categoryId, beforeId)
  }

  // 拖到「頻道」標題列或清單空白處＝移回未分類
  for (const ungroupedZone of [headEl, box]) {
    ungroupedZone.addEventListener('dragover', (event) => {
      if (!draggingId) return
      if (ungroupedZone === box && event.target !== box) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      clearDropMarks()
      headEl.classList.add('is-drop-target')
    })
    ungroupedZone.addEventListener('drop', (event) => {
      if (!draggingId) return
      if (ungroupedZone === box && event.target !== box) return
      event.preventDefault()
      finishDrop('', '')
    })
  }

  function moveItems(channel, categories) {
    const items = []
    if (channel.categoryId) {
      items.push({ label: '移出分類（未分類）', onSelect: () => on.moveChannel(channel.id, '', '') })
    }
    for (const cat of categories) {
      if (cat.id === channel.categoryId) continue
      items.push({ label: `移到「${cat.name}」`, onSelect: () => on.moveChannel(channel.id, cat.id, '') })
    }
    return items
  }

  function bindChannelDrag(row, channel) {
    row.draggable = true
    row.addEventListener('dragstart', (event) => {
      if (isInlineEditing()) { event.preventDefault(); return }
      draggingId = channel.id
      row.classList.add('is-dragging')
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', channel.id)
    })
    row.addEventListener('dragend', () => {
      draggingId = ''
      clearDropMarks()
    })
    row.addEventListener('dragover', (event) => {
      if (!draggingId || draggingId === channel.id) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      const rect = row.getBoundingClientRect()
      const after = event.clientY > rect.top + rect.height / 2
      clearDropMarks()
      row.classList.add(after ? 'is-drop-after' : 'is-drop-before')
    })
    row.addEventListener('drop', (event) => {
      if (!draggingId || draggingId === channel.id) return
      event.preventDefault()
      event.stopPropagation()
      const rect = row.getBoundingClientRect()
      const after = event.clientY > rect.top + rect.height / 2
      const catId = channel.categoryId || ''
      const beforeId = after ? nextChannelInGroup(catId, channel.id) : channel.id
      finishDrop(catId, beforeId)
    })
  }

  function channelRow(channel, view) {
    const row = el('div', 'axon-row axon-channel')
    const active = view.current === channel.id
    row.classList.toggle('is-current', active)
    bindChannelDrag(row, channel)

    const open = el('button', 'axon-open axon-channel-open')
    open.type = 'button'
    const hash = el('span', 'axon-hash')
    const hashSvg = toolIcon('hash')
    if (hashSvg) hash.append(hashSvg)
    const title = el('span', 'axon-row-title', channel.name)
    open.append(hash, title)
    const mark = badge(channel.id, view)
    if (mark) open.append(mark)
    if (active) open.setAttribute('aria-current', 'true')
    open.addEventListener('click', () => { if (!isInlineEditing()) on.open(channel.id) })

    const rename = async () => {
      const next = await editInline(title, { value: channel.name, label: '頻道名稱' })
      if (next) on.renameChannel(channel.id, next)
    }

    const folderBtn = iconButton('folder', `打開資料夾：${channel.dir}`, () => on.openFolder(channel.id), 'axon-row-action')
    const moreBtn = iconButton('more', `「${channel.name}」的選項`, (button) => {
      const moves = moveItems(channel, view.categories)
      openChatMenu(button, [
        { label: '改名', onSelect: () => void rename() },
        { label: '更換資料夾…', onSelect: () => on.pickFolder(channel) },
        { label: '打開資料夾', onSelect: () => on.openFolder(channel.id) },
        ...(moves.length ? [{ separator: true }, ...moves] : []),
        { separator: true },
        { label: '刪除頻道', danger: true, disabled: view.busy.has(channel.id), onSelect: () => on.removeChannel(channel) }
      ])
    }, 'axon-row-action')

    row.append(open, folderBtn, moreBtn)
    return row
  }

  function categoryBlock(category, view) {
    const isClosed = collapsed.has(category.id)
    const block = el('section', `axon-category${isClosed ? ' is-collapsed' : ''}`)
    block.dataset.categoryId = category.id
    block.setAttribute('aria-label', category.name)

    block.addEventListener('dragover', (event) => {
      if (!draggingId) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      clearDropMarks()
      block.classList.add('is-drop-target')
    })
    block.addEventListener('drop', (event) => {
      if (!draggingId) return
      event.preventDefault()
      event.stopPropagation()
      finishDrop(category.id, '')
    })

    const head = el('div', 'axon-category-head')
    const toggle = el('button', 'axon-category-toggle')
    toggle.type = 'button'
    toggle.setAttribute('aria-expanded', String(!isClosed))
    const chevron = el('span', 'axon-chevron')
    const chevSvg = toolIcon('chevron-down')
    if (chevSvg) chevron.append(chevSvg)
    const label = el('span', 'axon-category-name', category.name)
    toggle.append(chevron, label)
    toggle.addEventListener('click', () => {
      if (isInlineEditing()) return
      if (collapsed.has(category.id)) collapsed.delete(category.id)
      else collapsed.add(category.id)
      saveCollapsed(collapsed)
      if (lastView) render(lastView)
    })

    const rename = async () => {
      const next = await editInline(label, { value: category.name, label: '分類名稱' })
      if (next) on.renameCategory(category.id, next)
    }

    head.append(
      toggle,
      iconButton('plus', `在「${category.name}」新增頻道`, () => void promptNewChannel(category.id), 'axon-cat-action'),
      iconButton('more', `「${category.name}」的選項`, (button) => openChatMenu(button, [
        { label: '分類改名', onSelect: () => void rename() },
        { label: '刪除分類', danger: true, onSelect: () => on.removeCategory(category) }
      ]), 'axon-cat-action')
    )
    block.append(head)

    const channels = view.channels.filter((row) => row.categoryId === category.id)
    if (!isClosed) {
      const list = el('div', 'axon-category-list')
      for (const ch of channels) list.append(channelRow(ch, view))
      block.append(list)
    } else {
      const activeOrBusy = channels.filter((ch) => view.current === ch.id || view.busy.has(ch.id) || view.asking.has(ch.id))
      if (activeOrBusy.length) {
        const list = el('div', 'axon-category-list')
        for (const ch of activeOrBusy) list.append(channelRow(ch, view))
        block.append(list)
      }
    }
    return block
  }

  /** 就地在側邊欄插入暫時列直接打字命名（像檔案總管新增資料夾／改名） */
  async function promptNewChannel(categoryId = '') {
    if (categoryId && collapsed.has(categoryId)) {
      collapsed.delete(categoryId)
      saveCollapsed(collapsed)
      if (lastView) render(lastView)
    }
    const row = el('div', 'axon-row axon-channel axon-inline-new')
    const inner = el('div', 'axon-open axon-channel-open')
    const hash = el('span', 'axon-hash')
    const hashSvg = toolIcon('hash')
    if (hashSvg) hash.append(hashSvg)
    const slot = el('span', 'axon-row-title')
    inner.append(hash, slot)
    row.append(inner)

    if (categoryId) {
      const catEl = box.querySelector(`.axon-category[data-category-id="${CSS.escape(categoryId)}"]`)
      let list = catEl?.querySelector('.axon-category-list')
      if (catEl && !list) {
        list = el('div', 'axon-category-list')
        catEl.append(list)
      }
      ;(list || box).append(row)
    } else {
      let ungrouped = box.querySelector('.axon-ungrouped')
      if (!ungrouped) {
        ungrouped = el('div', 'axon-ungrouped')
        box.prepend(ungrouped)
      }
      ungrouped.append(row)
    }
    row.scrollIntoView({ block: 'nearest' })

    const promise = editInline(slot, { value: '', label: '新頻道名稱', emptyBlurGraceMs: 250 })
    const input = slot.querySelector('input')
    if (input) input.placeholder = '頻道名稱'
    const name = await promise
    row.remove()
    if (name) on.createChannel(name, categoryId)
    else if (lastView) render(lastView)
  }

  /** 就地在側邊欄插入暫時分類標題直接命名 */
  async function promptNewCategory() {
    const block = el('section', 'axon-category axon-inline-new')
    const head = el('div', 'axon-category-head')
    const wrap = el('div', 'axon-category-toggle')
    const chevron = el('span', 'axon-chevron')
    const chevSvg = toolIcon('chevron-down')
    if (chevSvg) chevron.append(chevSvg)
    const slot = el('span', 'axon-category-name')
    wrap.append(chevron, slot)
    head.append(wrap)
    block.append(head)
    box.append(block)
    block.scrollIntoView({ block: 'nearest' })

    const promise = editInline(slot, { value: '', label: '新分類名稱', emptyBlurGraceMs: 250 })
    const input = slot.querySelector('input')
    if (input) input.placeholder = '分類名稱'
    const name = await promise
    block.remove()
    if (name) on.createCategory(name)
    else if (lastView) render(lastView)
  }

  /** @param {{ current: string, mainDir: string, categories: any[], channels: any[], busy: Set<string>, asking: Set<string> }} view */
  function render(view) {
    lastView = view
    if (isInlineEditing()) return

    const isDaily = view.current === DAILY
    dailyRow.classList.toggle('is-current', isDaily)
    if (isDaily) dailyOpen.setAttribute('aria-current', 'true')
    else dailyOpen.removeAttribute('aria-current')
    dailyFolder.title = `打開資料夾：${view.mainDir || ''}`
    dailyOpen.querySelector('.chat-status')?.remove()
    const mark = badge(DAILY, view)
    if (mark) dailyOpen.append(mark)

    const scroll = box.scrollTop
    const nodes = []
    const ungrouped = view.channels.filter((row) => !row.categoryId || !view.categories.some((cat) => cat.id === row.categoryId))
    if (ungrouped.length) {
      const group = el('div', 'axon-ungrouped')
      for (const ch of ungrouped) group.append(channelRow(ch, view))
      nodes.push(group)
    }
    for (const cat of view.categories) nodes.push(categoryBlock(cat, view))
    box.replaceChildren(...nodes)
    box.scrollTop = scroll
  }

  return { render, promptNewChannel, promptNewCategory }
}
