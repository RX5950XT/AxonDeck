/**
 * 「AI 設定」頁的唯讀清單：這家 AI 還會從別處載入什麼（共用資料夾、外掛、帳號、CLI 內建），以及 Hooks。
 * 怎麼查在 main（`ccswitch/loaded.js`），這裡只分組畫出來；要改就到來源那邊改。
 */

import { EVENTS, GROUPS } from './cc-loaded-names.js'
import { itemRow, setExtraCount, setTab } from './cc-tools-view.js'

const api = window.electronAPI.ccswitch
const KINDS = ['skills', 'agents', 'mcp', 'hooks']
/** 頁面共用的小工具，由 ccswitch-page.js 傳進來 @type {any} */
let ui = null
/** 每一種清單現在畫的是哪一家的 @type {Record<string, string>} */
const shownHome = {}

const box = (kind) => document.querySelector(`#wsCcTools .cc-extra[data-kind="${kind}"]`)

/** 重讀一種或全部；同一家重讀時先留著舊的，免得畫面閃 @param {string[]} [kinds] */
export function reloadLoaded(kinds = KINDS) {
  return Promise.all(kinds.map(reload))
}

/** @param {string} kind */
async function reload(kind) {
  const asked = ui.home()
  if (shownHome[kind] !== asked) {
    shownHome[kind] = asked
    paint(kind, [], '正在問它還會載入什麼…')
  }
  try {
    const result = await api.listLoaded(asked, kind)
    if (asked !== ui.home()) return // 等待期間已切到別家，這份作廢
    // 查不到只寫在這一區：自己的清單還是好的，不用整頁跳錯
    if (!result?.ok) return paint(kind, [], `查不到它還會載入什麼：${result?.error?.message || '沒有回應'}`)
    const { supported, rows, note } = result.data
    if (kind === 'hooks') setTab('hooks', { supported })
    paint(kind, rows, note || (kind === 'hooks' && !rows.length ? '沒有設定 Hooks' : ''))
  } catch (error) {
    if (asked === ui.home()) paint(kind, [], `查不到它還會載入什麼：${error?.message || error}`)
  }
}

/** @param {string} kind @param {Array<any>} rows @param {string} note */
function paint(kind, rows, note) {
  const groups = GROUPS.map(([origin, title]) => [title, rows.filter((row) => row.origin === origin)])
    .filter(([, items]) => items.length)
    .map(([title, items]) => {
      const group = ui.el('section', 'cc-group')
      const list = ui.el('div', 'cc-list')
      list.setAttribute('role', 'list')
      list.append(...items.map((item) => loadedRow(kind, item)))
      group.append(ui.el('h3', 'cc-group-title', `${title} ${items.length}`), list)
      return group
    })
  if (note) groups.push(ui.el('p', 'cc-view-note', note))
  box(kind).replaceChildren(...groups)
  setExtraCount(kind, rows.length)
}

/** @param {string} kind @param {any} item */
function loadedRow(kind, item) {
  const isHook = kind === 'hooks'
  const badges = item.badges.filter((text) => text !== item.name) // 外掛常跟它帶的東西同名
  return itemRow({
    id: item.id,
    name: isHook ? EVENTS[item.name] || item.name : item.name,
    badges: isHook && EVENTS[item.name] ? [item.name, ...badges] : badges,
    sub: item.description,
    enabled: item.enabled,
    onOpen: item.path || item.content ? () => void view(kind, item) : undefined
  }).row
}

/** @param {string} kind @param {any} item */
async function view(kind, item) {
  const asked = ui.home()
  try {
    const data = await ui.call(api.readLoaded(asked, kind, item.id), '讀取內容失敗')
    if (asked === ui.home()) ui.showDoc(item.name, data)
  } catch {
    // call() 已經顯示訊息
  }
}

/** 只叫一次 @param {object} tools 頁面共用的小工具 */
export function bindLoaded(tools) {
  ui = tools
}
