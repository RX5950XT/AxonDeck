/**
 * 「AI 設定」頁的外掛面板：列出、查看、安裝、開關、移除。
 * 每家能做的事不一樣，由 main（`ccswitch/plugins.js`）在每一列標 canToggle／canRemove。
 */

import { itemRow, setTab } from './cc-tools-view.js'

const api = window.electronAPI.ccswitch
const RESTART_NOTE = 'CLI 重開才會生效'
/** 安裝欄位的提示：各家認的寫法不同 */
const HINTS = {
  claude: ['名稱@市集', '例：frontend-design@claude-plugins-official'],
  codex: ['名稱@市集', '例：github@openai-curated'],
  grok: ['owner/repo 或市集裡的名稱', '可以填 GitHub 的 owner/repo'],
  opencode: ['npm 套件名稱', '也可以填 github:owner/repo'],
  agy: ['名稱@市集 或 GitHub 網址', '例：https://github.com/owner/repo']
}

const GROUP_TITLES = { '': '自己裝的', '借用 Claude Code': '借用 Claude Code 的（要到 Claude Code 那邊開關）' }

/** 頁面共用的小工具，由 ccswitch-page.js 傳進來 @type {any} */
let ui = null
/** 安裝彈窗是替哪一家開的 */
let dialogHome = ''
/** 清單現在是哪一家的 */
let shownHome = ''

const byId = (id) => document.getElementById(id)

export async function reloadPlugins() {
  const asked = ui.home()
  if (shownHome !== asked) {
    // 要等 CLI 回答一兩秒：先清掉上一家的，免得按到別家的按鈕
    shownHome = asked
    paint([], '讀取中…')
    setTab('plugins', { supported: Boolean(HINTS[asked]) })
  }
  if (!HINTS[asked]) return
  try {
    const data = await ui.call(api.listPlugins(asked), '讀取外掛失敗')
    if (asked === ui.home()) paint(data.plugins, '還沒有外掛')
  } catch {
    if (asked === ui.home()) paint([], '讀不到外掛清單')
  }
}

/** 自己裝的排前面，內建與借用的各自一組 @param {Array<any>} plugins @param {string} emptyText */
function paint(plugins, emptyText) {
  ui.disarmDelete()
  byId('ccPluginEmpty').textContent = emptyText
  byId('ccPluginEmpty').classList.toggle('hidden', plugins.length > 0)
  const origins = [...new Set(plugins.map((item) => item.origin))].sort((a, b) => Number(Boolean(a)) - Number(Boolean(b)))
  byId('ccPluginList').replaceChildren(...origins.map((origin) => {
    const group = ui.el('section', 'cc-group')
    const items = plugins.filter((item) => item.origin === origin)
    if (origin || origins.length > 1) {
      group.append(ui.el('h3', 'cc-group-title', `${GROUP_TITLES[origin] || origin} ${items.length}`))
    }
    const list = ui.el('div', 'cc-list')
    list.setAttribute('role', 'list')
    list.append(...items.map(pluginRow))
    group.append(list)
    return group
  }))
  setTab('plugins', { count: plugins.length || null })
}

function pluginRow(item) {
  const actions = []
  if (item.canRemove) {
    const delBtn = ui.iconButton('trash', '移除', () => ui.armDelete(delBtn, () => void change(
      delBtn.closest('.cc-row'), (home) => api.removePlugin(home, item.id), '移除外掛失敗', `已移除 ${item.name}；${RESTART_NOTE}`
    )))
    actions.push(delBtn)
  }
  const { row } = itemRow({
    id: item.id,
    name: item.name,
    hint: `看裡面有什麼（${item.id}）`,
    sub: item.description,
    enabled: item.enabled,
    onOpen: () => void view(item),
    actions,
    onToggle: item.canToggle
      ? (enabled) => change(
        row, (home) => api.setPluginEnabled(home, item.id, enabled), '切換外掛失敗',
        `${enabled ? '已啟用' : '已停用'} ${item.name}；${RESTART_NOTE}`
      )
      : undefined
  })
  return row
}

/**
 * CLI 要跑一兩秒，期間鎖住這一列免得重複按。
 * @param {HTMLElement} row @param {(home: string) => Promise<any>} send @param {string} fallback @param {string} note
 * @returns {Promise<boolean>} 有沒有成功
 */
async function change(row, send, fallback, note) {
  const controls = [...row.querySelectorAll('button, input')]
  controls.forEach((node) => { node.disabled = true })
  try {
    await ui.call(send(ui.home()), fallback)
    await reloadPlugins()
    void ui.reloadLoaded()
    ui.showStatus(note)
    return true
  } catch {
    controls.forEach((node) => { node.disabled = false }) // call() 已經顯示訊息
    return false
  }
}

async function view(item) {
  const asked = ui.home()
  try {
    const data = await ui.call(api.readPlugin(asked, item.id), '讀取外掛失敗')
    if (asked === ui.home()) ui.showDoc(item.name, data)
  } catch {
    // call() 已經顯示訊息
  }
}

function openDialog() {
  const dialog = byId('ccPluginDialog')
  dialogHome = ui.home()
  ui.clearDialogMessages(dialog)
  const [placeholder, hint] = HINTS[dialogHome]
  byId('ccPluginSpecInput').value = ''
  byId('ccPluginSpecInput').placeholder = placeholder
  byId('ccPluginSpecHint').textContent = hint
  dialog.showModal()
}

async function install() {
  const button = byId('ccPluginSaveBtn')
  if (button.disabled) return
  button.disabled = true
  button.textContent = '安裝中…'
  try {
    await ui.call(api.installPlugin(dialogHome, byId('ccPluginSpecInput').value), '安裝外掛失敗')
    byId('ccPluginDialog').close()
    await reloadPlugins()
    void ui.reloadLoaded()
    ui.showStatus(`已安裝；${RESTART_NOTE}`)
  } catch {
    // call() 已經顯示訊息
  } finally {
    button.disabled = false
    button.textContent = '安裝'
  }
}

/** 綁按鈕，只叫一次 @param {object} tools 頁面共用的小工具 */
export function bindPlugins(tools) {
  ui = tools
  byId('ccAddPluginBtn').addEventListener('click', openDialog)
  byId('ccPluginCancelBtn').addEventListener('click', () => byId('ccPluginDialog').close())
  byId('ccPluginSaveBtn').addEventListener('click', () => void install())
}
