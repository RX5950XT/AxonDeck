/**
 * 「AI 設定」頁的外框：分頁（一次只看一種）、篩選框、每一列長什麼樣。
 * 四份清單（MCP／子代理／外掛／Skills）都用 `itemRow` 畫，按鈕位置才會一致。
 */

const TAB_KEY = 'ccToolsTab'
const TABS = ['models', 'memory', 'mcp', 'skills', 'plugins', 'agents', 'hooks']
const SVG_NS = 'http://www.w3.org/2000/svg'
const ICONS = {
  trash: ['M4 7h16', 'M9.5 7V4.5h5V7', 'M6.5 7l.8 12.5h9.4L17.5 7', 'M10.3 10.8v5.4', 'M13.7 10.8v5.4'],
  edit: ['M4.5 19.5l.9-3.9L16.2 4.8a1.8 1.8 0 0 1 2.6 0l.4.4a1.8 1.8 0 0 1 0 2.6L8.4 18.6z', 'M14.2 6.8l3 3']
}

/** 使用者選的分頁；這家沒有那一種時只是暫時看 Skills，不改掉選擇 */
let wanted = TABS.includes(localStorage.getItem(TAB_KEY)) ? localStorage.getItem(TAB_KEY) : TABS[0]
/** 這家沒有的分頁 @type {Set<string>} */
const missing = new Set()
/** 分頁上的數字＝自己的＋從別處載入的 @type {Map<string, { own: number | null, extra: number }>} */
const counts = new Map()

const root = () => document.getElementById('wsCcTools')
const filterInput = () => /** @type {HTMLInputElement} */ (document.getElementById('ccToolsFilter'))

/** @param {string} tag @param {string} className @param {string} [text] @returns {HTMLElement} */
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** @param {keyof typeof ICONS} name @returns {SVGElement} */
export function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

/** @returns {string} 現在畫面上的分頁 */
export function activeTab() {
  return missing.has(wanted) ? 'skills' : wanted
}

function renderTabs() {
  const active = activeTab()
  for (const btn of root().querySelectorAll('.cc-tab')) {
    const on = btn.dataset.tab === active
    btn.classList.toggle('is-active', on)
    btn.classList.toggle('hidden', missing.has(btn.dataset.tab))
    btn.setAttribute('aria-pressed', String(on))
  }
  for (const view of root().querySelectorAll('.cc-view')) view.classList.toggle('hidden', view.dataset.tab !== active)
  filterInput().classList.toggle('hidden', active === 'memory' || active === 'models')
  // 模型管理一頁就列出兩家，用不到「選哪個 AI」
  document.getElementById('ccHomes').classList.toggle('hidden', active === 'models')
  applyFilter()
}

/** 這家有沒有這一種、有幾個 @param {string} tab @param {{ supported?: boolean, count?: number | null }} state */
export function setTab(tab, { supported = true, count = null }) {
  if (supported) missing.delete(tab)
  else missing.add(tab)
  counts.set(tab, { extra: 0, ...counts.get(tab), own: count })
  renderCount(tab)
  renderTabs()
}

/** 從別處載入的有幾個（清單由 cc-loaded.js 畫） @param {string} tab @param {number} extra */
export function setExtraCount(tab, extra) {
  counts.set(tab, { own: null, ...counts.get(tab), extra })
  renderCount(tab)
  applyFilter()
}

/** @param {string} tab */
function renderCount(tab) {
  const countEl = root().querySelector(`.cc-tab[data-tab="${tab}"] .cc-tab-count`)
  const { own, extra } = counts.get(tab)
  if (countEl) countEl.textContent = own === null && !extra ? '' : String((own || 0) + extra)
}

/** 依篩選框藏掉不符合的列；清單重畫後 setTab 會再叫一次 */
function applyFilter() {
  const view = root().querySelector(`.cc-view[data-tab="${activeTab()}"]`)
  const query = filterInput().value.trim().toLowerCase()
  const rows = [...view.querySelectorAll('.cc-row')]
  for (const row of rows) row.classList.toggle('hidden', !row.textContent.toLowerCase().includes(query))
  const none = rows.length > 0 && rows.every((row) => row.classList.contains('hidden'))
  document.getElementById('ccToolsNoMatch').classList.toggle('hidden', !none)
}

/** 換一家或換分頁時，上一個動作留下的訊息就過期了 */
export function clearMessages() {
  for (const node of root().querySelectorAll('.cc-page-status, .cc-page-error')) node.classList.add('hidden')
}

/**
 * 清單的一列：左邊名稱與說明（點了看內容），右邊固定「按鈕 → 開關」。
 * @param {{ id: string, name: string, hint?: string, badges?: string[], sub?: string, enabled: boolean,
 *   onOpen?: () => void, actions?: HTMLElement[], onToggle?: (enabled: boolean) => Promise<boolean> }} item
 *   沒有 onToggle＝這裡不能開關，停用中的改用標籤表示
 * @returns {{ row: HTMLElement, main: HTMLElement, actions: HTMLElement }}
 */
export function itemRow(item) {
  const row = el('div', 'cc-row' + (item.enabled ? '' : ' is-off'))
  row.setAttribute('role', 'listitem')
  row.dataset.id = item.id

  const main = el('div', 'cc-row-main')
  const title = el('div', 'cc-row-title')
  const name = el(item.onOpen ? 'button' : 'span', 'cc-row-name' + (item.onOpen ? ' cc-row-open' : ''), item.name)
  if (item.onOpen) {
    name.type = 'button'
    name.addEventListener('click', item.onOpen)
  }
  name.title = item.hint || (item.onOpen ? '看內容' : item.name)
  title.append(name, ...(item.badges || []).map((text) => el('span', 'cc-badge', text)))
  if (!item.enabled && !item.onToggle) title.append(el('span', 'cc-badge is-warn', '已停用'))
  main.append(title)
  if (item.sub) main.append(el('div', 'cc-row-sub', item.sub))

  const actions = el('div', 'cc-row-actions')
  actions.append(...(item.actions || []))
  if (item.onToggle) actions.append(toggleSwitch(item))
  row.append(main, actions)
  return { row, main, actions }
}

/** 寫檔或叫 CLI 要一點時間：期間鎖住，失敗就撥回原位 */
function toggleSwitch(item) {
  const input = /** @type {HTMLInputElement} */ (el('input', 'switch'))
  input.type = 'checkbox'
  input.checked = item.enabled
  input.setAttribute('role', 'switch')
  input.setAttribute('aria-label', `啟用 ${item.name}`)
  input.title = item.enabled ? '使用中，點一下停用' : '已停用，點一下啟用'
  input.addEventListener('change', async () => {
    input.disabled = true
    const ok = await item.onToggle(!item.enabled)
    if (!ok) {
      input.checked = item.enabled
      input.disabled = false
    } else if (document.activeElement === document.body) {
      // 清單整份重畫了，把鍵盤焦點放回同一個開關
      document.querySelector(`.cc-view:not(.hidden) [data-id="${CSS.escape(item.id)}"] .switch`)?.focus({ preventScroll: true })
    }
  })
  return input
}

/** 綁分頁與篩選，只叫一次 @param {(tab: string) => void} onTab 切到另一頁時 */
export function bindToolsView(onTab) {
  root().querySelector('.cc-tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.cc-tab')?.dataset.tab
    if (!tab || tab === activeTab()) return
    wanted = tab
    localStorage.setItem(TAB_KEY, tab)
    filterInput().value = ''
    clearMessages()
    renderTabs()
    onTab(tab)
  })
  filterInput().addEventListener('input', applyFilter)
  renderTabs()
}
