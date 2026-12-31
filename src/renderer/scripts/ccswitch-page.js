/**
 * Claude Code 相關畫面（renderer）。原本是 CC Proxy 頁，現在拆在兩個地方、邏輯都留這裡：
 * - AI 設定：專案側欄「AI 設定」開的抽屜，跟用量統計同一塊位置（`refreshCcTools`）
 *   - 模型管理：兩區各自成檔，`cc-claude-source.js`（Claude Code 用官方訂閱還是轉接、三格各接哪顆）、
 *     `cc-opencode.js`（OpenCode 的供應商與模型）
 *   - MCP、子代理、外掛、Skills、規則檔：六家共用一個切換
 * - CLI 版本：設定頁（`refreshVersionsSection`）；AGY 反代在設定頁、用量統計在額度條，都各自有模組。
 * 檔案路徑與 npm 套件名都在 main 的固定表。
 *
 * DOM 全程 `createElement` ＋ `textContent`，零 innerHTML（跟 `markdown.js` 同一條規矩）。
 * 刪除是就地二次確認（跟聊天側欄一樣），不用 `window.confirm`——原生彈窗會擋住整個 App。
 */

import '../styles/ccswitch.css'
import { syncCustomSelects } from './custom-select.js'
import { bindClaudeSource, reloadClaudeSource } from './cc-claude-source.js'
import { bindOpenCode, reloadOpenCode } from './cc-opencode.js'
import { mountMcpCheck, forgetMcpCheck } from './cc-mcp-check.js'
import { bindAgents, reloadAgents } from './cc-agents.js'
import { bindPlugins, reloadPlugins } from './cc-plugins.js'
import { bindLoaded, reloadLoaded } from './cc-loaded.js'
import { activeTab, bindToolsView, clearMessages, icon, itemRow, setTab } from './cc-tools-view.js'
import { askConfirm } from './app-dialog.js'
import { platformWords } from './key-hint.js'
import { renderMarkdown, resolveLinkPath } from './markdown.js'
import { openInFilesPage, cleanIpcError } from './app.js'

const electronAPI = window.electronAPI

/** 二次確認的復原時間 */
const DELETE_ARM_MS = 3000

let bound = false
let modelsBound = false
/** @type {{ mcpTemplates: Array<object> } | null} */
let catalog = null
/** @type {Array<object>} */
let mcpServers = []
/** @type {string} MCP 與 Skills 分頁目前在看哪一家（六家共用一個切換） */
let home = 'claude'
/** @type {Array<object>} 有 MCP 設定檔的那幾家（.agents 共用資料夾沒有） */
let mcpHomeList = []
/** @type {Array<object>} */
let versions = []
/** @type {Array<object>} */
let skillList = []
/** @type {string} 目前這家的 skills 資料夾（「開資料夾」用） */
let skillDir = ''
/** @type {string} 正在看的那個 skill／子代理的資料夾 */
let viewedSkillDir = ''
/** @type {Array<object>} */
let skillHomeList = []
/** @type {Array<object>} */
let memFiles = []
/** 舊版放哪個資料夾 */
let backupDir = ''
/** @type {string} 目前在編哪個記憶檔 */
let memFile = ''
/** @type {string} 載入時的內容（判斷有沒有改過） */
let memLoaded = ''
/** @type {string} 編輯框裡的內容是從哪一家的哪個檔讀來的（`家/檔名`） */
let memLoadedFrom = ''
/** 目前正在編輯哪一筆（空字串＝新增） */
let editingMcpId = ''
/** @type {{ btn: HTMLElement, title: string, timer: number } | null} */
let armed = null

// ===== 共用小工具 =====

/**
 * 走一次 IPC。main 回的是 `{ ok, data }`／`{ ok, error }`，錯誤訊息已經過白名單。
 * @template T
 * @param {Promise<{ ok: boolean, data?: T, error?: { message: string } }>} promise
 * @param {string} fallback
 * @returns {Promise<T>}
 */
async function call(promise, fallback) {
  const result = await promise
  if (!result?.ok) {
    const message = result?.error?.message || fallback
    showError(message)
    throw new Error(message)
  }
  hideError()
  return result.data
}

/**
 * 彈窗開著時訊息寫進彈窗裡：畫面上那行被 backdrop 蓋住，看起來像按了沒反應。
 * 沒有彈窗就寫進 AI 設定頁那一行。
 * @param {string} cls 彈窗裡那行的 class
 * @param {string} pageCls 畫面上那行的 class
 */
