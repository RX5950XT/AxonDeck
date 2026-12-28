/**
 * 「模型管理」分頁的 OpenCode 區：看得到、改得動 OpenCode 的供應商、模型開關與預設模型。
 * 設定檔的讀寫與格式都在 main（`ccswitch/opencode-models.js`）；金鑰只送得進去、拿不回來。
 */

import { itemRow } from './cc-tools-view.js'
import { syncCustomSelects } from './custom-select.js'

const api = window.electronAPI.ccswitch
const RESTART_NOTE = '開著的 OpenCode 若沒更新，重開就會生效'

/** 頁面共用的小工具，由 ccswitch-page.js 傳進來 @type {any} */
let ui = null
/** @type {{ path: string, model: string, catalog: boolean, catalogError: string, providers: Array<any> } | null} */
let config = null
/** 正在編輯哪一家；null＝新增 @type {any} */
let editing = null
/** 彈窗裡的模型草稿 @type {Array<{ id: string, name: string, visible: boolean, added?: boolean }>} */
let draft = []
let reloadSeq = 0

const byId = (id) => document.getElementById(id)
const field = (id) => /** @type {HTMLInputElement} */ (byId(id))

export function bindOpenCode(tools) {
  ui = tools
  byId('ocAddBtn').addEventListener('click', () => openDialog(null))
  byId('ocModelSelect').addEventListener('change', () => void change(
    api.setOpenCodeModel(field('ocModelSelect').value), '預設模型已更新'))
  byId('ocModelSearch').addEventListener('input', renderDraft)
  byId('ocShowAllBtn').addEventListener('click', () => setShown(true))
  byId('ocHideAllBtn').addEventListener('click', () => setShown(false))
  byId('ocNewModelBtn').addEventListener('click', addModel)
  byId('ocNewModelInput').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    addModel()
  })
  byId('ocCancelBtn').addEventListener('click', () => dialog().close())
  byId('ocSaveBtn').addEventListener('click', () => void save())
}

/** 先畫設定檔裡的（馬上有），再補 CLI 內建型錄（要一兩秒） */
export async function reloadOpenCode() {
  const seq = ++reloadSeq
  try {
    if (!config) {
      const quick = await ui.call(api.openCodeConfig(false), '讀取 OpenCode 設定失敗')
      if (seq !== reloadSeq) return
      config = quick
      render()
    }
    const full = await ui.call(api.openCodeConfig(true), '讀取 OpenCode 設定失敗')
    if (seq !== reloadSeq) return
    config = full
    render()
  } catch {
    // call() 已經顯示訊息
  }
}

// ===== 清單 =====

function render() {
  ui.disarmDelete()
  byId('ocPath').textContent = config.catalogError || `設定檔：${config.path}`
  byId('ocPath').title = config.path
  const list = [...config.providers].sort((a, b) => Number(b.enabled) - Number(a.enabled))
  byId('ocProviderList').replaceChildren(...list.map(providerRow))
  byId('ocEmpty').classList.toggle('hidden', list.length > 0 || !config.catalog)
  byId('ocLoading').classList.toggle('hidden', config.catalog)
  renderDefaultModel()
}

