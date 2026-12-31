/** 第三頁：最上面是額度，下面一列一個入口，點進去一層一層、返回鍵一層一層退。 */
import { barOf } from '@desk/quota-format.js'
import { desk, link, on } from './bridge.js'
import { computers, computersPage } from './computers.js'
import { aiPage } from './me-ai.js'
import { phonePage } from './me-phone.js'
import { paintQuota, quotaSettings } from './me-quota.js'
import { updateRow } from './update.js'
import { usageStats, weekCost } from './usage-stats.js'
import { attempt, button, card, el, listRow, onBack, skeleton } from './ui.js'

const THEMES = [['dark', '暮色'], ['black', '純黑'], ['light', '日光'], ['christmas', '聖誕'], ['deepseek', 'DeepSeek'], ['nailong', '奶龍']]
/** 額度放這麼久就在背後重查一次 */
const STALE_MS = 60 * 1000

export function createMePage(page, { topbar, applyTheme }) {
  const bar = topbar(page, {})
  const root = el('div', 'view me scroll')
  const quota = el('div', 'quota')
  const rest = el('div', 'stack')
  root.append(quota, rest)
  page.append(root)
  let abilities = null
  /** 額度的整份狀態 @type {any} */
  let state = null
  let cost = ''
  let syncing = false
  /** 一層一層疊上去的頁面 @type {Array<{ title: string, node: HTMLElement, release: () => void, back?: () => void }>} */
  let layers = []

  /** 進到裡面一頁；`fill` 可以回一個函式，從更裡面退回來時會叫它 @param {string} title @param {(box: HTMLElement) => any} fill */
  function enter(title, fill) {
    const node = el('div', 'view me scroll')
    const layer = { title, node, release: onBack(leave), back: undefined }
    const from = layers.at(-1)?.node || root
    node.append(skeleton(6))
    from.hidden = true
    page.append(node)
    layers = [...layers, layer]
    paintBar()
    void attempt(Promise.resolve(fill(node)).then((back) => { if (typeof back === 'function') layer.back = back }))
  }
  function leave() {
    const layer = layers.at(-1)
    if (!layer) return
    layers = layers.slice(0, -1)
    layer.release()
    layer.node.remove()
    const now = layers.at(-1)
    ;(now?.node || root).hidden = false
    paintBar()
    if (now) now.back?.()
    else paintRest()
  }
  function paintBar() {
    const now = layers.at(-1)
    if (now) { bar.set({ title: now.title, back: leave, actions: [] }); return }
    const again = button({ icon: 'refresh', title: '更新額度', className: `icon-btn${syncing ? ' is-spinning' : ''}`, run: () => void sync() })
    const at = state?.lastSyncedAt
    bar.set({ title: '用量與設定', note: at && barOf(state).showLastSync ? `${new Date(at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })} 更新` : '', actions: [again] })
  }

  /* ── 額度 ── */

  function apply(next) {
    state = next
    paintQuota(quota, state, apply)
    paintBar()
  }
  async function sync() {
    if (syncing) return
    syncing = true
    paintBar()
    const next = await attempt(desk('usage:sync'))
    syncing = false
    if (next) apply(next)
    else paintBar()
  }

  /* ── 入口 ── */

  function themePage(box) {
    const picks = el('div', 'themes')
    const paint = () => picks.replaceChildren(...THEMES.map(([key, label]) => {
      const node = el('button', 'theme-pick')
      node.type = 'button'
      node.dataset.theme = key
      node.setAttribute('aria-pressed', String(key === document.documentElement.dataset.theme))
      node.append(el('span', 'theme-dot'), el('span', '', label))
      node.addEventListener('click', async () => { applyTheme(key); paint(); await attempt(desk('remote:theme', key)) })
      return node
    }))
    paint()
    box.replaceChildren(card(picks), el('p', 'side-note', '電腦會一起換。'))
  }
  function paintRest() {
    const theme = THEMES.find(([key]) => key === document.documentElement.dataset.theme)?.[1] || ''
    const update = updateRow()
    rest.replaceChildren(
      ...(update ? [card(update)] : []),
      card(
        listRow({ label: '用量統計', icon: 'activity', value: cost && `7 天 ${cost}`, more: true, run: () => enter('用量統計', usageStats) }),
        listRow({ label: '額度顯示', icon: 'gauge', more: true, run: () => { if (state) enter('額度顯示', (box) => quotaSettings(box, state, apply)) } }),
        listRow({ label: 'AI 設定', icon: 'sliders', more: true, run: () => enter('AI 設定', (box) => aiPage(box, enter)) })
      ),
      card(
        listRow({ label: '電腦', icon: 'desktop', value: computers.nameNow(), more: true, run: () => enter('電腦', computersPage) }),
        abilities && listRow({ label: '這支手機', icon: 'phone', more: true, run: () => enter('這支手機', (box) => phonePage(box, enter, () => abilities)) }),
        listRow({ label: '主題', icon: 'sparkles', value: theme, more: true, run: () => enter('主題', themePage) })
      )
    )
  }

  on('native:abilities', (next) => { abilities = next; if (!layers.length) paintRest() })
  on('native:update', () => { if (!layers.length) paintRest() })
  on('native:computers', () => { if (!layers.length) paintRest() })
  on('native:state', () => { if (page.hidden) return; if (!layers.length) paintRest(); if (link.state === 'ready') void show() })
  on('remote:theme', (theme) => { applyTheme(theme); if (!layers.length) paintRest() })
  on('remote:changed', ({ what }) => { if ((what === 'usage' || what === 'claude') && state) void desk('usage:load').then(apply, () => {}) })

  async function show() {
    paintBar()
    if (!state) quota.replaceChildren(link.state === 'ready' ? skeleton(3) : el('p', 'card-note', '連上電腦後會顯示額度。'))
    paintRest()
    if (link.state !== 'ready') return
    const next = await attempt(desk('usage:load'))
    if (!next) return
    apply(next)
    void weekCost().then((text) => { cost = text; if (!layers.length) paintRest() }, () => {})
    if (!(Date.now() - (next.lastSyncedAt || 0) < STALE_MS)) void sync()
  }
  paintBar()
  paintRest()

  return { show, hide() {} }
}