function messageTarget(cls, pageCls) {
  const pageEls = [...document.querySelectorAll(`.${pageCls}`)]
  return document.querySelector(`dialog[open] .${cls}`)
    || pageEls.find((node) => node.parentElement?.checkVisibility()) || pageEls[0] || null
}

function showError(message) {
  const el = messageTarget('cc-dialog-error', 'cc-page-error')
  if (!el) return
  el.textContent = message
  el.classList.remove('hidden')
}

function hideError() {
  document.querySelectorAll('.cc-page-error, .cc-dialog-error').forEach((el) => el.classList.add('hidden'))
}

/** 開彈窗時清掉上一次留在彈窗裡的訊息 @param {HTMLElement} dialog */
function clearDialogMessages(dialog) {
  dialog.querySelectorAll('.cc-dialog-error, .cc-dialog-status').forEach((el) => {
    el.textContent = ''
    el.classList.add('hidden')
  })
}

/** @param {string} message */
function showStatus(message) {
  const el = messageTarget('cc-dialog-status', 'cc-page-status')
  if (!el) return
  el.textContent = message
  el.classList.toggle('hidden', !message)
}

/**
 * @param {string} tag
 * @param {string} className
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/**
 * 就地二次確認：第一次按變成待確認，3 秒內再按一次才真的執行。
 * @param {HTMLButtonElement} btn
 * @param {() => void} onConfirm
 */
function armDelete(btn, onConfirm) {
  if (armed?.btn === btn) {
    disarmDelete()
    onConfirm()
    return
  }
  disarmDelete()
  const title = btn.title
  btn.classList.add('is-armed')
  btn.textContent = '確定？'
  btn.title = '再按一次確認刪除'
  armed = { btn, title, timer: window.setTimeout(disarmDelete, DELETE_ARM_MS) }
}

/** 重畫清單前一定要先呼叫，否則計時器會對著已經不存在的節點跑 */
function disarmDelete() {
  if (!armed) return
  window.clearTimeout(armed.timer)
  armed.btn.classList.remove('is-armed')
  armed.btn.replaceChildren(icon('trash'))
  armed.btn.title = armed.title
  armed = null
}

/**
 * @param {'trash' | 'edit'} name
 * @param {string} title
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
function iconButton(name, title, onClick) {
  const btn = /** @type {HTMLButtonElement} */ (el('button', 'cc-icon-btn'))
  btn.append(icon(name))
  btn.type = 'button'
  btn.title = title
  btn.setAttribute('aria-label', title)
  btn.addEventListener('click', onClick)
  return btn
}

// ===== MCP（五家） =====

async function reloadMcp() {
  try {
    if (!mcpHomeList.length) mcpHomeList = await call(electronAPI.ccswitch.mcpHomes(), '讀取 MCP 家目錄失敗')
    // .agents 只是共用 skills 資料夾，沒有 MCP 設定檔：整塊 MCP 收起來
    const supported = mcpHomeList.some((row) => row.id === home)
    if (!supported) return setTab('mcp', { supported })
    const asked = home
    const data = await call(electronAPI.ccswitch.listMcp(asked), '讀取 MCP 清單失敗')
    if (asked !== home) return // 等待期間已切到別家，這份作廢
    mcpServers = Array.isArray(data?.servers) ? data.servers : []
    const pathEl = document.getElementById('ccMcpPath')
    if (pathEl) pathEl.textContent = `設定檔：${data?.path || ''}`
    renderMcp()
  } catch {
    // call() 已經顯示訊息
  }
}

function renderMcp() {
  disarmDelete()
  document.getElementById('ccMcpEmpty').classList.toggle('hidden', mcpServers.length > 0)
  document.getElementById('ccMcpList').replaceChildren(...mcpServers.map(mcpRow))
  setTab('mcp', { count: mcpServers.length })
}

function mcpRow(item) {
  const spec = item.spec || {}
  const delBtn = iconButton('trash', '刪除', () => armDelete(delBtn, () => void deleteMcp(item.id)))
  const { row, main, actions } = itemRow({
    id: item.id,
    name: item.id,
    badges: [spec.type || 'stdio'],
    sub: spec.url || [spec.command, ...(Array.isArray(spec.args) ? spec.args : [])].join(' '),
    enabled: item.enabled,
    actions: [iconButton('edit', '編輯', () => openMcpDialog(item.id)), delBtn],
    onToggle: (enabled) => toggleMcp(item.id, enabled)
  })
  mountMcpCheck(main, actions, home, item.id)
  return row
}