function providerRow(item) {
  const shown = item.models.filter((model) => model.visible).length
  const hidden = item.models.length - shown
  const parts = [item.enabled ? `${shown} 個模型` : '已關閉', item.enabled && hidden ? `隱藏 ${hidden} 個` : '',
    item.baseUrl.replace(/^https?:\/\//, '')].filter(Boolean)
  const manage = ui.el('button', 'btn btn-secondary btn-sm', '編輯')
  manage.type = 'button'
  manage.setAttribute('aria-label', `編輯 ${item.name}`)
  manage.addEventListener('click', () => openDialog(item))
  const actions = [manage]
  if (item.inConfig) {
    const delBtn = ui.iconButton('trash', `從 OpenCode 移除 ${item.name}`, () => ui.armDelete(delBtn, () => void change(
      api.removeOpenCodeProvider(item.id), `已移除 ${item.name}`)))
    actions.push(delBtn)
  }
  return itemRow({
    id: item.id,
    name: item.name,
    sub: parts.join(' · '),
    hint: `編輯 ${item.name}`,
    enabled: item.enabled,
    onOpen: () => openDialog(item),
    actions,
    onToggle: (enabled) => change(api.setOpenCodeProviderEnabled(item.id, enabled), `${enabled ? '已開啟' : '已關閉'} ${item.name}`)
  }).row
}

function renderDefaultModel() {
  const select = /** @type {HTMLSelectElement} */ (byId('ocModelSelect'))
  const option = (value, label, full = '') => {
    const node = document.createElement('option')
    node.value = value
    node.textContent = label
    if (full) node.dataset.full = full
    return node
  }
  const groups = config.providers.filter((item) => item.enabled).map((item) => {
    const group = document.createElement('optgroup')
    group.label = item.name
    group.append(...item.models.filter((model) => model.visible).map((model) => option(`${item.id}/${model.id}`, model.name, `${model.name} · ${item.name}`)))
    return group
  }).filter((group) => group.children.length)
  select.replaceChildren(option('', '由 OpenCode 決定'), ...groups)
  // 設定檔裡寫的模型現在選不到（型錄還沒載完、供應商關著）也要照實顯示
  if (config.model && ![...select.options].some((item) => item.value === config.model)) select.append(option(config.model, config.model))
  select.value = config.model
  syncCustomSelects()
}

/** @param {Promise<any>} request @param {string} note @returns {Promise<boolean>} 有沒有成功 */
async function change(request, note) {
  reloadSeq++
  try {
    config = await ui.call(request, 'OpenCode 設定沒有寫成功')
    render()
    ui.showStatus(`${note}；${RESTART_NOTE}`)
    void reloadOpenCode()
    return true
  } catch {
    if (config) renderDefaultModel()
    return false // call() 已經顯示訊息
  }
}

// ===== 彈窗 =====

const dialog = () => /** @type {HTMLDialogElement} */ (byId('ocProviderDialog'))

function openDialog(item) {
  editing = item
  draft = item ? item.models.map((model) => ({ ...model })) : []
  ui.clearDialogMessages(dialog())
  byId('ocDialogTitle').textContent = item ? item.name : '新增 OpenCode 供應商'
  field('ocNameInput').value = item?.name || ''
  field('ocUrlInput').value = item?.baseUrl || ''
  field('ocKeyInput').value = ''
  field('ocKeyInput').placeholder = item?.hasKey ? `已儲存${item.keyTail ? `（…${item.keyTail}）` : ''}，留空不變` : ''
  field('ocModelSearch').value = ''
  field('ocNewModelInput').value = ''
  // 型錄內建的沒有網址與金鑰可改
  byId('ocCustomFields').classList.toggle('hidden', Boolean(item && !item.inConfig))
  byId('ocSaveBtn').textContent = item ? '儲存' : '新增'
  renderDraft()
  dialog().showModal()
}

function matches() {
  const words = field('ocModelSearch').value.toLowerCase().split(/\s+/).filter(Boolean)
  return draft.filter((model) => words.every((word) => `${model.id} ${model.name}`.toLowerCase().includes(word)))
}

function renderDraft() {
  const rows = matches()
  byId('ocModelTools').classList.toggle('hidden', draft.length === 0)
  byId('ocModelList').classList.toggle('hidden', draft.length === 0)
  byId('ocModelList').replaceChildren(...rows.map((model) => {
    const row = ui.el('label', 'chat-scan-item')
    const check = /** @type {HTMLInputElement} */ (ui.el('input', ''))
    check.type = 'checkbox'
    check.checked = model.visible
    check.addEventListener('change', () => { model.visible = check.checked; paintCount() })
    const id = ui.el('span', 'chat-scan-id', model.id)
    row.append(check, id)
    if (model.name !== model.id) row.append(ui.el('span', 'oc-model-name', model.name))
    return row
  }))
  paintCount()
}

function paintCount() {
  const shown = draft.filter((model) => model.visible).length
  byId('ocModelCount').textContent = draft.length
    ? `顯示 ${shown} 個，共 ${draft.length} 個。沒勾的不會出現在 OpenCode。`
    : '還沒有模型，在下面輸入模型 ID 加入。'
}

/** 只動搜尋篩出來的那幾個 @param {boolean} visible */
function setShown(visible) {
  for (const model of matches()) model.visible = visible
  renderDraft()
}

function addModel() {
  const input = field('ocNewModelInput')
  const id = input.value.trim()
  if (!id) return
  const old = draft.find((model) => model.id === id)
  if (old) old.visible = true
  else draft = [{ id, name: id, visible: true, added: true }, ...draft]
  input.value = ''
  field('ocModelSearch').value = ''
  renderDraft()
  input.focus()
}

async function save() {
  addModel() // 打了 ID 沒按「加入」就直接儲存，也算數
  const custom = { name: field('ocNameInput').value, baseUrl: field('ocUrlInput').value, apiKey: field('ocKeyInput').value,
    models: draft.map(({ id, visible, added }) => ({ id, visible, added })) }
  // 型錄內建的沒寫在設定檔裡：只送模型，不要多寫名稱
  const req = !editing ? custom
    : editing.inConfig ? { id: editing.id, ...custom } : { id: editing.id, models: custom.models }
  const btn = /** @type {HTMLButtonElement} */ (byId('ocSaveBtn'))
  btn.disabled = true
  try {
    reloadSeq++
    config = await ui.call(api.saveOpenCodeProvider(req), 'OpenCode 設定沒有寫成功')
    dialog().close()
    render()
    ui.showStatus(`${editing ? '已儲存' : '已加入'}；${RESTART_NOTE}`)
    void reloadOpenCode()
  } catch {
    // call() 已經把原因寫在彈窗裡
  } finally {
    btn.disabled = false
  }
}
