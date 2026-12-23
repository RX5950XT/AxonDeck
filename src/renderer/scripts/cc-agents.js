/**
 * 「AI 設定」頁的子代理面板：列出、查看、新增、編輯、停用、刪除。
 * 檔案格式與位置都在 main（`ccswitch/agents.js`），這裡只送名稱與文字。
 */

import { itemRow, setTab } from './cc-tools-view.js'

const api = window.electronAPI.ccswitch
const RESTART_NOTE = 'CLI 重開才會生效'

/** 頁面共用的小工具，由 ccswitch-page.js 傳進來 @type {any} */
let ui = null
/** @type {Array<{ id: string, name: string, description: string, enabled: boolean }>} */
let agents = []
let agentDir = ''
/** 正在編輯哪一個（空字串＝新增） */
let editingId = ''
/** 彈窗是替哪一家開的 */
let dialogHome = ''

const byId = (id) => document.getElementById(id)

export async function reloadAgents() {
  const asked = ui.home()
  try {
    const data = await ui.call(api.listAgents(asked), '讀取子代理失敗')
    if (asked !== ui.home()) return // 等待期間已切到別家，這份作廢
    if (!data.supported) return setTab('agents', { supported: false })
    agents = data.agents
    agentDir = data.dir
    byId('ccAgentOpenBtn').disabled = !data.exists
    byId('ccAgentPath').textContent = `資料夾：${data.dir}`
    render()
  } catch {
    // call() 已經顯示訊息
  }
}

function render() {
  ui.disarmDelete()
  byId('ccAgentEmpty').classList.toggle('hidden', agents.length > 0)
  byId('ccAgentList').replaceChildren(...agents.map(agentRow))
  setTab('agents', { count: agents.length })
}

function agentRow(item) {
  const delBtn = ui.iconButton('trash', '刪除', () => ui.armDelete(delBtn, () => void change(
    api.deleteAgent(ui.home(), item.id), '刪除子代理失敗', `已丟進資源回收筒；${RESTART_NOTE}`
  )))
  return itemRow({
    id: item.id,
    name: item.name,
    sub: item.description,
    enabled: item.enabled,
    onOpen: () => void view(item),
    actions: [ui.iconButton('edit', '編輯', () => void openDialog(item)), delBtn],
    onToggle: (enabled) => change(
      api.setAgentEnabled(ui.home(), item.id, enabled), '切換子代理失敗',
      `${enabled ? '已啟用' : '已停用'} ${item.name}；${RESTART_NOTE}`
    )
  }).row
}

/** @param {Promise<any>} request @param {string} fallback @param {string} note @returns {Promise<boolean>} 有沒有成功 */
async function change(request, fallback, note) {
  try {
    await ui.call(request, fallback)
    await reloadAgents()
    ui.showStatus(note)
    return true
  } catch {
    return false // call() 已經顯示訊息
  }
}

async function view(item) {
  const asked = ui.home()
  try {
    const data = await ui.call(api.readAgent(asked, item.id), '讀取子代理失敗')
    if (asked === ui.home()) ui.showDoc(item.name, data)
  } catch {
    // call() 已經顯示訊息
  }
}

/** @param {{ id: string, name: string }} [item] 不帶＝新增 */
async function openDialog(item) {
  const dialog = byId('ccAgentDialog')
  const asked = ui.home()
  let content = ''
  if (item) {
    try {
      const data = await ui.call(api.readAgent(asked, item.id), '讀取子代理失敗')
      // 只讀到一半的內容存回去會把後面切掉
      if (data.truncated) return ui.showError('檔案太大，請用編輯器改')
      content = data.content
    } catch {
      return // call() 已經顯示訊息
    }
  }
  if (asked !== ui.home() || dialog.open) return
  editingId = item?.id || ''
  dialogHome = asked
  ui.clearDialogMessages(dialog)
  byId('ccAgentDialogTitle').textContent = item ? `編輯 ${item.name}` : '新增子代理'
  byId('ccAgentNameGroup').classList.toggle('hidden', Boolean(item))
  byId('ccAgentDescGroup').classList.toggle('hidden', Boolean(item))
  byId('ccAgentPromptLabel').textContent = item ? '檔案內容' : '它該怎麼做事'
  byId('ccAgentNameInput').value = ''
  byId('ccAgentDescInput').value = ''
  byId('ccAgentPromptInput').value = content
  dialog.showModal()
}

async function save() {
  const text = byId('ccAgentPromptInput').value
  const request = editingId
    ? api.updateAgent(dialogHome, editingId, text)
    : api.createAgent(dialogHome, {
      name: byId('ccAgentNameInput').value,
      description: byId('ccAgentDescInput').value,
      prompt: text
    })
  const button = byId('ccAgentSaveBtn')
  button.disabled = true
  try {
    await ui.call(request, '儲存子代理失敗')
    byId('ccAgentDialog').close()
    await reloadAgents()
    ui.showStatus(`已儲存；${RESTART_NOTE}`)
  } catch {
    // call() 已經顯示訊息
  } finally {
    button.disabled = false
  }
}

/** 綁按鈕，只叫一次 @param {object} tools 頁面共用的小工具 */
export function bindAgents(tools) {
  ui = tools
  byId('ccAddAgentBtn').addEventListener('click', () => void openDialog())
  byId('ccAgentOpenBtn').addEventListener('click', () => ui.openDir(agentDir))
  byId('ccAgentCancelBtn').addEventListener('click', () => byId('ccAgentDialog').close())
  byId('ccAgentSaveBtn').addEventListener('click', () => void save())
}