/** 各家 CLI 只在啟動時讀一次 MCP 設定（跟切供應商同一句提醒） */
const MCP_RESTART_NOTE = '已寫入設定檔；各家 CLI 只在啟動時讀一次，重開才會載入'

/** @param {string} id @param {boolean} enabled @returns {Promise<boolean>} 有沒有成功 */
async function toggleMcp(id, enabled) {
  try {
    await call(electronAPI.ccswitch.toggleMcp(home, id, enabled), '切換 MCP 狀態失敗')
    forgetMcpCheck(home, id)
    await reloadMcp()
    showStatus(MCP_RESTART_NOTE)
    return true
  } catch {
    return false // call() 已經顯示訊息
  }
}

/**
 * @param {string} id
 */
async function deleteMcp(id) {
  try {
    await call(electronAPI.ccswitch.deleteMcp(home, id), '刪除 MCP 伺服器失敗')
    forgetMcpCheck(home, id)
    await reloadMcp()
    showStatus(MCP_RESTART_NOTE)
  } catch {
    // call() 已經顯示訊息
  }
}

/**
 * @param {string} [id] 空＝新增
 */
function openMcpDialog(id = '') {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccMcpDialog'))
  if (!dialog || !catalog) return
  editingMcpId = id
  clearDialogMessages(dialog)
  const specHint = document.getElementById('ccMcpSpecHint')
  if (specHint) {
    specHint.textContent = `stdio 要有 command；http／sse 要有 url。${/Windows/.test(navigator.userAgent) ? 'npx／node 會自動包成 cmd /c。' : ''}`
  }
  const item = id ? mcpServers.find((entry) => entry.id === id) : null
  const templateGroup = document.getElementById('ccMcpTemplateGroup')
  const templateSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccMcpTemplate'))
  const idInput = /** @type {HTMLInputElement} */ (document.getElementById('ccMcpIdInput'))
  const specInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMcpSpecInput'))

  document.getElementById('ccMcpDialogTitle').textContent = item ? '編輯 MCP 伺服器' : '新增 MCP 伺服器'
  templateGroup?.classList.toggle('hidden', Boolean(item))
  if (!item) {
    templateSelect.replaceChildren()
    const blank = document.createElement('option')
    blank.value = ''
    blank.textContent = '自己填'
    templateSelect.append(blank)
    for (const template of catalog.mcpTemplates || []) {
      const option = document.createElement('option')
      option.value = template.id
      option.textContent = template.label
      templateSelect.append(option)
    }
    templateSelect.value = ''
  }

  idInput.value = item?.id || ''
  idInput.readOnly = Boolean(item)
  specInput.value = item ? JSON.stringify(item.spec, null, 2) : '{\n  "type": "stdio",\n  "command": "npx",\n  "args": ["-y", ""]\n}'
  dialog.showModal()
  syncCustomSelects()
}

/** 選了範本就把名稱與定義填進去（使用者還可以改） */
function applyMcpTemplate() {
  const templateSelect = /** @type {HTMLSelectElement} */ (document.getElementById('ccMcpTemplate'))
  const template = (catalog?.mcpTemplates || []).find((entry) => entry.id === templateSelect.value)
  if (!template) return
  // 兩行都要先接成變數：`(expr).value = x` 後面接一行以 `(` 開頭的敘述，
  // ASI 會把它當成上一行的函式呼叫（`template.id(...)`），實際踩過
  const idInput = /** @type {HTMLInputElement} */ (document.getElementById('ccMcpIdInput'))
  const specInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMcpSpecInput'))
  idInput.value = template.id
  specInput.value = JSON.stringify(template.spec, null, 2)
}

async function saveMcp() {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccMcpDialog'))
  const id = /** @type {HTMLInputElement} */ (document.getElementById('ccMcpIdInput')).value
  const raw = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMcpSpecInput')).value
  const hint = document.getElementById('ccMcpSpecHint')

  let spec
  try {
    spec = JSON.parse(raw)
  } catch {
    if (hint) hint.textContent = '這段不是合法 JSON，請檢查括號與逗號。'
    return
  }

  // 新增用到既有名稱＝main 會整台覆蓋（env 裡的金鑰一起沒了），先擋下來
  if (!editingMcpId && mcpServers.some((entry) => entry.id === id.trim())) {
    if (hint) hint.textContent = `已經有「${id.trim()}」了，換個名稱，或按那一台的「編輯」。`
    return
  }
  const previous = editingMcpId ? mcpServers.find((entry) => entry.id === editingMcpId) : null
  try {
    await call(
      electronAPI.ccswitch.saveMcp(home, id, spec, previous ? previous.enabled : true),
      '儲存 MCP 伺服器失敗'
    )
    forgetMcpCheck(home, id.trim())
    dialog.close()
    await reloadMcp()
    showStatus(MCP_RESTART_NOTE)
  } catch {
    // call() 已經顯示訊息
  }
}

// ===== Skills 與全域記憶 =====

function renderHomes() {
  const box = document.getElementById('ccHomes')
  if (!box) return
  box.replaceChildren()
  for (const row of skillHomeList) {
    const btn = /** @type {HTMLButtonElement} */ (
      el('button', 'cc-home-btn' + (row.id === home ? ' is-active' : ''), row.label)
    )
    btn.type = 'button'
    btn.dataset.home = row.id
    btn.setAttribute('aria-pressed', String(row.id === home))
    btn.addEventListener('click', async () => {
      if (home === row.id || !await leaveMemoryEdit()) return
      home = row.id
      clearMessages()
      // 新的那家讀進來之前先鎖住：這時按儲存會把上一家的內容寫進這一家
      lockMemoryEdit()
      renderHomes()
      void reloadTools()
    })
    box.append(btn)
  }
}

function reloadTools() {
  return Promise.all([reloadMcp(), reloadAgents(), reloadPlugins(), reloadSkillsPage(), reloadLoaded()])
}

async function reloadSkillsPage() {
  try {
    if (!skillHomeList.length) {
      skillHomeList = await call(electronAPI.ccswitch.skillHomes(), '讀取家目錄失敗')
      if (!skillHomeList.some((row) => row.id === home)) home = 'claude'
      renderHomes()
    }
    if (!backupDir) backupDir = await call(electronAPI.ccswitch.memoryBackupDir(), '找不到備份資料夾')
    const asked = home
    const [skills, files] = await Promise.all([
      call(electronAPI.ccswitch.listSkills(asked), '讀取 skills 失敗'),
      call(electronAPI.ccswitch.memoryFiles(asked), '讀取記憶檔清單失敗')
    ])
    if (asked !== home) return // 等待期間已切到別家，這份作廢
    skillList = Array.isArray(skills?.skills) ? skills.skills : []
    skillDir = typeof skills?.dir === 'string' ? skills.dir : ''
    const pathEl = document.getElementById('ccSkillPath')
    if (pathEl) {
      const shared = Array.isArray(skills?.sharedWith) && skills.sharedWith.length
        ? `（跟 ${skills.sharedWith.join('、')} 共用同一份）`
        : ''
      pathEl.textContent = `資料夾：${skillDir}${shared}`
    }
    renderSkills()
    memFiles = Array.isArray(files) ? files : []
    // 沒有記憶檔的家（.agents 共用）整塊記憶面板藏起來，只留 Skills
    setTab('memory', { supported: memFiles.length > 0 })
    // 目前編的那個還在就留在那一檔，不在（切家）才跳第一檔
    if (!memFiles.some((row) => row.file === memFile)) memFile = memFiles[0]?.file || ''
    renderMemoryFiles()
    // 同一個檔改到一半就別重讀：開關一個 skill 也會走到這裡，重讀會蓋掉還沒存的字
    if (memLoadedFrom !== `${home}/${memFile}` || !memoryDirty()) await loadMemoryEdit()
  } catch {
    // call() 已經顯示訊息
  }
}

function renderSkills() {
  disarmDelete()
  const empty = document.getElementById('ccSkillEmpty')
  empty.classList.toggle('hidden', skillList.length > 0)
  empty.textContent = home === 'agents' ? '還沒有 Skills' : '沒有它專用的 Skills'
  document.getElementById('ccSkillList').replaceChildren(...skillList.map(skillRow))
  setTab('skills', { count: skillList.length })
}

function skillRow(item) {
  let title = platformWords('刪除（丟進資源回收筒）')
  if (item.linked) title = '只從這裡拿掉，共用的那一份會留著'
  else if (home === 'agents') title = '刪除（所有用這份共用的 AI 都會一起沒有）'
  const delBtn = iconButton('trash', title, () => armDelete(delBtn, () => void deleteSkill(item)))
  return itemRow({
    id: item.id,
    name: item.name,
    sub: item.description,
    enabled: item.enabled,
    onOpen: () => void openSkill(item),
    actions: [delBtn],
    onToggle: (enabled) => toggleSkill(item.id, enabled)
  }).row
}

/** @param {{ id: string, name: string, enabled: boolean }} item */
async function deleteSkill(item) {
  try {
    const data = await call(electronAPI.ccswitch.deleteSkill(home, item.id, item.enabled), '刪除 skill 失敗')
    await reloadSkillsPage()
    void reloadLoaded(['skills'])
    showStatus(data.linked
      ? `已從這裡拿掉 ${item.name}，共用的那一份還在；CLI 重開才會生效`
      : `${item.name} 已丟進資源回收筒；CLI 重開才會生效`)
  } catch {
    // call() 已經顯示訊息
  }
}

/** @param {{ id: string, name: string }} item */
async function openSkill(item) {
  const asked = home
  try {
    const data = await call(electronAPI.ccswitch.readSkill(asked, item.id), '讀取 skill 失敗')
    if (asked === home) showDoc(item.name, data)
  } catch {
    // call() 已經顯示訊息
  }
}

/**
 * 唯讀彈窗：Skills 與子代理共用。Codex 的子代理是 TOML，照原文顯示。
 * @param {string} name
 * @param {{ dir: string, path: string, content: string, truncated: boolean }} data
 */
function showDoc(name, data) {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('ccSkillDialog'))
  if (dialog.open) return
  viewedSkillDir = data.dir
  document.getElementById('ccSkillDialogOpenBtn').classList.toggle('hidden', !data.dir)
  document.getElementById('ccSkillDialogTitle').textContent = name
  document.getElementById('ccSkillDialogPath').textContent = data.path
  const body = document.getElementById('ccSkillDialogBody')
  if (/\.toml(\.disabled)?$/.test(data.path)) {
    const pre = el('pre', '')
    pre.append(el('code', '', data.content))
    const box = el('div', '')
    box.append(pre)
    body.replaceChildren(box)
  } else {
    body.replaceChildren(renderMarkdown(data.content, 0, '', { html: true, openLink: openSkillLink }))
  }
  if (data.truncated) body.append(el('p', 'cc-view-note', '檔案太大，只顯示前面一段'))
  dialog.showModal()
  body.scrollTop = 0
}

/** 關掉彈窗，到檔案頁看這個 skill 的資料夾或其中一個檔 @param {string} full @param {'file' | 'dir'} kind */
function leaveSkillTo(full, kind) {
  /** @type {HTMLDialogElement} */ (document.getElementById('ccSkillDialog')).close()
  void openInFilesPage(full, kind).catch((error) => showError(cleanIpcError(error)))
}

/** @param {string} link SKILL.md 裡的相對路徑連結 */
function openSkillLink(link) {
  const target = resolveLinkPath('SKILL.md', link)
  if (target) leaveSkillTo(`${viewedSkillDir}/${target.path}`, target.dir ? 'dir' : 'file')
}

/**
 * @param {string} id 資料夾名稱
 * @param {boolean} enabled
 * @returns {Promise<boolean>} 有沒有成功
 */
async function toggleSkill(id, enabled) {
  try {
    await call(electronAPI.ccswitch.setSkillEnabled(home, id, enabled), '切換 skill 失敗')
    await reloadSkillsPage()
    void reloadLoaded(['skills'])
    showStatus(enabled ? '已啟用；CLI 重開才會載入' : '已搬到 .disabled；CLI 重開後就不會載入')
    return true
  } catch {
    return false // call() 已經顯示訊息
  }
}

function renderMemoryFiles() {
  const box = document.getElementById('ccMemoryFiles')
  if (!box) return
  box.replaceChildren()
  for (const row of memFiles) {
    const btn = /** @type {HTMLButtonElement} */ (
      el('button', 'cc-home-btn' + (row.file === memFile ? ' is-active' : ''),
        row.exists ? row.file : `${row.file}（還沒建）`)
    )
    btn.type = 'button'
    btn.setAttribute('aria-pressed', String(row.file === memFile))
    btn.addEventListener('click', async () => {
      if (memFile === row.file || !await leaveMemoryEdit()) return
      memFile = row.file
      renderMemoryFiles()
      void loadMemoryEdit()
    })
    box.append(btn)
  }
}

/** @returns {boolean} */
function memoryDirty() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  return Boolean(edit && !edit.disabled && edit.value !== memLoaded)
}

/** 換檔或換一家會丟掉還沒存的字，先問 @returns {Promise<boolean>} 可不可以離開 */
async function leaveMemoryEdit() {
  if (!memoryDirty()) return true
  return askConfirm(`${memFile} 改了還沒存，要捨棄嗎？`, { confirmText: '捨棄', danger: true })
}

function lockMemoryEdit() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  if (edit) edit.disabled = true
}

async function loadMemoryEdit() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  if (!edit) return
  if (!memFile) {
    edit.value = ''
    edit.disabled = true
    memLoaded = ''
    memLoadedFrom = ''
    syncMemoryHint()
    return
  }
  const file = memFile
  const asked = home
  edit.disabled = true
  try {
    const data = await call(electronAPI.ccswitch.readMemory(asked, file), '讀取記憶檔失敗')
    // 等待期間點了別的檔或別家：這份內容不能掛到新檔名底下（存檔會把 A 寫進 B）
    if (memFile !== file || home !== asked) return
    memLoaded = typeof data?.content === 'string' ? data.content : ''
    memLoadedFrom = `${asked}/${file}`
    edit.value = memLoaded
    edit.disabled = false
  } catch {
    if (memFile !== file || home !== asked) return
    memLoadedFrom = ''
    // 讀不到就不給編輯：空白內容一按儲存就會把真的記憶檔清空
    memLoaded = ''
    edit.value = ''
    edit.disabled = true
  }
  syncMemoryHint()
}

function syncMemoryHint() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  const hint = document.getElementById('ccMemoryHint')
  const save = /** @type {HTMLButtonElement|null} */ (document.getElementById('ccMemorySaveBtn'))
  const dirty = edit && edit.value !== memLoaded
  if (save) {
    save.classList.toggle('btn-primary', Boolean(dirty))
    save.classList.toggle('btn-secondary', !dirty)
  }
  document.querySelector('.cc-tab[data-tab="memory"]')?.classList.toggle('is-dirty', Boolean(dirty))
  document.getElementById('ccMemorySyncBtn')?.classList.toggle('hidden', !memFile.endsWith('.md'))
  if (hint) hint.textContent = `${dirty ? '還沒存。' : ''}存檔前會先備份，每個檔留最近 3 份舊版${backupDir ? `，放在 ${backupDir}` : ''}`
}

async function saveMemory() {
  const edit = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('ccMemoryEdit'))
  if (!edit || !memFile || edit.disabled) return
  try {
    const asked = home
    const file = memFile
    const content = edit.value
    await call(electronAPI.ccswitch.writeMemory(asked, file, content), '儲存記憶檔失敗')
    if (memLoadedFrom === `${asked}/${file}`) memLoaded = content
    syncMemoryHint()
    showStatus(`已儲存 ${file}（舊版已備份）`)
    const files = await call(electronAPI.ccswitch.memoryFiles(asked), '讀取記憶檔清單失敗')
    if (home !== asked) return
    memFiles = Array.isArray(files) ? files : []
    renderMemoryFiles()
  } catch {
    // call() 已經顯示訊息
  }
}

/** 存目前這份規則檔，並整份寫到其他 AI */
async function syncRules() {
  const edit = /** @type {HTMLTextAreaElement} */ (document.getElementById('ccMemoryEdit'))
  const button = /** @type {HTMLButtonElement} */ (document.getElementById('ccMemorySyncBtn'))
  if (!memFile || edit.disabled || button.disabled) return
  const asked = home
  const file = memFile
  const content = edit.value
  button.disabled = true
  try {
    const data = await call(electronAPI.ccswitch.syncRules(asked, file, content), '同步失敗')
    if (memLoadedFrom === `${asked}/${file}`) memLoaded = content
    syncMemoryHint()
    const parts = [
      data.synced.length && `已同步到 ${data.synced.join('、')}（舊版已備份）`,
      data.same.length && `本來就一樣：${data.same.join('、')}`,
      data.missing.length && `沒有安裝，跳過：${data.missing.join('、')}`
    ].filter(Boolean)
    showStatus(parts.join('；'))
    if (data.failed.length) showError(`寫不進 ${data.failed.join('、')}，這幾家沒有同步`)
  } catch {
    // call() 已經顯示訊息
  } finally {
    button.disabled = false
  }
}

/** 在檔案頁開新分頁進這家的 skills 資料夾 */
function openSkillDir() {
  openDir(skillDir)
}

/** @param {string} dir */
function openDir(dir) {
  if (!dir) return
  void openInFilesPage(dir, 'dir').catch((error) => showStatus(cleanIpcError(error), { page: true }))
}

/** 在檔案頁開新分頁進目前記憶檔那一層並選起來 */
function openMemoryDir() {
  const row = memFiles.find((item) => item.file === memFile) || memFiles[0]
  if (!row?.path) return
  void openInFilesPage(row.path, 'file').catch((error) => showStatus(cleanIpcError(error), { page: true }))
}

// ===== CLI 版本 =====
// 面板搬去設定頁了，這裡只留邏輯給設定頁呼叫（`refreshVersionsSection`）。

async function reloadVersions() {
  if (reloadVersions.pending) return reloadVersions.pending
  // Linux 不會用 sudo 代裝 Node.js／curl（Windows 用 winget 自動補）：說明改成實際行為
  const hint = document.getElementById('ccCliInstallHint')
  const ua = typeof navigator === 'undefined' ? '' : String(navigator.userAgent || '')
  if (hint && /Linux/.test(ua) && !/Windows/.test(ua)) {
    hint.textContent = '安裝與更新會在背景執行，裝在你的家目錄（~/.local 等），不會用 sudo；缺少 curl 或 Node.js／npm 時會提示用發行版套件管理員安裝。'
  }
  const list = document.getElementById('ccVersionList')
  if (list && !versions.length) {
    list.replaceChildren(el('p', 'cc-empty', '檢查中…'))
  }
  // 每支 CLI 跑 --version 加查 npm，要好幾秒：按鈕要看得出在跑，也免得連按開一堆子程序
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('ccCheckVersionBtn'))
  const label = btn?.textContent || '重新檢查'
  if (btn) {
    btn.disabled = true
    btn.textContent = '檢查中…'
  }
  try {
    reloadVersions.pending = call(electronAPI.ccswitch.checkVersions(), '檢查 CLI 版本失敗')
    versions = await reloadVersions.pending
    renderVersions()
  } catch {
    // call() 已經顯示訊息
  } finally {
    reloadVersions.pending = null
    if (btn) {
      btn.disabled = false
      btn.textContent = label
    }
  }
}

function renderVersions() {
  const list = document.getElementById('ccVersionList')
  if (!list) return
  list.replaceChildren()

  for (const tool of versions) {
    const row = el('div', 'cc-row')
    row.setAttribute('role', 'listitem')
    row.dataset.tool = tool.key

    const main = el('div', 'cc-row-main')
    const title = el('div', 'cc-row-title')
    title.append(el('span', 'cc-row-name', tool.label))
    if (!tool.installed) title.append(el('span', 'cc-badge is-warn', '未安裝'))
    else if (tool.outdated) title.append(el('span', 'cc-badge is-warn', '有新版'))
    else if (tool.latest) title.append(el('span', 'cc-badge', '已是最新'))
    main.append(title)

    const bits = []
    if (!tool.installed) bits.push('尚未安裝')
    else {
      bits.push(`本機 ${tool.local}`)
    }
    if (tool.latest) bits.push(`最新 ${tool.latest}`)
    else bits.push('暫時查不到最新版')
    if (tool.task?.message) bits.push(tool.task.message)
    if (tool.task?.summary) bits.push(tool.task.summary)
    main.append(el('div', 'cc-row-sub', bits.join(' · ')))
    row.append(main)

    const actions = el('div', 'cc-row-actions')
    {
      const busy = tool.task?.phase === 'running'
      const label = busy ? tool.task.message || '執行中…' : tool.installed ? '更新' : '安裝'
      const btn = /** @type {HTMLButtonElement} */ (
        el('button', 'btn btn-sm ' + (tool.outdated || !tool.installed ? 'btn-primary' : 'btn-secondary'), label)
      )
      btn.type = 'button'
      btn.disabled = busy
      row.setAttribute('aria-busy', String(busy))
      btn.setAttribute('aria-label', `${tool.label}：${label}`)
      btn.addEventListener('click', () => void runUpdate(tool))
      actions.append(btn)
    }
    row.append(actions)
    list.append(row)
  }
}

/**
 * 安裝／更新在 main 背景執行，這裡只傳工具 key 並顯示狀態。
 * @param {{ key: string, label: string }} tool
 */
async function runUpdate(tool) {
  if (versions.find(item => item.key === tool.key)?.task?.phase === 'running') return
  const setTask = (task) => {
    versions = versions.map(item => item.key === tool.key ? { ...item, task } : item)
    renderVersions()
  }
  setTask({ phase: 'running', message: tool.installed ? '更新中…' : '安裝中…' })
  let polling = false
  let finished = false
  const timer = window.setInterval(async () => {
    if (polling) return
    polling = true
    try {
      const result = await electronAPI.ccswitch.cliTaskStatus(tool.key)
      if (!finished && result.ok && result.data.phase === 'running') setTask(result.data)
    } catch { /* 完成結果仍由 runCliTask 回傳 */ }
    finally { polling = false }
  }, 1000)
  try {
    setTask(await call(electronAPI.ccswitch.runCliTask(tool.key), '安裝或更新失敗'))
  } catch {
    setTask({ phase: 'failed', message: '安裝或更新失敗' })
  } finally {
    finished = true
    window.clearInterval(timer)
    await reloadVersions.pending?.catch(() => {})
    await reloadVersions()
  }
}

// ===== 生命週期 =====

const tools = { home: () => home, call, el, iconButton, armDelete, disarmDelete, showStatus, showError, clearDialogMessages, showDoc, openDir, reloadLoaded }

let versionsBound = false

function bindOnce() {
  if (bound) return
  bound = true

  document.getElementById('ccAddMcpBtn')?.addEventListener('click', () => openMcpDialog())
  document.getElementById('ccMcpTemplate')?.addEventListener('change', applyMcpTemplate)
  document.getElementById('ccMcpCancelBtn')?.addEventListener('click', () => {
    /** @type {HTMLDialogElement} */ (document.getElementById('ccMcpDialog')).close()
  })
  document.getElementById('ccMcpSaveBtn')?.addEventListener('click', () => void saveMcp())

  bindToolsView((tab) => { if (tab === 'models') void reloadModels() })
  bindLoaded(tools)
  bindAgents(tools)
  bindPlugins(tools)

  document.getElementById('ccMemoryBackupBtn')?.addEventListener('click', () => openDir(backupDir))
  document.getElementById('ccMemorySyncBtn')?.addEventListener('click', () => void syncRules())
  document.getElementById('ccMemorySaveBtn')?.addEventListener('click', () => void saveMemory())
  document.getElementById('ccMemoryEdit')?.addEventListener('input', syncMemoryHint)
  document.getElementById('ccMemoryOpenBtn')?.addEventListener('click', openMemoryDir)
  document.getElementById('ccSkillOpenBtn')?.addEventListener('click', openSkillDir)
  document.getElementById('ccSkillDialogOpenBtn')?.addEventListener('click', () => leaveSkillTo(viewedSkillDir, 'dir'))
  document.getElementById('ccSkillDialogCloseBtn')?.addEventListener('click', () => {
    /** @type {HTMLDialogElement} */ (document.getElementById('ccSkillDialog')).close()
  })
}

/** 設定頁的 CLI 區用：面板搬過去了，邏輯留在這裡 */
export function refreshVersionsSection() {
  // 設定頁沒有「AI 設定」那些元件，叫 bindOnce 會出錯，清單就不會開始查
  if (!versionsBound) {
    versionsBound = true
    document.getElementById('ccCheckVersionBtn')?.addEventListener('click', () => void reloadVersions())
  }
  if (!versions.length) void reloadVersions()
}

async function loadCatalog() {
  if (!catalog) catalog = await call(electronAPI.ccswitch.catalog(), '讀取 MCP 範本失敗')
}

/** Claude Code 目前用官方訂閱還是模型轉接：模型管理那頁靠這份畫，切帳號、改供應商後也會叫 */
export async function refreshModelSource() {
  // 這些元件只在聊天那個視窗才有，不能跟 CLI 版本共用 bindOnce
  if (!modelsBound) {
    modelsBound = true
    bindClaudeSource(tools)
    bindOpenCode(tools)
    // 設定頁加了供應商或模型，這裡的選單跟著換
    document.addEventListener('settings-changed', () => void refreshModelSource())
  }
  try {
    await reloadClaudeSource()
  } catch {
    // call() 已經顯示訊息
  }
}

/** 模型管理分頁：OpenCode 要問 CLI（一兩秒），切到這頁才讀 */
async function reloadModels() {
  await refreshModelSource()
  await reloadOpenCode()
}

/** AI 設定每次打開都重讀（CLI 自己也會改這些檔） */
export function refreshCcTools() {
  bindOnce()
  if (activeTab() === 'models') void reloadModels()
  void (async () => {
    try {
      // 新增 MCP 的範本在 catalog 裡
      await loadCatalog()
      await reloadTools()
    } catch {
      // call() 已經顯示訊息
    }
  })()
}
