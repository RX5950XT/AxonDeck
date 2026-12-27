import { adminCopy, setAdminCopy } from './terminal-admin-copy.js'
import { electronAPI, showToast, setChatPaneMode, setSidebarMode, openInFilesPage } from './app.js'
import { createListReorder } from './list-reorder.js'
import { mergeVisibleOrder } from './usage-reorder.js'
import { createProjectFolders } from './ws-project-folders.js'
import { createProjectSessions } from './ws-project-sessions.js'
import { askConfirm, showAlert, deleteOrExplain } from './app-dialog.js'
import { terminalStatuses } from './ws-terminal-status.js'
import { terminalTabTitle } from './term-title.js'
import { toolIcon, stateIconName, terminalStateIcon } from './ws-tool-icons.js'
import {
  initWsTabs,
  openEditorTab,
  openDiffTab,
  openBrowserTab,
  openAiSessionTab,
  setActiveProject,
  forgetProjectBrowsers,
  newTerminalWithCommand,
  newShellTerminal,
  newPresetTerminal,
  closeActiveTab,
  cycleTab,
  retargetTabs,
  openReviewTab,
  openTreeDiffTab,
  openCommitTab,
  isTerminalRunnable,
  isDirectRunnable,
  runInTerminal,
  openWithSystem
} from './ws-tabs.js'
import { showMenu } from './ws-menu.js'
// 拖放游標：原生拖放（startDrag）的來源沒宣告 move 時要退回 copy，否則 drop 整個不發生
import { setDropEffect } from './explorer-dnd.js'
import { editInline, isInlineEditing, cancelInlineEdit } from './inline-edit.js'
import { gitStatusShared, invalidateGitStatus } from './ws-git-status.js'
import { openQuickOpen, isOpen as isQuickOpenOpen } from './ws-quickopen.js'
import { createWorktreeFlow } from './ws-worktree-flow.js'
import { createWorktreeList, treeLabel } from './ws-worktree-list.js'
import { createWorkspaceCommands, workspaceCommandItems } from './ws-commands.js'

/**
 * 專案工作區：左側欄的「專案」清單（每列可展開 AI 記錄）＋ 右側欄的面板（檔案總管／Git）。
 *
 * 一個專案就是本機的一個資料夾（`workspaces.json`）。**沒有 git worktree**——
 * Orca 的核心是 worktree，但那要連帶處理分支、清理、每個 worktree 各一組分頁，
 * 量級完全不同；先做「資料夾」，真的不夠用再說。
 *
 * 這裡從頭到尾只送 `projectId` 與專案內的相對路徑，絕對路徑全部在 main
 * （`src/main/workspace/files.js` 的 `resolveIn` 會擋掉爬出專案範圍的寫法）。
 */

let initialized = false

/** @type {Array<{ id: string, name: string, path: string, missing: boolean }>} */
let projects = []
let currentId = ''
/** 專案切換世代；舊請求回來時不能再改目前畫面 */
let projectSeq = 0
/** 右側欄現在顯示哪一個面板 */
let panel = 'files'
/** 檔案樹上展開了哪些資料夾（相對路徑） */
let expanded = new Set()
/** 檔案樹上被選起來的相對路徑（可以多選）。空集合＝沒選任何東西 */
let selected = new Set()
/** Shift 範圍選取的起點（上一次「單純點一下」的那一列） */
let anchorRel = ''
/** 複製多筆路徑時的換行（Windows 的剪貼簿吃 CRLF） */
const NEWLINE = String.fromCharCode(13, 10)
/** 正在拖曳的那幾筆相對路徑 */
let dragging = []
/** 正在拖的那些項目的絕對路徑（小寫）：drop 回來時用來分辨是不是自己拖的 */
let draggingAbs = new Set()
/** 檔案面板現在是「檔案樹」還是「搜尋」 */
let filesView = 'tree'
/** 右側檔案面板放大鏡：'name' 檔名（預設）／'content' 內容 */
let searchMode = 'name'
/** 一次最多列幾筆（跟 main `search.js` 的 MAX_HITS 對齊，兩邊一起改） */
const SEARCH_MAX_HITS = 200
/** 搜尋輸入的節流計時器（打字時不要每個鍵都去掃一次磁碟） */
let searchTimer = 0
/** 搜尋的世代編號：慢回來的舊結果不可以蓋掉新的 */
let searchSeq = 0
/** 檔案樹的世代編號：重新整理後舊的遞迴結果不可以蓋掉新的 */
let treeSeq = 0
/** 檔案樹目前的 Git 狀態；key 是專案內相對路徑 */
let treeGitFiles = new Map()
/** 檔案樹目前各資料夾底下的變更檔案 */
let treeGitDirs = new Map()
/** 樹上現在畫的是哪個專案（換專案才需要先清空，同專案重畫留著舊樹避免閃爍） */
let treeProjectId = ''
/** 編輯器現在開著的那個檔案（相對路徑），用來在樹上標出來 */
let openRel = ''
/** 審閱：現在跟哪條分支比，以及那一輪的檔案清單 */
let reviewRef = ''
/** 監看事件的合併計時器（npm install 一秒幾千個事件，不能每個都重畫） */
let watchTimer = 0
/** 監看不起來的資料夾（網路磁碟）改成定時重讀；0＝監看正常、不用輪詢 */
let pollTimer = 0
/** 輪詢間隔 */
const POLL_MS = 10000

/** @type {Record<string, HTMLElement | null>} */
const el = {}

let worktreeFlow
/** @type {ReturnType<typeof createWorktreeList> | undefined} */
let worktreeList
const projectFolders = createProjectFolders({ getList: () => el.list, getProjects: () => projects, call, reload: reloadList })
const projectSessions = createProjectSessions({
  call,
  getList: () => el.list,
  getProject: (id) => projects.find((item) => item.id === id) || null,
  // 檢視與接續都要落在那個專案的分頁列上：不是目前專案就先切過去
  onOpen: async (project, row) => {
    if (currentId !== project.id && !(await selectProject(project.id))) return
    await openAiSessionTab(project, row)
  },
  onResume: async (project, row) => {
    if (currentId !== project.id && !(await selectProject(project.id))) return
    await resumeSession(project, row)
  }
})

// ===== 共用 =====

/**
 * main 的回覆一律是 { ok, data } / { ok, error }。
 * @param {Promise<{ ok: boolean, data?: any, error?: { message: string } }>} promise
 * @param {string} fallbackMessage
 * @returns {Promise<any>}
 */
async function call(promise, fallbackMessage) {
  const result = await promise
  if (result && result.ok) return result.data
  showToast(result?.error?.message || fallbackMessage, 'error')
  throw new Error(result?.error?.message || fallbackMessage)
}

/** @returns {{ id: string, name: string, path: string } | null} */
function currentProject() {
  return projects.find((item) => item.id === currentId) || null
}

/**
 * @param {{ id: string } | null} project
 * @param {number} seq
 * @returns {boolean}
 */
function isCurrentProject(project, seq = projectSeq) {
  return Boolean(project && project.id === currentId && seq === projectSeq)
}

// ===== 專案側欄 =====

function renderList() {
  if (!el.list) return
  if (el.list.querySelector('.chat-list-rename')) return
  const nodes = projectFolders.render(projects, buildListItem)
  if (!nodes.length) {
    const empty = document.createElement('p')
    empty.className = 'chat-empty'
    empty.textContent = '拖入資料夾加入'
    nodes.push(empty)
  }
  el.list.replaceChildren(...nodes)
  paintProjectStatuses()
}

function paintProjectStatuses() {
  for (const row of el.list?.querySelectorAll('.proj-list-item') || []) {
    const host = row.querySelector('.proj-status')
    if (!host) continue
    const sessions = terminalStatuses().filter((item) => item.projectId === row.dataset.id)
    // 沒有還活著的終端機就收起來，有就攤開——不給按鈕，跟著狀態自己走
    row.classList.toggle('terms-collapsed', !sessions.some((item) => item.state !== 'stopped'))
    const existing = new Map(
      [...host.querySelectorAll('.proj-session-status')].map((chip) => [chip.dataset.id, chip])
    )
    const keep = new Set()
    let node = host.firstElementChild
    for (const item of sessions) {
      keep.add(item.id)
      let chip = existing.get(item.id)
      if (chip) {
        patchSessionChip(chip, item)
        if (chip !== node) host.insertBefore(chip, node)
        node = chip.nextElementSibling
      } else {
        chip = buildSessionChip(item)
        host.insertBefore(chip, node)
        node = chip.nextElementSibling
      }
    }
    for (const [id, chip] of existing) {
      if (!keep.has(id)) chip.remove()
    }
  }
}

/**
 * 狀態沒變就留下正在轉的 SVG——每次 `terminal:status` 都拆掉重建的話，
 * 轉圈圈的 CSS 動畫永遠從 0% 重來，看起來像在抖。
 * @param {HTMLElement} chip
 * @param {{ id: string, title: string, preset?: string, state: string, stateLabel: string, exitCode?: number | null }} item
 */
function patchSessionChip(chip, item) {
  chip.title = `${item.title} · ${item.stateLabel}（點一下打開這個終端機）`
  const preset = item.preset || 'shell'
  if (chip.dataset.preset !== preset) {
    chip.dataset.preset = preset
    const logo = chip.querySelector('.ws-tool-icon:not(.ws-status-icon)')
    const nextLogo = toolIcon(preset) || toolIcon('shell')
    if (logo && nextLogo) logo.replaceWith(nextLogo)
    else if (nextLogo && !logo) chip.insertBefore(nextLogo, chip.firstChild)
  }
  chip.dataset.state = item.state
  const icon = stateIconName(item)
  if (chip.dataset.icon === icon) return
  chip.dataset.icon = icon
  const old = chip.querySelector('.ws-status-icon')
  const next = terminalStateIcon(item)
  if (old && next) old.replaceWith(next)
  else if (next) chip.appendChild(next)
  else old?.remove()
}

/**
 * 側欄上的一顆終端機：左邊是那一家 CLI 的標誌，右邊是執行狀態的圖示
 * （跑的時候轉圈圈，停下來是一個靜止的標示）。
 *
 * **只有圖示不放文字**：一個專案同時開三四顆很正常，每顆再帶一行
 * 「Claude Code · AxonDeck · 暫無輸出」的話，側欄整個被狀態文字塞滿，
 * 而專案名稱反而看不見。完整的一句話留在 `title` 裡。
 *
 * @param {{ id: string, title: string, preset?: string, state: string, stateLabel: string, exitCode?: number | null }} item
 * @returns {HTMLElement}
 */
function buildSessionChip(item) {
  const chip = document.createElement('span')
  chip.className = 'proj-session-status'
  chip.dataset.state = item.state
  chip.dataset.id = item.id
  chip.dataset.icon = stateIconName(item)
  chip.dataset.preset = item.preset || 'shell'
  const logo = toolIcon(item.preset || 'shell') || toolIcon('shell')
  if (logo) chip.appendChild(logo)
  const state = terminalStateIcon(item)
  if (state) chip.appendChild(state)
  chip.title = `${item.title} · ${item.stateLabel}（點一下打開這個終端機）`
  chip.addEventListener('pointerdown', (event) => event.stopPropagation())
  chip.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    void focusSession(item)
  })
  return chip
}

/**
 * 側欄那顆圖示就是這顆終端機的入口。分頁被別的導覽蓋掉時，點它把畫面叫回來。
 * @param {{ id: string, projectId?: string }} item
 */
async function focusSession(item) {
  const owner = projects.find((row) => row.id === item.projectId)
  if (owner && currentId !== owner.id) {
    const ok = await selectProject(owner.id)
    if (!ok) return
  }
  const mod = await import('./terminal-page.js')
  await mod.openTerminalSession(item.id)
}

/**
 * @param {{ id: string, name: string, path: string, missing: boolean }} item
 * @returns {HTMLElement}
 */
function buildListItem(item) {
  const row = document.createElement('div')
  row.className = item.id === currentId
    ? 'chat-list-item proj-list-item active'
    : 'chat-list-item proj-list-item'
  row.dataset.id = item.id
  row.tabIndex = 0

  const open = document.createElement('button')
  open.type = 'button'
  open.className = 'chat-list-open'

  const title = document.createElement('span')
  title.className = 'chat-list-title'
  title.textContent = item.name

  // 路徑刻意不畫在側欄上：一個專案就是一個標題，剩下的空間留給終端機狀態。
  // 完整路徑滑到標題上就看得到（檔案樹上方也有「在檔案頁開啟」）。
  title.title = item.path

  const status = document.createElement('span')
  status.className = 'proj-status'
  open.append(title)
  if (item.missing) {
    const warn = document.createElement('span')
    warn.className = 'proj-missing'
    warn.textContent = '找不到'
    warn.title = `這個資料夾現在不存在：${item.path}`
    open.appendChild(warn)
  }
  open.appendChild(status)
  open.addEventListener('click', () => void selectProject(item.id))

  row.append(open)
  projectSessions.decorate(row, item)
  row.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    showProjectMenu({ x: event.clientX, y: event.clientY }, row, item)
  })
  row.addEventListener('pointerdown', reorder.onPointerDown)
  row.addEventListener('keydown', reorder.onKeydown)
  return row
}

/**
 * 快速在專案中建立終端機
 * @param {{ id: string, name: string, path: string }} item
 * @param {boolean} admin
 */
async function launchProjectTerminal(item, admin = false) {
  try {
    // 分頁是跟著專案走的：先切過去，不然終端機會落在別的專案那一組分頁裡
    if (currentId !== item.id) await selectProject(item.id)
    const created = await call(electronAPI.terminal.create({
      preset: 'shell',
      cwd: item.path,
      projectId: item.id,
      admin
    }), '建立終端機失敗')
    const mod = await import('./terminal-page.js')
    await mod.openTerminalSession(created.id)
  } catch {
    // call 已顯示提示
  }
}

/**
 * 就地改名：Enter／失焦送出，Esc 取消。
 * @param {HTMLElement} row
 * @param {{ id: string, name: string }} item
 */
function startRename(row, item) {
  const title = row.querySelector('.chat-list-title')
  if (!title || row.querySelector('.chat-list-rename')) return
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'chat-list-rename'
  input.value = item.name
  input.maxLength = 60
  input.setAttribute('aria-label', '專案名稱')
  let done = false
  const finish = async (commit) => {
    if (done) return
    done = true
    const next = input.value.trim()
    input.replaceWith(title)
    if (commit && next && next !== item.name) {
      try {
        await call(electronAPI.workspace.renameProject(item.id, next), '改名失敗')
        await reloadList()
      } catch {
        input.replaceWith(title)
      }
    } else {
      input.replaceWith(title)
    }
    renderList()
  }
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') { event.preventDefault(); void finish(true) }
    else if (event.key === 'Escape') { event.preventDefault(); void finish(false) }
  })
  input.addEventListener('blur', () => void finish(true))
  input.addEventListener('pointerdown', (event) => event.stopPropagation())
  title.replaceWith(input)
  input.focus()
  input.select()
}

/**
 * 專案列的右鍵選單（取代以前 hover 才出現的三顆小鈕——hover 在觸控裝置上等於沒有）。
 *
 * 移除仍然是兩步：選了之後再問一次，免得右鍵手滑就把專案從側欄弄不見。
 *
 * @param {{ x: number, y: number }} at
 * @param {HTMLElement} row
 * @param {{ id: string, name: string, path: string }} item
 */
let projectCatalogLoaded = false
function ensureProjectCatalog() {
  if (projectCatalogLoaded) return
  projectCatalogLoaded = true
  void electronAPI.terminal.catalog().then((res) => {
    if (res?.ok) setAdminCopy(res.data)
  }).catch(() => {})
}

function showProjectMenu(at, row, item) {
  ensureProjectCatalog()
  showMenu(at, [
    { label: '在此開啟終端機', onSelect: () => void launchProjectTerminal(item, false) },
    ...(adminCopy().supported ? [{ label: adminCopy().context, onSelect: () => void launchProjectTerminal(item, true) }] : []),
    { label: '重新命名', onSelect: () => startRename(row, item) },
    { label: '移至資料夾…', onSelect: () => projectFolders.moveMenu(row, item, at) },
    { label: '從清單移除…', danger: true, onSelect: () => void removeProject(item) }
  ])
}

/**
 * **只從清單移除，不碰磁碟上的資料夾**，但要把它放手：專案的終端機留著的話沒有入口能再打開，
 * 還會一直抓著資料夾讓使用者刪不掉。
 * @param {{ id: string, name: string }} item
 */
async function removeProject(item) {
  try {
    const sessions = (await call(electronAPI.terminal.list(), '讀不到終端機狀態，暫時不能移除'))
      .filter((session) => session.projectId === item.id)
    const running = sessions.filter((session) => session.state === 'running' || session.state === 'idle')
    const names = running.slice(0, 8).map((session) => terminalTabTitle(session) || '終端機')
    if (running.length > names.length) names.push(`…還有 ${running.length - names.length} 個`)
    const yes = await askConfirm(`把「${item.name}」從清單移除？`, {
      desc: '資料夾和檔案會留在電腦上。' + (running.length
        ? `${NEWLINE}這 ${running.length} 個終端機會關掉，正在跑的工作會中斷：${NEWLINE}${names.join(NEWLINE)}`
        : ''),
      confirmText: running.length ? '關閉並移除' : '移除',
      danger: true
    })
    if (!yes) return
    const terminalPage = await import('./terminal-page.js')
    for (const session of sessions) await terminalPage.deleteTerminalSession(session.id)
    await call(electronAPI.workspace.removeProject(item.id), '移除失敗')
  } catch (error) {
    showToast(error?.message || '移除失敗', 'error')
    return
  }
  await leaveProject(item.id)
  try {
    await reloadList()
  } catch {
    return
  }
  renderPanel()
}

/** 專案從清單拿掉之後：正開著的話先離開，再收掉它的網頁 */
async function leaveProject(id) {
  if (currentId === id) {
    projectSeq += 1
    currentId = ''
    void electronAPI.workspace.unwatch?.().catch(() => {})
    try { await setActiveProject(null) } catch { /* 切走失敗仍要把這個專案的網頁收掉 */ }
  }
  forgetProjectBrowsers(id)
}

/**
 * 拖曳／Alt+↑↓ 排序，與聊天、終端機側欄共用同一份實作。
 */
const reorder = createListReorder({
  getList: () => el.list,
  itemSelector: '.proj-list-item',
  ignoreSelector: '.chat-list-btn, .chat-list-rename, .proj-sessions',
  onCommit: () => void persistOrder().catch(() => { void reloadList().catch(() => {}) }),
  dropZone: (x, y) => {
    const head = document.elementFromPoint(x, y)?.closest('.chat-folder-head, .chat-root-head')
    return head && el.list?.contains(head) ? head.nextElementSibling : null
  }
})

/** DOM 上的順序才是真相（剛拖完還沒重畫） */
async function persistOrder() {
  if (!el.list) return
  const shown = [...el.list.querySelectorAll('.proj-list-item')]
  const folderOf = new Map(shown.map((node) => [node.dataset.id, node.closest('.proj-folder')?.dataset.folderId || '']))
  const ids = mergeVisibleOrder(projects.map((p) => p.id), shown.map((node) => node.dataset.id))
  projects = await call(electronAPI.workspace.reorderProjects(ids.map((id) => (
    folderOf.has(id) ? { id, folderId: folderOf.get(id) } : id
  ))), '排序沒有存起來')
  renderList()
}

async function reloadList() {
  projects = await call(electronAPI.workspace.listProjects(), '讀不到專案清單')
  await projectFolders.load()
  if (currentId && !projects.some((item) => item.id === currentId)) {
    currentId = ''
    // 沒有專案了就把監看收掉（那個 watcher 掛在一個已經不在清單裡的資料夾上）
    void electronAPI.workspace.unwatch?.().catch(() => {})
  }
  renderList()
}

async function addProject() {
  let created
  try {
    created = await call(electronAPI.workspace.addProject(), '加入專案失敗')
  } catch {
    return
  }
  if (!created) return
  try {
    await reloadList()
  } catch {
    return
  }
  await selectProject(created.id)
}

/**
 * 檔案頁的右鍵選單用：把一個資料夾加成專案並選中它。
 * 已經在清單裡的不重複加，直接選中既有那筆（`store.create` 撞路徑就回原本那筆）。
 * @param {string} absPath 檔案總管剛列出來的絕對路徑
 * @returns {Promise<boolean>}
 */
export async function openFolderAsProject(absPath) {
  initWorkspacePage()
  let result
  try {
    result = await electronAPI.workspace.addFolders([absPath])
  } catch {
    result = null
  }
  if (!result?.ok) {
    showToast(result?.error?.message || '加入專案失敗', 'error')
    return false
  }
  try {
    await reloadList()
  } catch {
    return false
  }
  const key = (value) => String(value || '').replace(/[\\/]+$/, '').toLowerCase()
  const found = projects.find((item) => key(item.path) === key(absPath))
  if (!found) {
    showToast('加不了這個資料夾', 'error')
    return false
  }
  showToast(result.data?.added ? '已加入專案' : '這個資料夾已經是專案')
  if (await selectProject(found.id)) return true
  // 切頁時 refreshWorkspacePage 也在讀清單，它晚到的那份可能還沒有這筆新專案
  await reloadList()
  return selectProject(found.id)
}

/**
 * 專案區支援直接拖資料夾進來加入。File → 路徑的轉換在 preload（webUtils），
 * 驗證在 main（store.create）。drop 的對象是整個 #projPanel，空清單也接得住。
 */
function initProjectDrop() {
  const panel = document.getElementById('projPanel')
  if (!panel) return
  // dragenter/dragleave 會在子節點之間成對亂跳，用計數擋
  let depth = 0
  const hasFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes('Files')
  panel.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    depth += 1
    panel.classList.add('is-drop')
  })
  panel.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  })
  panel.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1)
    if (!depth) panel.classList.remove('is-drop')
  })
  panel.addEventListener('drop', async (event) => {
    depth = 0
    panel.classList.remove('is-drop')
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (!files.length) return
    event.preventDefault()
    try {
      const result = await electronAPI.workspace.addDropped(files)
      if (!result?.ok) {
        showToast(result?.error?.message || '加入專案失敗', 'error')
        return
      }
      if (result.data.added) {
        showToast(result.data.added === 1 ? '已加入專案' : `已加入 ${result.data.added} 個專案`)
      }
      if (result.data.skipped) showToast(`略過 ${result.data.skipped} 個（已存在或不是資料夾）`, 'error')
      await reloadList()
      if (result.data.firstId) await selectProject(result.data.firstId)
    } catch {
      showToast('加入專案失敗', 'error')
    }
  })
}

/**
 * @param {string} id
 */
export async function selectProject(id) {
  const project = projects.find((item) => item.id === id) || null
  if (!project) return false
  const seq = ++projectSeq
  let activated
  try {
    activated = await setActiveProject(project)
  } catch {
    activated = false
  }
  if (!activated || seq !== projectSeq) return false
  currentId = project.id
  try { localStorage.setItem('wsLastProject', project.id) } catch { /* 版面偏好不影響專案資料 */ }
  expanded = new Set()
  selected = new Set()
  anchorRel = ''
  reviewRef = ''
  // 換專案＝上一個專案的變更清單與篩選條件全部作廢（留著會拿 A 的字去篩 B 的檔案）
  gitFilter = ''
  lastGitStatus = null
  gitPainted = ''
  if (el.gitHub) { el.gitHub.hidden = true; el.gitHub.onclick = null }
  if (el.gitFilter) /** @type {HTMLInputElement} */ (el.gitFilter).value = ''
  setChatPaneMode('workspace')
  startWatching(project.id)
  renderList()
  await renderPanel(project, seq)
  return seq === projectSeq
}

/**
 * 監看目前這個專案的資料夾。一次只看一個——切過去就換成新的那個。
 * 監看不起來（網路磁碟）不是錯誤：改成每 `POLL_MS` 重讀一次，畫面上沒有重新整理鈕可以按。
 * 已經在看的同一個專案重複呼叫沒有成本（main 會直接回「還在看」）；看到一半斷掉的會重新掛上。
 * @param {string} projectId
 */
async function startWatching(projectId) {
  let res = null
  try {
    res = await electronAPI.workspace.watch?.(projectId)
  } catch {
    res = null
  }
  if (projectId !== currentId) return
  window.clearTimeout(pollTimer)
  pollTimer = 0
  // `ok: false`＝資料夾不見了之類，輪詢只會一直跳錯誤
  if (!res?.ok || res.data?.watching) return
  pollTimer = window.setTimeout(() => {
    if (el.panelFiles?.parentElement?.offsetParent && !document.hidden) refreshVisiblePanel()
    void startWatching(projectId)
  }, POLL_MS)
}

/** 右側欄現在開著的那一面重讀一次（檔案樹／Git），捲動位置與展開狀態都留著。 */
function refreshVisiblePanel() {
  if (!currentProject()) return
  if (panel === 'git') void renderGit()
  else if (panel === 'files' && filesView === 'tree') void refreshTreeKeepingScroll()
}

/**
 * 資料夾有東西變了（AI 跑完、git 換分支、另一個編輯器存檔）。
 *
 * 事件已經在 main 合併過一輪，這裡再合併一次：連續的變動只重畫最後一次。
 * @param {{ projectId: string, paths: string[], git: boolean, overflow: boolean }} payload
 */
function onProjectChanged(payload) {
  if (!payload || payload.projectId !== currentId) return
  window.clearTimeout(watchTimer)
  watchTimer = window.setTimeout(() => {
    const project = currentProject()
    if (!project) return
    refreshVisiblePanel()
    // 編輯器那邊自己決定要不要跳提示條（它知道哪個檔案開著、草稿動過沒有）
    document.dispatchEvent(new CustomEvent('ws:files-changed', { detail: payload }))
  }, 350)
}

/**
 * 重讀檔案樹但**留在原地**：展開狀態本來就在 `expanded` 裡，
 * 捲動位置要自己記一下，不然每次別人存檔畫面就跳回最上面。
 */
async function refreshTreeKeepingScroll() {
  const top = el.tree?.scrollTop || 0
  await renderTree()
  if (el.tree) el.tree.scrollTop = top
}

// ===== 右側欄 =====

/**
 * @param {string} next
 */
function setPanel(next) {
  panel = next
  document.querySelectorAll('.ws-right-tab[data-panel]').forEach((btn) => {
    const on = /** @type {HTMLElement} */ (btn).dataset.panel === next
    btn.classList.toggle('active', on)
    btn.setAttribute('aria-selected', on ? 'true' : 'false')
  })
  void renderPanel()
}

async function renderPanel(project = currentProject(), seq = projectSeq) {
  const has = Boolean(project)
  if (el.rightEmpty) el.rightEmpty.hidden = has
  if (el.panelFiles) el.panelFiles.hidden = !has || panel !== 'files'
  if (el.panelGit) el.panelGit.hidden = !has || panel !== 'git'
  if (!project || !isCurrentProject(project, seq)) return
  if (panel === 'files') await renderFilesPanel(project, seq)
  else if (panel === 'git') await renderGit(project, seq)
}

/**
 * 檔案面板平常是檔案樹；按放大鏡換成搜尋，再按一次回檔案樹。
 * @param {string} [next]
 */
function setFilesView(next) {
  if (next) filesView = next
  document.getElementById('wsFilesSearchBtn')?.setAttribute('aria-pressed', filesView === 'search' ? 'true' : 'false')
  if (el.tree) el.tree.hidden = filesView !== 'tree'
  if (el.search) el.search.hidden = filesView !== 'search'
  if (filesView === 'search') el.searchInput?.focus()
}

async function renderFilesPanel(project = currentProject(), seq = projectSeq) {
  setFilesView()
  if (filesView === 'tree') await renderTree(project, seq)
}

// ===== 檔案總管 =====

/** 資料夾提示最多列幾個檔名 */
const DIR_SAMPLES = 4

/** Git 回傳的路徑統一成檔案樹使用的 `/`，並去掉未追蹤資料夾的尾斜線。 */
function normalizeGitPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

/**
 * 讀檔案樹需要的 Git 狀態。非 Git 資料夾或 git 暫時讀不到時，檔案樹照常顯示。
 * @param {{ id: string }} project
 * @param {number} seq
 * @param {number} request
 * @returns {Promise<boolean>}
 */
async function loadTreeGitStatus(project, seq, request) {
  let result = null
  try {
    // 跟編輯器的「未提交變更」鈕共用同一趟（`ws-git-status.js`）
    result = await gitStatusShared(project.id)
  } catch {
    // 沒有 git 的普通資料夾仍然可以使用檔案總管
  }
  if (!isCurrentProject(project, seq) || request !== treeSeq) return false

  const rows = result?.ok && result.data?.repo && Array.isArray(result.data.files)
    ? result.data.files
    : []
  const files = new Map()
  const dirs = new Map()
  for (const row of rows) {
    if (!row || typeof row.path !== 'string') continue
    const rel = normalizeGitPath(row.path)
    if (!rel) continue
    files.set(rel, { ...row, path: rel })
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/')
      const previous = dirs.get(dir) || { count: 0, fresh: 0, files: [] }
      // 提示只印得下前 DIR_SAMPLES 個，所以不留整份清單——
      // `[...previous.files, rel]` 每個檔案每一層都複製一次成長中的陣列（O(n²)）。
      previous.count += 1
      if (row.index === '?') previous.fresh += 1
      if (previous.files.length < DIR_SAMPLES) previous.files.push(rel)
      dirs.set(dir, previous)
    }
  }
  treeGitFiles = files
  treeGitDirs = dirs
  return true
}

/**
 * 取得檔案樹一列的 Git 標記；資料夾顯示底下變更檔案數，檔案標記可開 Diff。
 * @param {{ name: string, rel: string, dir: boolean }} entry
 * @returns {{ label: string, className: string, title: string, staged?: boolean } | null}
 */
function treeStatusInfo(entry) {
  const rel = normalizeGitPath(entry.rel)
  const file = treeGitFiles.get(rel)
  if (!entry.dir && file) {
    const index = typeof file.index === 'string' ? file.index : '.'
    const worktree = typeof file.worktree === 'string' ? file.worktree : '.'
    const code = worktree !== '.' && worktree !== '?' ? worktree : index
    if (code === '.' || !code) return null
    const staged = worktree === '.' && index !== '.' && index !== '?'
    const label = GIT_LABELS[code] || '改'
    return {
      label,
      className: code === '?' || code === 'A' ? 'is-new' : code === 'U' ? 'is-conflict' : 'is-changed',
      title: `${label}（${staged ? '已暫存，尚未提交' : '尚未提交'}）`,
      staged
    }
  }
  if (entry.dir) {
    // 裡面另有一個 git 儲存庫的新資料夾，git 只回一筆 `? newdir/`（不會逐檔列）
    if (file) {
      return { label: GIT_LABELS['?'] || '新', className: 'is-new', title: '整個資料夾都還沒加入版控' }
    }
    const info = treeGitDirs.get(rel)
    if (info?.count) {
      const paths = info.files.join('、')
      const more = info.count > info.files.length ? '…' : ''
      const allNew = info.fresh === info.count
      return {
        label: `${allNew ? '新' : '改'} ${info.count}`,
        className: allNew ? 'is-new' : 'is-folder',
        title: `底下有變更：${paths}${more}`
      }
    }
  }
  return null
}

/**
 * 一次只展開一層：真的去 `listDir` 那一層，不預先遞迴（大 repo 會卡好幾秒）。
 */
async function renderTree(project = currentProject(), seq = projectSeq) {
  // 有一格正在就地打字：同一個專案就先不重畫（打完會自己重畫），換專案則放棄那一格
  if (isInlineEditing()) {
    if (project?.id === treeProjectId) return
    cancelInlineEdit()
  }
  const request = ++treeSeq
  if (!isCurrentProject(project, seq) || !el.tree) return
  // 換專案才清空——不然會點到上一個專案的列。同一個專案只就地改動：
  // 監看最快每秒一次，先清再等 git status／listDir 等於整棵樹閃白。
  if (treeProjectId !== project.id) el.tree.replaceChildren()
  treeProjectId = project.id
  if (!await loadTreeGitStatus(project, seq, request)) return
  if (el.filesProject) {
    el.filesProject.textContent = project.name
    el.filesProject.title = project.path
  }
  await syncLevel(project, '', el.tree, 0, seq, request)
  if (isCurrentProject(project, seq) && request === treeSeq) resetTreeCursor()
}

/**
 * @param {{ id: string }} project
 * @param {string} relPath
 * @param {HTMLElement} host
 * @param {number} depth
 * @param {number} seq
 * @param {number} request
 */
async function appendLevel(project, relPath, host, depth, seq, request) {
  let listed
  try {
    listed = await call(electronAPI.workspace.listDir(project.id, relPath), '讀不到資料夾')
  } catch {
    return
  }
  if (!isCurrentProject(project, seq) || request !== treeSeq) return
  for (const entry of listed.entries) {
    if (!isCurrentProject(project, seq) || request !== treeSeq) return
    host.appendChild(buildTreeRow(project, entry, depth))
    if (entry.dir && expanded.has(entry.rel)) {
      const child = document.createElement('div')
      child.className = 'ws-tree-children'
      host.appendChild(child)
      await appendLevel(project, entry.rel, child, depth + 1, seq, request)
    }
  }
  if (isCurrentProject(project, seq) && request === treeSeq && listed.truncated) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = '只列出前面一部分'
    host.appendChild(note)
  }
}

/**
 * 監看刷新：對這一層就地增刪改，不把整棵拆掉重畫。
 * @param {{ id: string }} project
 * @param {string} relPath
 * @param {HTMLElement} host
 * @param {number} depth
 * @param {number} seq
 * @param {number} request
 */
async function syncLevel(project, relPath, host, depth, seq, request) {
  let listed
  try {
    listed = await call(electronAPI.workspace.listDir(project.id, relPath), '讀不到資料夾')
  } catch {
    return
  }
  if (!isCurrentProject(project, seq) || request !== treeSeq) return
  let node = skipNonRows(host.firstElementChild)
  for (const entry of listed.entries) {
    if (!isCurrentProject(project, seq) || request !== treeSeq) return
    node = skipNonRows(node)
    node = await syncEntry(project, entry, host, node, depth, seq, request)
  }
  while (node) {
    const doomed = node
    node = node.nextElementSibling
    doomed.remove()
  }
  if (listed.truncated) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = '只列出前面一部分'
    host.appendChild(note)
  }
}

/** @param {Element | null} node @returns {Element | null} */
function skipNonRows(node) {
  while (node && !node.classList.contains('ws-tree-row')) {
    const doomed = node
    node = node.nextElementSibling
    doomed.remove()
  }
  return node
}

/** @param {HTMLElement} row @returns {HTMLElement | null} */
function takeChildren(row) {
  const next = row.nextElementSibling
  return next?.classList.contains('ws-tree-children') ? next : null
}

/** @param {Element | null} node @param {string} rel @returns {HTMLElement | null} */
function findRowFrom(node, rel) {
  while (node) {
    if (node.classList.contains('ws-tree-row') && /** @type {HTMLElement} */ (node).dataset.rel === rel) {
      return /** @type {HTMLElement} */ (node)
    }
    node = node.nextElementSibling
  }
  return null
}

/**
 * @param {{ id: string }} project
 * @param {{ name: string, rel: string, dir: boolean, ignored?: boolean }} entry
 * @param {HTMLElement} host
 * @param {Element | null} node
 * @param {number} depth
 * @param {number} seq
 * @param {number} request
 * @returns {Promise<Element | null>}
 */
async function syncEntry(project, entry, host, node, depth, seq, request) {
  let row = node && /** @type {HTMLElement} */ (node).dataset.rel === entry.rel
    ? /** @type {HTMLElement} */ (node)
    : null
  if (!row) {
    const found = findRowFrom(node, entry.rel)
    if (found) {
      const kids = takeChildren(found)
      host.insertBefore(found, node)
      if (kids) host.insertBefore(kids, node)
      row = patchTreeRow(found, project, entry, depth)
    } else {
      row = buildTreeRow(project, entry, depth)
      host.insertBefore(row, node)
    }
  } else {
    row = patchTreeRow(row, project, entry, depth)
  }
  const wantKids = Boolean(entry.dir && expanded.has(entry.rel))
  let kids = takeChildren(row)
  if (wantKids) {
    if (!kids) {
      kids = document.createElement('div')
      kids.className = 'ws-tree-children'
      row.after(kids)
    }
    await syncLevel(project, entry.rel, kids, depth + 1, seq, request)
    return kids.nextElementSibling
  }
  if (kids) kids.remove()
  return row.nextElementSibling
}

/**
 * @param {{ id: string, name: string }} project
 * @param {{ name: string, rel: string, dir: boolean, ignored?: boolean }} entry
 * @param {number} depth
 * @returns {HTMLElement}
 */
function buildTreeRow(project, entry, depth) {
  const row = document.createElement('div')
  row.className = entry.dir ? 'ws-tree-row is-dir' : 'ws-tree-row'
  row.style.paddingLeft = `${8 + depth * 12}px`
  row.title = entry.rel
  row.dataset.rel = entry.rel
  row.dataset.depth = String(depth)
  if (entry.dir) row.dataset.dir = '1'
  // 被 .gitignore 排除的變暗：看得到、點得開，但一眼知道提交不會帶到
  if (entry.ignored) {
    row.classList.add('is-ignored')
    row.title = `${entry.rel}（被 .gitignore 排除，不會提交）`
  }
  // 鍵盤只在樹**整體**進出一次（roving tabindex）：每一列都能 Tab 進去的話，
  // 幾百列的樹會讓 Tab 鍵完全沒用。
  row.tabIndex = -1
  row.setAttribute('role', 'treeitem')
  row.setAttribute('aria-level', String(depth + 1))
  if (entry.dir) row.setAttribute('aria-expanded', expanded.has(entry.rel) ? 'true' : 'false')
  if (!entry.dir && entry.rel === openRel) row.classList.add('is-open')
  if (selected.has(entry.rel)) row.classList.add('is-selected')
  // 拖曳交給 Windows 原生拖放（`explorer.startDrag`）：才拖得到檔案頁、桌面、別的程式。
  // 拖回樹上一樣是 dragover／drop（帶 Files），靠 `dragging` 認出是自己拖的、改成搬移。
  // 分頁列那邊刻意不用它——那裡要的是「跟手＋平滑讓位」，拖影只會礙事。
  row.draggable = true

  const caret = document.createElement('span')
  caret.className = 'ws-tree-caret'
  caret.textContent = entry.dir ? (expanded.has(entry.rel) ? '▾' : '▸') : ''
  const name = document.createElement('span')
  name.className = 'ws-tree-name'
  name.textContent = entry.name
  row.append(caret, name)

  const status = treeStatusInfo(entry)
  if (status) row.appendChild(buildTreeStatus(project, entry, status))

  row.addEventListener('contextmenu', (event) => void openTreeMenu(project, entry, event))
  row.addEventListener('focus', () => setTreeCursor(row))
  row.addEventListener('dragstart', (event) => onTreeDragStart(event, project, entry))
  row.addEventListener('dragover', (event) => onTreeDragOver(event, entry, row))
  row.addEventListener('dragleave', () => row.classList.remove('is-drop'))
  row.addEventListener('drop', (event) => void onTreeDrop(event, project, entry))
  row.addEventListener('click', (event) => {
    if (event.ctrlKey || event.metaKey) {
      toggleSelect(entry.rel)
      return
    }
    if (event.shiftKey) {
      selectRange(entry.rel)
      return
    }
    setSelection([entry.rel])
    if (entry.dir) {
      void toggleDir(project, entry.rel, row)
      return
    }
    // `.exe` 跟 Explorer 按兩下同一件事。腳本（`.bat`／`.ps1`／`.py`…）先開編輯器，
    // 要跑按編輯器右上角「執行」或右鍵「在終端機執行」。
    if (isDirectRunnable(entry.rel)) {
      void openWithSystem(project.id, entry.rel)
      return
    }
    // 改過（還沒提交）的檔案預設開「檢視變更」；新檔／衝突仍開編輯器（前者沒東西可比，後者要改衝突標記）
    const status = treeStatusInfo(entry)
    if (status?.className === 'is-changed' && entry.media !== 'image' && entry.media !== 'video') {
      void openDiffTab(project, entry.rel, Boolean(status.staged), { keepOpenView: true })
      return
    }
    void openEditorTab(project, entry.rel)
  })
  return row
}

/**
 * 就地改一列的 Git 標記／開檔高亮，不重綁點擊。檔案變資料夾才整列換掉。
 * @param {HTMLElement} row
 * @param {{ id: string, name: string }} project
 * @param {{ name: string, rel: string, dir: boolean, ignored?: boolean }} entry
 * @param {number} depth
 * @returns {HTMLElement}
 */
function patchTreeRow(row, project, entry, depth) {
  if (Boolean(row.dataset.dir) !== entry.dir) {
    const next = buildTreeRow(project, entry, depth)
    takeChildren(row)?.remove()
    row.replaceWith(next)
    return next
  }
  row.classList.toggle('is-ignored', Boolean(entry.ignored))
  row.classList.toggle('is-open', !entry.dir && entry.rel === openRel)
  row.classList.toggle('is-selected', selected.has(entry.rel))
  row.style.paddingLeft = `${8 + depth * 12}px`
  row.dataset.depth = String(depth)
  row.title = entry.ignored ? `${entry.rel}（被 .gitignore 排除，不會提交）` : entry.rel
  if (entry.dir) {
    row.setAttribute('aria-expanded', expanded.has(entry.rel) ? 'true' : 'false')
  }
  const caret = row.querySelector('.ws-tree-caret')
  if (caret) caret.textContent = entry.dir ? (expanded.has(entry.rel) ? '▾' : '▸') : ''
  const name = row.querySelector('.ws-tree-name')
  if (name && name.textContent !== entry.name) name.textContent = entry.name
  const status = treeStatusInfo(entry)
  let statusEl = row.querySelector('.ws-tree-status')
  if (status) {
    if (!statusEl) row.appendChild(buildTreeStatus(project, entry, status))
    else paintTreeStatus(statusEl, entry, status)
  } else {
    statusEl?.remove()
  }
  return row
}

/**
 * @param {{ id: string }} project
 * @param {{ name: string, rel: string, dir: boolean }} entry
 * @param {{ label: string, className: string, title: string, staged?: boolean }} status
 * @returns {HTMLElement}
 */
function buildTreeStatus(project, entry, status) {
  const statusEl = document.createElement('span')
  paintTreeStatus(statusEl, entry, status)
  if (!entry.dir) {
    statusEl.setAttribute('role', 'button')
    statusEl.tabIndex = 0
    const openDiff = () => void openDiffTab(project, entry.rel, statusEl.dataset.staged === '1')
    statusEl.addEventListener('click', (event) => {
      event.stopPropagation()
      openDiff()
    })
    statusEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      event.stopPropagation()
      openDiff()
    })
  }
  return statusEl
}

/**
 * @param {HTMLElement} badge
 * @param {{ rel: string }} entry
 * @param {{ label: string, className: string, title: string, staged?: boolean }} status
 */
function paintTreeStatus(badge, entry, status) {
  badge.className = `ws-tree-status ${status.className}`
  badge.textContent = status.label
  badge.title = status.title
  badge.setAttribute('aria-label', `${entry.rel}：${status.title}`)
  badge.dataset.staged = status.staged ? '1' : ''
}

/**
 * 展開／收合一個資料夾。**只動這一列後面那一塊**——
 * 以前每次都 `renderTree()` 整棵重畫，等於把所有展開過的層再讀一次 IPC，
 * 而且捲動位置會跳回最上面（開一個深一點的資料夾就找不到自己在哪了）。
 *
 * 收起來時子節點直接丟掉（`expanded` 仍留著），再展開就重讀一次——
 * 那正好順便反映磁碟上的變動，比自己維護一份快取便宜。
 *
 * @param {{ id: string }} project
 * @param {string} rel
 * @param {HTMLElement} row
 */
async function toggleDir(project, rel, row) {
  const depth = Number(row.dataset.depth || 0)
  const caret = row.querySelector('.ws-tree-caret')
  const next = row.nextElementSibling
  // 以「這一列現在畫成什麼樣」為準，不是 `expanded`：重畫是非同步的（要先等 git status），
  // 那段時間畫面上還是舊的一棵樹。照 `expanded` 判斷的話，使用者看到 ▸ 點下去卻是收起來。
  if (row.getAttribute('aria-expanded') === 'true') {
    expanded.delete(rel)
    if (next && next.classList.contains('ws-tree-children')) next.remove()
    row.setAttribute('aria-expanded', 'false')
    if (caret) caret.textContent = '▸'
    return
  }
  expanded.add(rel)
  row.setAttribute('aria-expanded', 'true')
  if (caret) caret.textContent = '▾'
  const child = document.createElement('div')
  child.className = 'ws-tree-children'
  row.after(child)
  await appendLevel(project, rel, child, depth + 1, projectSeq, treeSeq)
}

// ===== 檔案樹的鍵盤導覽 =====

// ===== 檔案樹的多選與拖曳搬檔 =====

/**
 * 只改 class，不重畫整棵樹——重畫會把捲動位置與展開狀態一起洗掉，
 * 而選取本來就只是「哪幾列要塗底色」。
 */
function paintSelection() {
  for (const row of treeRows()) {
    row.classList.toggle('is-selected', selected.has(row.dataset.rel || ''))
  }
}

/**
 * @param {string[]} rels
 */
function setSelection(rels) {
  selected = new Set(rels)
  anchorRel = rels[rels.length - 1] || ''
  paintSelection()
}

/**
 * Ctrl／⌘ 點：加一筆或減一筆。
 * @param {string} rel
 */
function toggleSelect(rel) {
  if (selected.has(rel)) selected.delete(rel)
  else selected.add(rel)
  anchorRel = rel
  paintSelection()
}

/**
 * Shift 點：從上一次單純點過的那一列到這一列，**照畫面上看得到的順序**
 * （不是相對路徑的字母序，那跟眼睛看到的不一樣）。
 * @param {string} rel
 */
function selectRange(rel) {
  const rows = treeRows()
  const to = rows.findIndex((row) => row.dataset.rel === rel)
  const from = anchorRel ? rows.findIndex((row) => row.dataset.rel === anchorRel) : to
  if (to < 0) return
  const [lo, hi] = from < 0 || from > to ? [to, from < 0 ? to : from] : [from, to]
  selected = new Set(rows.slice(lo, hi + 1).map((row) => row.dataset.rel || ''))
  paintSelection()
}

/**
 * 一筆的父資料夾（空字串＝專案根目錄）。
 * @param {string} rel
 * @returns {string}
 */
const parentDirOf = (rel) => rel.split('/').slice(0, -1).join('/')

/**
 * 放到哪個資料夾裡。放在檔案上＝放進**那個檔案所在的資料夾**（比照檔案總管），
 * 放在空白處＝放進專案根目錄。
 * @param {{ rel: string, dir: boolean } | null} entry
 * @returns {string}
 */
const dropDirOf = (entry) => (entry ? (entry.dir ? entry.rel : parentDirOf(entry.rel)) : '')

/** 清掉所有「可以放在這裡」的框線 */
function clearDropMarks() {
  for (const row of treeRows()) row.classList.remove('is-drop')
  el.tree?.classList.remove('is-drop')
}

/**
 * @param {DragEvent} event
 * @param {{ id: string, path?: string }} project
 * @param {{ rel: string, dir: boolean }} entry
 */
function onTreeDragStart(event, project, entry) {
  // 拖的那一列不在選取裡＝使用者只想搬它，先把選取換成它
  if (!selected.has(entry.rel)) setSelection([entry.rel])
  const root = project.path || currentProject()?.path || ''
  if (!root) return
  dragging = [...selected]
  draggingAbs = new Set(dragging.map((rel) => absOf(root, rel).toLowerCase()))
  // 原生拖放一啟動，HTML5 那條就得讓位（兩邊一起來 Windows 只認先啟動的那個）
  event.preventDefault()
  const list = dragging.map((rel) => absOf(root, rel))
  void electronAPI.explorer.startDrag(list).catch(() => {}).finally(() => {
    // startDrag 等使用者放手才回來；drop 事件可能還在路上，晚一點再清，
    // 不清的話拖到樹外或按 Esc 取消後，下次從外面拖進來會被當成搬移這些殘留項目
    window.setTimeout(() => {
      dragging = []
      draggingAbs = new Set()
      clearDropMarks()
    }, 400)
  })
}

/** 專案相對路徑 → 絕對路徑（只給拖放用，真正動檔案時 main 會再驗） */
const absOf = (root, rel) => (root.startsWith('/')
  ? `${root.replace(/\/+$/, '')}/${rel}`
  : `${root.replace(/[\\/]+$/, '')}\\${rel.split('/').join('\\')}`)

/**
 * 這個目的地收不收得下。收不下就**不要** `preventDefault`——
 * 那是唯一告訴瀏覽器「這裡不能放」的方式（游標會變成禁止符號）。
 *
 * @param {string} toDir
 * @returns {boolean}
 */
function canDropInto(toDir) {
  if (!dragging.length) return false
  return dragging.every((rel) => (
    // 搬到原本就在的那一層＝白做工
    parentDirOf(rel) !== toDir
    // 資料夾不能搬進自己底下（會把整棵子樹弄不見）
    && toDir !== rel
    && !toDir.startsWith(`${rel}/`)
  ))
}

/**
 * @param {DragEvent} event
 * @param {{ rel: string, dir: boolean }} entry
 * @param {HTMLElement} row
 */
function onTreeDragOver(event, entry, row) {
  const toDir = dropDirOf(entry)
  const external = Array.from(event.dataTransfer?.types ?? []).includes('Files') && !dragging.length
  if (!external && !canDropInto(toDir)) return
  event.preventDefault()
  event.stopPropagation()
  if (event.dataTransfer) setDropEffect(event, external ? 'copy' : 'move')
  clearDropMarks()
  // 放在檔案上時，把框線畫在**那個檔案的資料夾**那一列，不然看起來像要放進檔案裡
  const mark = entry.dir ? row : treeRows().find((one) => one.dataset.rel === toDir)
  if (mark) mark.classList.add('is-drop')
  else el.tree?.classList.add('is-drop')
}

/**
 * @param {DragEvent} event
 * @param {{ id: string, name: string }} project
 * @param {{ rel: string, dir: boolean } | null} entry
 */
async function onTreeDrop(event, project, entry) {
  event.preventDefault()
  event.stopPropagation()
  clearDropMarks()
  const toDir = dropDirOf(entry)
  const paths = filePaths(event.dataTransfer?.files)
  // 自己拖出去又拖回來＝在樹裡搬移；其餘都是從外面（檔案頁、桌面）拖進來的
  const own = dragging.length > 0 && paths.length > 0 && paths.every((p) => draggingAbs.has(p.toLowerCase()))
  if (event.dataTransfer?.files?.length && !own) {
    if (!paths.length) {
      showToast('讀不到拖進來的檔案', 'error')
      return
    }
    const seq = projectSeq
    try {
      const result = await call(
        electronAPI.workspace.importDropped(project.id, toDir, paths),
        '加不進去'
      )
      if (!isCurrentProject(project, seq)) return
      if (toDir) expanded.add(toDir)
      await renderTree(project, seq)
      const n = Number(result?.imported) || 0
      if (n) showToast(n === 1 ? '已加入 1 個項目' : `已加入 ${n} 個項目`)
    } catch {
      // call() 已經 toast
    }
    return
  }
  const list = dragging
  const canDrop = list.length > 0 && canDropInto(toDir)
  dragging = []
  draggingAbs = new Set()
  if (!canDrop) return

  const seq = projectSeq
  let moved = 0
  for (const rel of list) {
    try {
      const to = await call(electronAPI.workspace.moveEntry(project.id, rel, toDir), '搬不過去')
      retargetTabs(project.id, rel, to.rel)
      moved += 1
    } catch {
      break
    }
    expanded.delete(rel)
  }
  if (!isCurrentProject(project, seq)) return
  if (toDir) expanded.add(toDir)
  selected = new Set()
  await renderTree(project, seq)
  if (moved) showToast(moved > 1 ? `已搬移 ${moved} 個項目` : '已搬移')
}

/**
 * 目前畫面上看得到的列（DOM 順序就是視覺順序）。
 * @returns {HTMLElement[]}
 */
function treeRows() {
  return el.tree ? Array.from(el.tree.querySelectorAll('.ws-tree-row')) : []
}

/**
 * roving tabindex：整棵樹只有一列是 `tabindex=0`。
 * @param {HTMLElement | null} row
 */
function setTreeCursor(row) {
  for (const other of treeRows()) other.tabIndex = other === row ? 0 : -1
}

/** 樹重畫之後把「可以 Tab 進來」的那一列補回去（沒有就是第一列） */
function resetTreeCursor() {
  const rows = treeRows()
  if (!rows.length) return
  const active = document.activeElement instanceof HTMLElement
    ? document.activeElement.closest('.ws-tree-row')
    : null
  if (active && el.tree?.contains(active)) {
    setTreeCursor(active)
    return
  }
  if (rows.some((row) => row.tabIndex === 0)) return
  const open = rows.find((row) => row.classList.contains('is-open'))
  setTreeCursor(open || rows[0])
}

/**
 * 照 VS Code／Orca 的樹狀導覽：上下走「看得到的那幾列」，
 * 右鍵展開或走進第一個子項、左鍵收合或退回父層。
 *
 * @param {KeyboardEvent} event
 */
function onTreeKeydown(event) {
  if (onTreeClipboardKey(event)) return
  const rows = treeRows()
  if (!rows.length) return
  const current = /** @type {HTMLElement | null} */ (
    document.activeElement && document.activeElement.closest('.ws-tree-row')
  )
  const at = current ? rows.indexOf(current) : -1
  /** @param {number} index */
  const go = (index) => {
    const target = rows[Math.max(0, Math.min(rows.length - 1, index))]
    if (!target) return
    setTreeCursor(target)
    target.focus()
    target.scrollIntoView({ block: 'nearest' })
  }

  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      go(at + 1)
      return
    case 'ArrowUp':
      event.preventDefault()
      go(at === -1 ? rows.length - 1 : at - 1)
      return
    case 'Home':
      event.preventDefault()
      go(0)
      return
    case 'End':
      event.preventDefault()
      go(rows.length - 1)
      return
    case 'ArrowRight': {
      if (!current) return
      event.preventDefault()
      if (current.dataset.dir !== '1') return
      if (current.getAttribute('aria-expanded') === 'true') go(at + 1)
      else current.click()
      return
    }
    case 'ArrowLeft': {
      if (!current) return
      event.preventDefault()
      if (current.dataset.dir === '1' && current.getAttribute('aria-expanded') === 'true') {
        current.click()
        return
      }
      const depth = Number(current.dataset.depth || 0)
      for (let i = at - 1; i >= 0; i -= 1) {
        if (Number(rows[i].dataset.depth || 0) < depth) {
          go(i)
          return
        }
      }
      return
    }
    // 列是 `<div role="treeitem">` 不是 `<button>`（button 撐不出樹的縮排與拖曳），
    // 所以 Enter／Space 要自己補：少了它，鍵盤走得到那一列卻打不開檔案。
    case 'Enter':
    case ' ':
      if (!current) return
      event.preventDefault()
      current.click()
      return
    case 'F2': {
      const project = currentProject()
      const rel = current?.dataset.rel
      if (!project || !rel) return
      event.preventDefault()
      void renameEntry(project, { rel, name: rel.split('/').pop() || rel, dir: current.dataset.dir === '1' })
      return
    }
    default:
  }
}

// ===== 目前開著的檔案 =====

/**
 * 標出「編輯器現在開的是樹上的哪一個檔案」，看不到的話把它的上層展開再捲過去。
 *
 * 事件由 `ws-tabs.js` 在切分頁時發（**不是 import**：workspace-page 已經
 * import 了 ws-tabs，反過來再 import 就繞成一個圈）。
 *
 * @param {string} projectId
 * @param {string} rel
 */
async function markOpenFile(projectId, rel, asDir = false) {
  if (!asDir) openRel = rel
  const project = currentProject()
  if (!project || project.id !== projectId || !el.tree) return
  for (const row of treeRows()) {
    row.classList.toggle('is-open', row.dataset.rel === rel && row.dataset.dir !== '1')
  }
  if (!rel) return
  const isDir = (row) => asDir ? row.dataset.dir === '1' : row.dataset.dir !== '1'
  let hit = treeRows().find((row) => row.dataset.rel === rel && isDir(row))
  if (!hit) {
    // 藏在還沒展開的資料夾裡：把它的每一層祖先打開再重畫一次
    const parts = rel.split('/').filter(Boolean)
    let acc = ''
    let grew = false
    const last = asDir ? parts.length : parts.length - 1
    for (let i = 0; i < last; i += 1) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]
      if (!expanded.has(acc)) {
        expanded.add(acc)
        grew = true
      }
    }
    if (!grew) return
    await renderTree(project, projectSeq)
    hit = treeRows().find((row) => row.dataset.rel === rel && isDir(row))
  }
  if (!hit) return
  if (!asDir) hit.classList.add('is-open')
  setTreeCursor(hit)
  hit.scrollIntoView({ block: 'nearest' })
}

/**
 * 檔案樹的右鍵選單。**新增一律建在「這一列所在的資料夾」底下**——
 * 在檔案上按右鍵時是它的父資料夾，在資料夾上按時就是它自己。
 *
 * @param {{ id: string, name: string }} project
 * @param {{ name: string, rel: string, dir: boolean }} entry
 * @param {MouseEvent} event
 */
async function openTreeMenu(project, entry, event) {
  event.preventDefault()
  // 右鍵按在選取範圍外＝使用者在講這一列，把選取換成它（比照檔案總管）
  if (!selected.has(entry.rel)) setSelection([entry.rel])
  const clip = clipMenuItems(project, [...selected], dropDirOf(entry), await clipboardCount())
  if (selected.size > 1) {
    const many = [...selected]
    showMenu({ x: event.clientX, y: event.clientY }, [
      ...clip,
      { sep: true },
      { label: `複製 ${many.length} 條相對路徑`, onSelect: () => void copyPath(many.join(NEWLINE)) },
      { label: `刪除這 ${many.length} 個`, danger: true, onSelect: () => void removeMany(project, many) }
    ])
    return
  }
  const parent = entry.dir ? entry.rel : entry.rel.split('/').slice(0, -1).join('/')
  // 執行那幾項擺最上面
  const run = entry.dir ? [] : [
    ...(isTerminalRunnable(entry.rel)
      ? [{ label: '在終端機執行', onSelect: () => void runInTerminal(entry.rel) }]
      : []),
    { label: '用預設程式開啟', onSelect: () => void openWithSystem(project.id, entry.rel) },
    { sep: true }
  ]
  showMenu({ x: event.clientX, y: event.clientY }, [
    ...run,
    { label: '新增檔案', onSelect: () => void createEntry(project, parent, false) },
    { label: '新增資料夾', onSelect: () => void createEntry(project, parent, true) },
    { label: '重新命名（F2）', onSelect: () => void renameEntry(project, entry) },
    { sep: true },
    ...clip,
    { sep: true },
    { label: '複製相對路徑', onSelect: () => void copyPath(entry.rel) },
    { label: '在檔案頁顯示', onSelect: () => void revealEntry(project, entry.rel, entry.dir) },
    { label: `刪除「${entry.name}」`, danger: true, onSelect: () => void removeEntry(project, entry) }
  ])
}

/**
 * 檔案樹空白處（列以外）的右鍵選單：東西一律建在專案根目錄。
 * @param {MouseEvent} event
 */
async function openTreeBlankMenu(event) {
  if (/** @type {HTMLElement} */ (event.target).closest?.('.ws-tree-row')) return
  const project = currentProject()
  if (!project) return
  event.preventDefault()
  setSelection([])
  const paste = clipMenuItems(project, [], '', await clipboardCount())
  showMenu({ x: event.clientX, y: event.clientY }, [
    { label: '新增檔案', onSelect: () => void createEntry(project, '', false) },
    { label: '新增資料夾', onSelect: () => void createEntry(project, '', true) },
    ...paste,
    { label: '重新命名專案', onSelect: () => void renameProjectInline(project) },
    { label: '重新整理', onSelect: () => void renderTree() },
    { sep: true },
    { label: '複製專案路徑', onSelect: () => void copyPath(project.path) },
    { label: '在檔案頁開啟', onSelect: () => void revealProject() }
  ])
}

/** 就地改檔案樹上方那個專案名稱 @param {{ id: string, name: string }} project */
async function renameProjectInline(project) {
  if (!el.filesProject) return
  const name = await editInline(el.filesProject, { value: project.name, label: '專案名稱' })
  try {
    if (name) {
      await call(electronAPI.workspace.renameProject(project.id, name.slice(0, 60)), '改名失敗')
      await reloadList()
    }
  } catch {
    // call() 已經提示過了
  }
  await renderTree()
}

/**
 * 新東西要插在哪一塊：根目錄＝整棵樹；子資料夾先展開，插在它的子節點最前面。
 * @param {{ id: string }} project
 * @param {string} relDir
 * @param {number} seq
 * @returns {Promise<HTMLElement | null>}
 */
async function folderHost(project, relDir, seq) {
  if (!relDir) return el.tree
  const find = () => treeRows().find((row) => row.dataset.rel === relDir)
  if (find()?.getAttribute('aria-expanded') !== 'true') {
    expanded.add(relDir)
    await renderTree(project, seq)
  }
  const row = find()
  return row && isCurrentProject(project, seq) ? takeChildren(row) : null
}

/**
 * @param {{ id: string }} project
 * @param {string} relDir 建在哪個資料夾（空字串＝專案根目錄）
 * @param {boolean} dir
 */
/** 新增檔案／資料夾時，還沒打字就點到別處要等多久才取消（連按兩下「新增」不會吃掉第一格） */
const CREATE_BLUR_GRACE_MS = 1500
/** 正在等使用者打名字的「新增」那一列（同時只會有一列） @type {HTMLElement | null} */
let pendingCreateRow = null

async function createEntry(project, relDir, dir) {
  // 已經有一列新增在等名字：連按第二下就回到那一格，不取消它、也不再開一格
  const pendingInput = /** @type {HTMLInputElement | null} */ (pendingCreateRow?.isConnected ? pendingCreateRow.querySelector('input') : null)
  if (pendingInput) {
    pendingInput.focus()
    return
  }
  const seq = projectSeq
  const host = await folderHost(project, relDir, seq)
  if (!host) return
  // 先畫一列空白的，就地打名字（比照檔案總管，不跳對話框）
  const depth = relDir ? relDir.split('/').length : 0
  const row = document.createElement('div')
  row.className = dir ? 'ws-tree-row is-dir is-editing' : 'ws-tree-row is-editing'
  row.style.paddingLeft = `${8 + depth * 12}px`
  const caret = document.createElement('span')
  caret.className = 'ws-tree-caret'
  caret.textContent = dir ? '▸' : ''
  const slot = document.createElement('span')
  slot.className = 'ws-tree-name'
  row.append(caret, slot)
  host.prepend(row)
  row.scrollIntoView({ block: 'nearest' })
  // 已經在跑的重畫（監看每秒一次）醒來會把這列空白的當成多餘的刪掉：先作廢它
  treeSeq += 1
  pendingCreateRow = row
  let name = null
  try {
    name = await editInline(slot, { label: dir ? '新資料夾的名稱' : '新檔案的名稱', emptyBlurGraceMs: CREATE_BLUR_GRACE_MS })
  } finally {
    if (pendingCreateRow === row) pendingCreateRow = null
  }
  row.remove()
  if (name === null) {
    await renderTree(project, seq)
    return
  }
  try {
    const made = await call(
      electronAPI.workspace.createEntry(project.id, relDir, name, dir),
      dir ? '建不了資料夾' : '建不了檔案'
    )
    if (!isCurrentProject(project, seq)) return
    if (relDir) expanded.add(relDir)
    await renderTree(project, seq)
    if (isCurrentProject(project, seq) && !made.dir) await openEditorTab(project, made.rel)
  } catch {
    // call() 已經提示過了；補上打字期間延後的重畫
    void renderTree(project, seq)
  }
}

/**
 * @param {{ id: string }} project
 * @param {{ name: string, rel: string }} entry
 */
async function renameEntry(project, entry) {
  const row = treeRows().find((item) => item.dataset.rel === entry.rel)
  const slot = /** @type {HTMLElement | null} */ (row?.querySelector('.ws-tree-name') || null)
  if (!slot) return
  const seq = projectSeq
  // 同 createEntry：作廢跑到一半的重畫，不然它醒來會把名稱格連輸入框一起換掉
  treeSeq += 1
  const name = await editInline(slot, { value: entry.name, selectBase: !entry.dir, label: '新的名稱' })
  if (name === null) {
    await renderTree(project, seq)
    return
  }
  try {
    const renamed = await call(electronAPI.workspace.renameEntry(project.id, entry.rel, name), '改名失敗')
    // 開著的分頁要跟著換到新路徑，不然存檔會把舊名字重新建出來
    retargetTabs(project.id, entry.rel, renamed.rel)
    if (!isCurrentProject(project, seq)) return
    expanded.delete(entry.rel)
    await renderTree(project, seq)
  } catch {
    // call() 已經提示過了；補上打字期間延後的重畫
    void renderTree(project, seq)
  }
}

/**
 * 刪除是唯一會弄丟東西的操作，所以**一定要二次確認**，而且訊息裡要寫出名字
 * （右鍵按錯一列的成本太高）。
 *
 * @param {{ id: string }} project
 * @param {{ name: string, rel: string, dir: boolean }} entry
 */
async function removeEntry(project, entry) {
  const what = entry.dir ? '這個資料夾與裡面所有東西' : '這個檔案'
  const yes = await askConfirm(`確定要刪除 ${entry.rel} 嗎？`, {
    desc: `會刪掉${what}，而且救不回來。`,
    confirmText: '刪除',
    danger: true
  })
  if (!yes) return
  const seq = projectSeq
  try {
    await deleteOrExplain(electronAPI.workspace.removeEntry(project.id, entry.rel))
    if (!isCurrentProject(project, seq)) return
    expanded.delete(entry.rel)
    await renderTree(project, seq)
    showToast(`已刪除 ${entry.name}`)
  } catch {
    // call() 已經提示過了
  }
}

/**
 * 批次刪除。**只確認一次**（一次列出全部），但訊息裡要寫清楚有幾個、頭幾個是誰——
 * 一個一個問會讓人閉著眼睛連按，那比不問還糟。
 *
 * @param {{ id: string, name: string }} project
 * @param {string[]} rels
 */
async function removeMany(project, rels) {
  const preview = rels.slice(0, 8).join(NEWLINE)
  const more = rels.length > 8 ? `${NEWLINE}…還有 ${rels.length - 8} 個` : ''
  const yes = await askConfirm(`確定要刪除這 ${rels.length} 個嗎？`, {
    desc: `救不回來。${NEWLINE}${NEWLINE}${preview}${more}`,
    confirmText: '刪除',
    danger: true
  })
  if (!yes) return
  const seq = projectSeq
  let done = 0
  for (const rel of rels) {
    try {
      await deleteOrExplain(electronAPI.workspace.removeEntry(project.id, rel))
      done += 1
    } catch {
      break
    }
    expanded.delete(rel)
  }
  if (!isCurrentProject(project, seq)) return
  selected = new Set()
  await renderTree(project, seq)
  if (done) showToast(`已刪除 ${done} 個`)
}

/**
 * @param {string} rel
 */
async function copyPath(rel) {
  try {
    await navigator.clipboard.writeText(rel)
    showToast('已複製路徑')
  } catch {
    showToast('複製不了路徑', 'error')
  }
}

/**
 * 用 App 的「檔案」頁開：資料夾進去，檔案進上一層並選起來。路徑仍由 main 驗過才給。
 * @param {{ id: string }} project
 * @param {string} rel
 * @param {boolean} [dir]
 */
async function revealEntry(project, rel, dir = true) {
  try {
    const full = await call(electronAPI.workspace.reveal(project.id, rel), '開不了這個位置')
    await openInFilesPage(full, dir ? 'dir' : 'file')
  } catch {
    // call() 已經提示過了
  }
}

// ===== 跟檔案頁共用的剪貼簿 =====
// 剪下／複製放進檔案頁那份剪貼簿（main 的 explorer `clip`）：檔案頁、別的專案的檔案樹都貼得到，
// 反過來檔案頁剪下／複製的東西也貼得進專案。真正搬檔走檔案頁的操作中心（撞名改名、有進度條）。

/** 檔案頁剪貼簿裡有幾項；讀不到當 0，選單照樣開 */
async function clipboardCount() {
  try {
    const res = await electronAPI.explorer.clipboardState()
    return res && res.ok ? Number(res.data && res.data.count) || 0 : 0 // -1＝系統剪貼簿有檔案
  } catch {
    return 0
  }
}

/**
 * @param {{ id: string }} project
 * @param {string[]} rels 空陣列＝只給「貼上」
 * @param {string} toDir 貼到哪個資料夾
 * @param {number} count 剪貼簿目前幾項
 */
function clipMenuItems(project, rels, toDir, count) {
  const items = rels.length ? [
    { label: '剪下（Ctrl+X）', onSelect: () => void clipEntries(project, rels, 'cut') },
    { label: '複製（Ctrl+C）', onSelect: () => void clipEntries(project, rels, 'copy') }
  ] : []
  // count -1＝Windows 檔案總管複製的（main 只知道有，不知道幾個）
  const label = count > 0 ? `貼上 ${count} 個項目（Ctrl+V）` : count < 0 ? '貼上 Windows 複製的檔案（Ctrl+V）' : '貼上（Ctrl+V）'
  return [...items, { label, disabled: !count, onSelect: () => requestPaste(project, toDir) }]
}

/**
 * @param {{ id: string }} project
 * @param {string[]} rels
 * @param {'cut'|'copy'} mode
 */
async function clipEntries(project, rels, mode) {
  try {
    const full = []
    for (const rel of rels.slice(0, 50)) {
      full.push(await call(electronAPI.workspace.reveal(project.id, rel), '找不到這個項目'))
    }
    await call(electronAPI.explorer.setClipboard(full, mode), '無法放入剪貼簿')
    showToast(mode === 'cut' ? '已剪下，可到檔案頁或其他專案貼上' : '已複製，可到檔案頁或其他專案貼上')
  } catch {
    // call() 已經提示過了
  }
}

/**
 * File 物件 → 絕對路徑（拖放、paste 事件共用）
 * @param {FileList | File[] | null | undefined} files
 * @returns {string[]}
 */
function filePaths(files) {
  const out = []
  for (const file of Array.from(files ?? [])) {
    try {
      const abs = electronAPI.getPathForFile(file)
      if (abs) out.push(abs)
    } catch {
      // 單一檔案轉不出路徑就跳過
    }
  }
  return out
}

/** @type {{ project: { id: string, name: string }, toDir: string } | null} */
let pendingPaste = null

/**
 * 貼上：先請 main 對這一頁跑一次「貼上」，paste 事件才拿得到 Windows 檔案總管複製的整份清單；
 * 等不到事件就照 App 剪貼簿貼。要用哪一份由 main 判斷（看誰比較新）。
 * @param {{ id: string, name: string }} project
 * @param {string} toDir
 */
function requestPaste(project, toDir) {
  const job = { project, toDir }
  pendingPaste = job
  void electronAPI.workspace.triggerPaste().catch(() => {})
  window.setTimeout(() => {
    if (pendingPaste !== job) return
    pendingPaste = null
    void pasteInto(project, toDir, [])
  }, 600)
}

/** @param {ClipboardEvent} event */
function onDocumentPaste(event) {
  const job = pendingPaste
  if (!job) return
  pendingPaste = null
  event.preventDefault()
  event.stopPropagation()
  void pasteInto(job.project, job.toDir, filePaths(event.clipboardData?.files))
}

/**
 * @param {{ id: string, name: string }} project
 * @param {string} toDir
 * @param {string[]} systemPaths
 */
async function pasteInto(project, toDir, systemPaths) {
  const seq = projectSeq
  try {
    const done = await call(electronAPI.workspace.pasteClipboard(project.id, toDir, systemPaths), '貼上失敗')
    if (!isCurrentProject(project, seq)) return
    if (toDir) expanded.add(toDir)
    await renderTree(project, seq)
    const n = Array.isArray(done && done.paths) ? done.paths.length : 0
    if (done?.warning) showToast(done.warning, 'error')
    else if (n) showToast(`已${done.mode === 'cut' ? '搬入' : '貼上'} ${n} 個項目`)
  } catch {
    // call() 已經提示過了
  }
}

/**
 * 檔案樹的 Ctrl+C／X／V。就地改名的輸入框裡不攔（那是在複製文字）。
 * @param {KeyboardEvent} event
 * @returns {boolean} 有沒有處理
 */
function onTreeClipboardKey(event) {
  const key = event.key.toLowerCase()
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || !['c', 'x', 'v'].includes(key)) return false
  const target = /** @type {HTMLElement} */ (event.target)
  if (target.closest?.('input, textarea, [contenteditable="true"]')) return false
  const project = currentProject()
  if (!project) return false
  const current = /** @type {HTMLElement | null} */ (target.closest?.('.ws-tree-row'))
  event.preventDefault()
  if (key === 'v') {
    const rel = current?.dataset.rel || ''
    requestPaste(project, rel ? dropDirOf({ rel, dir: current?.dataset.dir === '1' }) : '')
    return true
  }
  const rels = selected.size ? [...selected] : current?.dataset.rel ? [current.dataset.rel] : []
  if (rels.length) void clipEntries(project, rels, key === 'x' ? 'cut' : 'copy')
  return true
}

// ===== 專案內搜尋 =====

/**
 * @param {'name'|'content'} [mode]
 */
function setSearchMode(mode) {
  searchMode = mode === 'content' ? 'content' : 'name'
  const nameBtn = document.getElementById('wsSearchModeName')
  const contentBtn = document.getElementById('wsSearchModeContent')
  nameBtn?.classList.toggle('is-on', searchMode === 'name')
  contentBtn?.classList.toggle('is-on', searchMode === 'content')
  nameBtn?.setAttribute('aria-pressed', searchMode === 'name' ? 'true' : 'false')
  contentBtn?.setAttribute('aria-pressed', searchMode === 'content' ? 'true' : 'false')
  const input = /** @type {HTMLInputElement | null} */ (el.searchInput)
  if (input) {
    if (searchMode === 'name') {
      input.placeholder = '找檔名…'
      input.setAttribute('aria-label', '搜尋檔名')
    } else {
      input.placeholder = '找檔案內容…（至少兩個字）'
      input.setAttribute('aria-label', '搜尋內容')
    }
  }
  // 換一邊就是換一種結果：舊的先收掉，有字就重搜；游標留在搜尋框，接著打就好
  el.searchResults?.replaceChildren()
  if (filesView !== 'search') return
  input?.focus()
  if (input?.value.trim()) queueSearch()
}

/**
 * 打字時節流 300ms 再送——每個鍵都去掃一次磁碟等於一直在做白工。
 */
function queueSearch() {
  window.clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => void runSearch(), 300)
}

async function runSearch() {
  const project = currentProject()
  const projectToken = projectSeq
  const input = /** @type {HTMLInputElement | null} */ (el.searchInput)
  if (!isCurrentProject(project, projectToken) || !input || !el.searchResults) return
  const query = input.value.trim()
  // 先換世代：字刪到不足長度時，還在路上的舊搜尋也要作廢
  const seq = searchSeq + 1
  searchSeq = seq
  const minLen = searchMode === 'name' ? 1 : 2
  if (query.length < minLen) {
    el.searchResults.replaceChildren()
    return
  }
  el.searchResults.replaceChildren(note('搜尋中…'))
  let found
  try {
    found = await call(
      electronAPI.workspace.search(project.id, query, false, searchMode),
      '搜尋失敗'
    )
  } catch {
    if (seq === searchSeq && isCurrentProject(project, projectToken)) el.searchResults.replaceChildren()
    return
  }
  if (seq !== searchSeq || !isCurrentProject(project, projectToken)) return // 已經有更新的一輪了，這份結果作廢
  renderSearchHits(project, found)
}

/**
 * @param {string} text
 * @returns {HTMLElement}
 */
function note(text) {
  const p = document.createElement('p')
  p.className = 'ws-tree-note'
  p.textContent = text
  return p
}

/**
 * @param {{ id: string, name: string }} project
 * @param {{ query: string, mode?: string, hits: Array<{ rel: string, line: number, text: string, kind?: string }>, truncated: boolean, scanned: number }} found
 */
function renderSearchHits(project, found) {
  const host = el.searchResults
  if (!host) return
  host.replaceChildren()
  const byName = found.mode === 'name' || found.hits.some((h) => h.kind === 'name')
  if (!found.hits.length) {
    host.appendChild(note(
      byName
        ? `掃了 ${found.scanned} 個檔案，沒有符合的檔名。`
        : `掃了 ${found.scanned} 個檔案，沒有找到。`
    ))
    if (found.truncated) host.appendChild(note('檔案太多，沒有全部掃完。'))
    return
  }
  for (const hit of found.hits) {
    const nameHit = hit.kind === 'name' || byName
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'ws-search-hit'
    row.title = nameHit ? hit.rel : `${hit.rel}:${hit.line}`
    const where = document.createElement('span')
    where.className = 'ws-search-where'
    where.textContent = nameHit ? hit.rel : `${hit.rel}:${hit.line}`
    row.append(where)
    if (!nameHit) {
      const text = document.createElement('span')
      text.className = 'ws-search-text'
      text.textContent = hit.text.trim()
      row.append(text)
    }
    row.addEventListener('click', () => {
      if (nameHit) void openEditorTab(project, hit.rel, 0)
      else void openEditorTab(project, hit.rel, hit.line)
    })
    host.appendChild(row)
  }
  if (found.truncated) {
    host.appendChild(note(found.hits.length >= SEARCH_MAX_HITS ? '命中太多，只列出前面一部分。' : '檔案太多，沒有全部掃完。'))
  }
}

// ===== 本機 Port =====

const PORTS_POLL_MS = 5000
let portsOpen = false
let portsTimer = 0
let portsLoaded = false
let lastPortsKey = ''

/**
 * 抽屜打開時立刻查一次並定時自動更新，收起來就停；畫面上不留手動重新整理鈕。
 * @param {boolean} next
 */
export function setPortsOpen(next) {
  portsOpen = Boolean(next)
  window.clearInterval(portsTimer)
  portsTimer = 0
  if (!portsOpen) return
  void renderPorts()
  portsTimer = window.setInterval(() => {
    if (portsOpen && !document.hidden) void renderPorts({ silent: true })
  }, PORTS_POLL_MS)
}

/**
 * 這台機器正在聽的本機 TCP 埠。跟專案無關，與資源佔用整合在底下額度條的「Port · 資源」抽屜——
 * dev server 起來之後點一下就用內建瀏覽器開。
 * @param {{ silent?: boolean }} [options]
 */
export async function renderPorts({ silent = false } = {}) {
  const host = el.portList
  if (!host) return
  if (!portsLoaded && !silent) host.replaceChildren(note('查詢中…'))
  let ports
  try {
    ports = await call(electronAPI.workspace.listPorts(), '查不到 Port')
  } catch {
    if (!portsLoaded) host.replaceChildren()
    return
  }
  const key = JSON.stringify(ports)
  if (portsLoaded && key === lastPortsKey) return
  portsLoaded = true
  lastPortsKey = key
  host.replaceChildren()
  if (!ports.length) {
    host.appendChild(note('現在沒有本機服務在監聽。'))
    return
  }
  // 開得起來的網頁擺上面；其他服務（資料庫、系統服務…）只列出來，點了也開不起來
  const groups = [
    ['網頁', ports.filter((item) => item.web)],
    ['其他服務', ports.filter((item) => !item.web)]
  ]
  for (const [title, rows] of groups) {
    if (!rows.length) continue
    const head = document.createElement('div')
    head.className = 'ws-port-group'
    head.textContent = `${title}（${rows.length}）`
    host.appendChild(head)
    for (const item of rows) host.appendChild(portRow(item))
  }
}

/**
 * @param {{ port: number, pid: number, process: string, web: boolean }} item
 * @returns {HTMLElement}
 */
function portRow(item) {
  const row = document.createElement('div')
  row.className = item.web ? 'ws-port-row' : 'ws-port-row is-static'
  const port = document.createElement('span')
  port.className = 'ws-port-num'
  port.textContent = String(item.port)
  const name = document.createElement('span')
  name.className = 'ws-port-proc'
  name.textContent = item.process || `PID ${item.pid}`
  row.append(port, name)
  if (!item.web) return row
  const open = document.createElement('button')
  open.type = 'button'
  open.className = 'btn btn-secondary btn-sm ws-port-open'
  open.textContent = '開啟'
  open.title = `用內建瀏覽器開 http://127.0.0.1:${item.port}`
  open.addEventListener('click', () => void openBrowserTab(`http://127.0.0.1:${item.port}`))
  row.append(open)
  return row
}

/** 用 App 的「檔案」頁開這個專案的根目錄。 */
async function revealProject() {
  const project = currentProject()
  if (project) await revealEntry(project, '', true)
}

// ===== Git =====

/** 狀態字母 → 中文標籤（`.` 代表這一側沒有變動） */
// `?`（未追蹤）故意只寫一個字：那一組的標題已經寫著「未追蹤」，每一列再寫三個字
// 只會把檔名的空間吃掉（面板只有 280px）。
const GIT_LABELS = { M: '改', A: '新', D: '刪', R: '改名', C: '複製', U: '衝突', '?': '新' }

/** 相對時間（log 列用）；只到「天」就夠，再舊直接給日期 */
function gitTimeOf(at) {
  const date = new Date(at * 1000)
  const diff = Date.now() - date.getTime()
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return '剛剛'
  if (minutes < 60) return `${minutes} 分鐘前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小時前`
  const days = Math.floor(hours / 24)
  if (days < 14) return `${days} 天前`
  return date.toISOString().slice(0, 10)
}

/**
 * 一條相對路徑拆成「檔名」與「它在哪個資料夾」。
 *
 * 面板很窄（280px），整條路徑印出來只會看到一串省略號中間的目錄名，
 * 真正要認的檔名反而被擠掉。拆成兩段之後檔名永遠在最左邊。
 *
 * @param {string} relPath
 * @returns {{ name: string, dir: string }}
 */
function splitGitPath(relPath) {
  const text = String(relPath || '')
  const cut = text.lastIndexOf('/')
  return cut < 0 ? { name: text, dir: '' } : { name: text.slice(cut + 1), dir: text.slice(0, cut) }
}

/**
 * 一列右邊的 `+12 −3`。兩個都是 0（或根本沒數字）就整個不畫——
 * 印一個「+0 −0」只是佔位，讀的人還得停下來想那是什麼意思。
 *
 * @param {{ added?: number, removed?: number, binary?: boolean }} file
 * @returns {HTMLElement | null}
 */
function gitLineCounts(file) {
  if (file.binary) return null
  const added = Number(file.added) || 0
  const removed = Number(file.removed) || 0
  if (!added && !removed) return null
  const wrap = document.createElement('span')
  wrap.className = 'ws-git-lines'
  wrap.title = file.title || `新增 ${added} 行、刪除 ${removed} 行`
  if (added) {
    const plus = document.createElement('span')
    plus.className = 'ws-git-added'
    plus.textContent = `+${added}`
    wrap.appendChild(plus)
  }
  if (removed) {
    const minus = document.createElement('span')
    minus.className = 'ws-git-removed'
    minus.textContent = `−${removed}`
    wrap.appendChild(minus)
  }
  return wrap
}

/**
 * 某一列該看哪一份行數：「暫存區」看 `diff --cached`，其餘（變更／未追蹤／衝突）看工作區那份。
 * main 那邊分開算（`git.attachLineCounts`），同一個檔案出現在兩組時各印各的。
 *
 * @param {{ added?: number, removed?: number, binary?: boolean, stagedAdded?: number, stagedRemoved?: number, stagedBinary?: boolean }} file
 * @param {'staged' | 'worktree' | 'untracked' | 'conflict'} side
 */
function gitSideLines(file, side) {
  if (side === 'staged') {
    return { added: file.stagedAdded, removed: file.stagedRemoved, binary: file.stagedBinary, title: '已暫存的增刪（跟上一次提交比）' }
  }
  const title = side === 'untracked' ? '新檔案的行數' : '還沒暫存的增刪'
  return { added: file.added, removed: file.removed, binary: file.binary, title }
}

/**
 * 一組檔案的總增刪。二進位與沒有數字的不算。
 * 兩個都是 0 就回 null，呼叫端不要畫「+0 −0」。
 *
 * @param {Array<{ added?: number, removed?: number, binary?: boolean }>} files
 * @returns {{ added: number, removed: number } | null}
 */
function gitLineTotals(files) {
  let added = 0
  let removed = 0
  for (const file of files) {
    if (file.binary) continue
    added += Number(file.added) || 0
    removed += Number(file.removed) || 0
  }
  if (!added && !removed) return null
  return { added, removed }
}

/**
 * Git 面板的圖示鈕（每一列與每組標題共用）。
 * **常駐、平常淡一點**，不做「hover 才出現」：鍵盤與觸控會完全按不到。
 * @param {string} icon `ws-tool-icons.js` 的名字
 * @param {string} title
 * @param {(btn: HTMLButtonElement) => void} handler
 * @returns {HTMLButtonElement}
 */
function gitAct(icon, title, handler) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'ws-git-act'
  btn.title = title
  btn.setAttribute('aria-label', title)
  const svg = toolIcon(icon)
  if (svg) btn.appendChild(svg)
  btn.addEventListener('click', (event) => {
    event.stopPropagation()
    handler(btn)
  })
  return btn
}

/**
 * 捨棄救不回來：第一下變「確定？」，3 秒內再按才真的做（跟聊天刪除同一套）。
 * @param {HTMLButtonElement} btn
 * @param {() => void} run
 */
function armGitDiscard(btn, run) {
  if (btn.dataset.armed === '1') {
    run()
    return
  }
  const icon = [...btn.childNodes]
  btn.dataset.armed = '1'
  btn.textContent = '確定？'
  btn.classList.add('is-armed')
  window.setTimeout(() => {
    btn.dataset.armed = ''
    btn.replaceChildren(...icon)
    btn.classList.remove('is-armed')
  }, 3000)
}

/**
 * 檔名＋（撞名或明講要）所在資料夾。
 * @param {string} relPath
 * @param {boolean} withDir
 * @returns {HTMLElement}
 */
function gitFileName(relPath, withDir) {
  const { name: fileName, dir } = splitGitPath(relPath)
  const name = document.createElement('span')
  name.className = 'ws-git-name'
  const base = document.createElement('span')
  base.className = 'ws-git-basename'
  base.textContent = fileName
  name.appendChild(base)
  if (dir && withDir) {
    const parent = document.createElement('span')
    parent.className = 'ws-git-dir'
    parent.textContent = dir
    name.appendChild(parent)
  }
  return name
}

/**
 * Git 面板的一列（排法照 VS Code）：檔名、增刪行數、動作圖示，最右邊是狀態。
 * `side` 決定動作：staged（取消暫存）、worktree／untracked（捨棄、暫存）、conflict（解決了）。
 *
 * @param {{ id: string }} project
 * @param {{ path: string, index: string, worktree: string, from: string, added?: number, removed?: number, binary?: boolean }} file
 * @param {'staged' | 'worktree' | 'untracked' | 'conflict'} side
 * @param {Set<string>} [ambiguous] 這份清單裡撞名的檔名（只有這些列會印出所在資料夾）
 * @returns {HTMLElement}
 */
function gitRow(project, file, side, ambiguous) {
  const letter = side === 'staged' ? file.index : file.worktree
  const kind = letter === '?' ? 'untracked' : letter.toLowerCase()
  const row = document.createElement('div')
  row.className = 'ws-git-row'
  if (letter === 'D') row.classList.add('is-deleted')
  row.title = file.from ? `${file.from} → ${file.path}` : file.path

  // 整列都點得到；裡面這顆真按鈕是給鍵盤用的（click 會冒泡到整列）
  const open = document.createElement('button')
  open.type = 'button'
  open.className = 'ws-git-open'
  // 目錄**只在檔名撞名時才印**（跟 VS Code 一樣），不然被截掉的會是真正要認的檔名
  open.appendChild(gitFileName(file.path, Boolean(ambiguous?.has(splitGitPath(file.path).name))))
  const counts = gitLineCounts(gitSideLines(file, side))
  if (counts) open.appendChild(counts)
  row.appendChild(open)
  row.addEventListener('click', () => void openDiffTab(project, file.path, side === 'staged'))

  const git = electronAPI.workspace
  // main 失敗回 { ok: false } 不會 throw：走 call() 才會跳出原因，不然按了沒反應也沒訊息
  const runGit = (btn, promise, message) => {
    btn.disabled = true
    void call(promise, message).catch(() => {}).finally(() => void repaintGit())
  }
  const stageBtn = (title, message) => (
    gitAct('git-stage', title, (btn) => runGit(btn, git.gitStage(project.id, file.path), message))
  )
  if (side === 'conflict') {
    // 衝突只給「解決了」（＝`git add`）：合併到一半按捨棄救不回來
    row.append(stageBtn('解決好了，標成已解決', '標成已解決失敗'))
  } else if (side === 'staged') {
    row.append(gitAct('git-unstage', '取消暫存', (btn) => (
      runGit(btn, git.gitUnstage(project.id, file.path), '取消暫存失敗')
    )))
  } else {
    const title = side === 'untracked' ? '刪掉這個新檔案（救不回來）' : '捨棄變更，退回上一次的版本（救不回來）'
    row.append(
      gitAct('git-discard', title, (btn) => (
        armGitDiscard(btn, () => runGit(btn, git.gitDiscard(project.id, file.path), '捨棄失敗'))
      )),
      stageBtn('暫存', '暫存失敗')
    )
  }

  const badge = document.createElement('span')
  badge.className = `ws-git-badge ws-git-${kind}`
  badge.textContent = GIT_LABELS[letter] || letter
  row.appendChild(badge)
  return row
}

/** 篩選框要到這麼多檔案才出現（少於這個數目直接用眼睛掃比較快） */
const GIT_FILTER_MIN_FILES = 8

/** 篩選框裡打的字（已經轉小寫）。切專案時會清掉。 */
let gitFilter = ''

/** 上一次讀到的 git status；篩選重畫時拿它，不重跑一次 `git status` */
let lastGitStatus = null

/** 變更清單現在畫的是哪一份。自動重讀讀到一樣的就不重畫，「確定？」按到一半才不會被洗掉 */
let gitPainted = ''
/** 重讀的世代編號：自動重讀跟按按鈕會疊在一起，慢回來的舊狀態不可以蓋掉新的 */
let gitSeq = 0

/**
 * 面板最上面那一行：分支名，以及還沒跟遠端同步的筆數（↑ 點了推送、↓ 點了拉取）。
 * 未提交的檔案數寫在下面各組標題上，這裡不重複。
 *
 * @param {{ branch?: string, upstream?: string, ahead?: number, behind?: number, unpushed?: number, files?: Array<object> }} status
 */
function paintGitBranch(status) {
  if (!el.gitBranch) return
  const name = document.createElement('span')
  name.className = 'ws-git-branch-name'
  name.textContent = status.branch || '（不在任何分支上）'
  el.gitBranch.replaceChildren(name)
  el.gitBranch.title = status.upstream ? `遠端分支：${status.upstream}` : '這個分支還沒有對應的遠端分支'

  const chip = (text, cls, title, run) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `ws-git-chip ${cls}`
    btn.textContent = text
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.addEventListener('click', () => void run())
    el.gitBranch.appendChild(btn)
  }
  const unpushed = unpushedOf(status)
  if (unpushed && status.branch) chip(`↑${unpushed}`, 'is-ahead', `${unpushed} 筆已提交、還沒推送，點一下推送`, pushCurrent)
  if (status.behind) chip(`↓${status.behind}`, 'is-behind', `遠端多了 ${status.behind} 筆，點一下拉取`, pullCurrent)
}

/** 已提交、還沒推送的筆數（沒有上游時 ahead 永遠是 0，要看 main 另外數的 unpushed） */
const unpushedOf = (status) => Number(status?.unpushed) || Number(status?.ahead) || 0

/** 暫存區有沒有東西（衝突不算：那是還沒解完） */
const isStagedFile = (f) => f.index !== '.' && f.index !== '?' && f.index !== 'U' && f.worktree !== 'U'

/** 主按鈕正在跑的動作（提交／推送／拉取）顯示的字；跑完前重畫不可以把它改回來 */
let gitBusy = ''

/**
 * 主按鈕只有一顆，照狀態換成現在該做的那件事（跟 VS Code 一樣）：
 * 有變更＝提交，提交完＝拉取／發布／推送，都沒有就不能按。
 * @param {{ branch?: string, files?: Array<object>, upstream?: string, unpushed?: number, ahead?: number, behind?: number } | null} status
 */
function paintGitActions(status) {
  const btn = /** @type {HTMLButtonElement | null} */ (el.gitMainBtn)
  if (!btn) return
  const action = gitMainAction(status)
  btn.textContent = gitBusy || action.text
  btn.title = action.title
  btn.disabled = Boolean(gitBusy) || !action.run
  btn.onclick = action.run ? () => void action.run() : null
}

/** @returns {{ text: string, title: string, run: (() => Promise<void>) | null }} */
function gitMainAction(status) {
  const files = status?.files || []
  const conflicts = files.filter((f) => f.index === 'U' || f.worktree === 'U').length
  const staged = files.filter(isStagedFile).length
  const unpushed = unpushedOf(status)
  if (conflicts) return { text: `先解決 ${conflicts} 個衝突`, title: '衝突改好後，按那一列的＋標成已解決', run: null }
  if (staged) return { text: `提交已暫存的 ${staged} 個檔案`, title: '只提交「已暫存」那一組（Ctrl+Enter）', run: commitStaged }
  if (files.length) return { text: `提交 ${files.length} 個檔案`, title: '全部變更一起提交（Ctrl+Enter）', run: commitStaged }
  if (status?.behind) return { text: `拉取 ↓${status.behind}`, title: `遠端多了 ${status.behind} 筆`, run: pullCurrent }
  if (status?.branch && !status.upstream) return { text: '發布分支', title: '這個分支還沒在遠端：推上去', run: pushCurrent }
  if (status?.branch && unpushed) return { text: `推送 ↑${unpushed}`, title: `把 ${unpushed} 筆提交推上遠端`, run: pushCurrent }
  return { text: '提交', title: '沒有變更', run: null }
}

/**
 * 跑一個主按鈕動作：期間按鈕鎖住並寫著正在做什麼，做完（不管成不成功）重讀一次。
 * @param {string} busy
 * @param {() => Promise<void>} run 失敗會丟錯（`call` 已經報過）
 */
async function runGitAction(busy, run) {
  if (gitBusy) return
  gitBusy = busy
  paintGitActions(lastGitStatus)
  try {
    await run()
  } catch {
    // call() 已經提示過了
  } finally {
    gitBusy = ''
    paintGitActions(lastGitStatus)
    await repaintGit()
  }
}

/** 動過 git 之後重讀，而且一定重畫（失敗時也要把鎖住的按鈕換回來）。 */
function repaintGit() {
  gitPainted = ''
  return renderGit()
}

async function renderGit() {
  const project = currentProject()
  if (!project || !el.gitFiles) return
  // 每一個會動到 git 的操作（暫存／取消／捨棄／提交／推送／拉取）
  // 最後都會回到這裡重畫，所以共用快取的失效點放這一個就夠。
  invalidateGitStatus()
  const seq = projectSeq
  const request = ++gitSeq
  let status
  try {
    status = await call(electronAPI.workspace.gitStatus(project.id), '讀不到 Git 狀態')
  } catch {
    return
  }
  // 讀取期間可能已經換過專案：畫下去等於把 A 的變更清單掛在 B 上
  if (!isCurrentProject(project, seq) || request !== gitSeq) return
  if (el.gitHub) {
    el.gitHub.hidden = !status.githubUrl
    el.gitHub.onclick = status.githubUrl
      ? () => void openBrowserTab(status.githubUrl)
      : null
  }
  el.panelGit?.classList.toggle('is-not-repo', !status.repo)
  if (!status.repo) {
    lastGitStatus = null
    gitPainted = ''
    if (el.gitBranch) {
      el.gitBranch.title = ''
      el.gitBranch.replaceChildren(document.createTextNode('這個資料夾沒有用 Git'))
    }
    if (el.gitFilter) el.gitFilter.hidden = true
    el.gitFiles.replaceChildren()
    el.gitLog?.replaceChildren()
    worktreeList?.clear()
    // 留著的話上一個專案的分支還列在那裡，會拿別的 repo 的分支名去比
    el.reviewRef?.replaceChildren()
    el.reviewFiles?.replaceChildren()
    reviewRef = ''
    return
  }
  lastGitStatus = status
  const key = JSON.stringify([project.id, status])
  if (key !== gitPainted) {
    gitPainted = key
    paintGitBranch(status)
    paintGitActions(status)
    paintGitFiles(project, status)
  }
  for (const name of Object.keys(GIT_SECTION_RENDER)) {
    if (name === 'worktree' && typeof gitSections.worktree !== 'boolean') void autoOpenWorktrees(project, seq)
    else renderGitSection(name)
  }
}

/** 下面三段各自的重讀。收起來的不讀（每次存檔都會走到這裡），展開的那一下才讀。 */
const GIT_SECTION_RENDER = {
  log: () => renderGitLog(),
  review: async () => {
    await renderBranches()
    if (reviewRef) await runCompare()
  },
  worktree: () => renderWorktrees()
}

/** @param {string} name */
function renderGitSection(name) {
  const open = document.querySelector(`.ws-git-sec[data-sec="${name}"] .ws-git-sec-toggle`)?.getAttribute('aria-expanded')
  if (open === 'true') void GIT_SECTION_RENDER[name]?.()
}

/**
 * 把變更清單畫出來。**篩選只走這一支，不重問 main**：每打一個字就跑一次
 * `git status`（大 repo 上是好幾百毫秒的子程序）會讓輸入整個卡住。
 *
 * @param {{ id: string }} project
 * @param {{ files: Array<object>, truncated?: boolean }} status
 */
function paintGitFiles(project, status) {
  if (!el.gitFiles) return
  // 衝突（porcelain 的 `u` 記錄）要自己一組排最上面：混在「暫存區」與「變更」
  // 兩組裡的話，同一個檔案會出現兩次，而且看不出它其實是合併沒解完
  const conflicts = status.files.filter((file) => file.index === 'U' || file.worktree === 'U')
  const rest = status.files.filter((file) => !conflicts.includes(file))
  const staged = rest.filter((file) => file.index !== '.' && file.index !== '?')
  // 新檔跟改過的放同一組（跟 VS Code 一樣）：右邊的「新」就看得出來，不用再分一組
  const changed = rest.filter((file) => file.worktree !== '.')

  // 篩選框只有在真的有一堆檔案時才有意義；三五個檔案還要先打字反而礙事
  if (el.gitFilter) el.gitFilter.hidden = status.files.length < GIT_FILTER_MIN_FILES
  if (el.gitFilter?.hidden) {
    // 框藏起來時字也要清掉，不然之後框再出現，裡面的字跟實際沒在篩的清單對不上
    gitFilter = ''
    el.gitFilter.value = ''
  }
  const keep = (files) => (gitFilter ? files.filter((file) => file.path.toLowerCase().includes(gitFilter)) : files)

  // 哪些檔名在這份清單裡不只一個（`index.js` 這種）——只有它們需要在列上印出所在資料夾
  const seen = new Map()
  for (const file of status.files) {
    const base = splitGitPath(file.path).name
    const paths = seen.get(base) || new Set()
    paths.add(file.path)
    seen.set(base, paths)
  }
  const ambiguous = new Set([...seen].filter(([, paths]) => paths.size > 1).map(([base]) => base))

  el.gitFiles.replaceChildren()
  /** @type {Array<[Array<object>, 'conflict' | 'staged' | 'worktree']>} */
  const groups = [
    [keep(conflicts), 'conflict'],
    [keep(staged), 'staged'],
    [keep(changed), 'worktree']
  ]
  const shown = groups.reduce((sum, [files]) => sum + files.length, 0)
  const note = (text) => {
    const p = document.createElement('p')
    p.className = 'ws-tree-note'
    p.textContent = text
    el.gitFiles.appendChild(p)
  }
  if (!status.files.length) note('沒有變更')
  else if (!shown) note(`沒有檔名含「${gitFilter}」的變更`)
  else for (const [files, side] of groups) gitGroup(files, side, project, el.gitFiles, ambiguous)
  if (status.truncated) note('只列出前面一部分')
}

/**
 * 「跟哪條分支比」的下拉。分支清單由 main 給（`for-each-ref`，依最後提交時間排），
 * renderer 只把選到的名字送回去——那個字串會變成 git 的參數，main 還會再驗一次。
 */
async function renderBranches() {
  const project = currentProject()
  const select = /** @type {HTMLSelectElement | null} */ (el.reviewRef)
  if (!project || !select) return
  const seq = projectSeq
  let data
  try {
    data = await call(electronAPI.workspace.gitBranches(project.id), '讀不到分支清單')
  } catch {
    return
  }
  if (!isCurrentProject(project, seq)) return
  // 自己那條不必列（跟自己比沒有東西）
  const list = (data?.branches || []).filter((branch) => branch.name !== data.current)
  // 一樣的清單不重建：自動重讀時下拉選單可能正開著
  const key = JSON.stringify([project.id, list])
  if (select.options.length && select.dataset.key === key) return
  select.dataset.key = key
  const first = document.createElement('option')
  first.value = ''
  first.textContent = list.length ? '選一條分支…' : '（沒有其他分支）'
  select.replaceChildren(first)
  for (const branch of list) {
    const opt = document.createElement('option')
    opt.value = branch.name
    opt.textContent = branch.remote ? `${branch.name}（遠端）` : branch.name
    select.appendChild(opt)
  }
  // `custom-select.js` 自己掛了 MutationObserver，選項換掉它會自己跟上
  if (reviewRef && list.some((one) => one.name === reviewRef)) select.value = reviewRef
  else {
    reviewRef = ''
    el.reviewFiles?.replaceChildren()
  }
}

/**
 * 跟選定的分支整體比一次。比的基準是**合併基準點**，右邊是工作區
 * （含還沒提交的），因為要審的就是手上這一份。
 */
async function runCompare() {
  const project = currentProject()
  const select = /** @type {HTMLSelectElement | null} */ (el.reviewRef)
  if (!project || !select || !el.reviewFiles) return
  const ref = select.value
  reviewRef = ref
  if (!ref) {
    el.reviewFiles.replaceChildren()
    return
  }
  const seq = projectSeq
  let data
  try {
    data = await call(electronAPI.workspace.gitCompareBranch(project.id, ref), '比較失敗')
  } catch {
    // 別留著：之後每次自動重讀都會再跳一次同樣的錯誤
    if (reviewRef === ref) {
      reviewRef = ''
      select.value = ''
    }
    return
  }
  if (!isCurrentProject(project, seq) || reviewRef !== ref) return
  el.reviewFiles.replaceChildren()
  const files = data?.files || []
  if (!files.length) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = `跟 ${ref} 相比沒有差異`
    el.reviewFiles.appendChild(note)
    return
  }
  const head = document.createElement('p')
  head.className = 'ws-tree-note'
  head.textContent = `跟 ${ref}（基準 ${data.base}）相比：${files.length} 個檔案`
  el.reviewFiles.appendChild(head)
  for (const file of files) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'ws-review-file'
    row.title = file.path
    const name = document.createElement('span')
    name.className = 'ws-git-name'
    name.textContent = file.path
    const stat = document.createElement('span')
    stat.className = 'ws-diff-stat'
    stat.textContent = file.binary ? '二進位' : `+${file.additions} -${file.deletions}`
    row.append(name, stat)
    row.addEventListener('click', () => void openReviewTab(project, file.path, ref, file))
    el.reviewFiles.appendChild(row)
  }
  if (data.truncated) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = '只列出前面一部分'
    el.reviewFiles.appendChild(note)
  }
}

/** 正在問的那一趟；期間又有人要重讀，就等它回來再問一次（一趟是好幾個 git 子程序） */
let worktreeLoad = null
let worktreeAgain = false

/**
 * git worktree 清單：同一個 repo 攤開在幾個資料夾裡，畫面在 `ws-worktree-list.js`。
 * @param {{ silent?: boolean }} [options] 定時重讀不跳錯誤
 */
function renderWorktrees({ silent = false } = {}) {
  if (worktreeLoad) {
    worktreeAgain = true
    return worktreeLoad
  }
  worktreeLoad = (async () => {
    do {
      worktreeAgain = false
      await loadWorktrees(silent)
    } while (worktreeAgain)
  })().finally(() => {
    worktreeLoad = null
  })
  return worktreeLoad
}

async function loadWorktrees(silent) {
  const project = currentProject()
  if (!project || !worktreeList) return
  const seq = projectSeq
  try {
    const request = electronAPI.workspace.worktreeOverview(project.id)
    const data = silent ? (await request)?.data : await call(request, '讀不到工作樹')
    if (data && isCurrentProject(project, seq)) worktreeList.paint(data.trees || [])
  } catch {
    // 不是定時重讀的話，call() 已經提示過了
  }
}

/** 使用者自己沒開關過這一段：超過一棵工作樹就展開，只有一棵就收著 */
async function autoOpenWorktrees(project, seq) {
  let trees
  try {
    trees = (await electronAPI.workspace.worktreeList(project.id))?.data?.trees || []
  } catch {
    return
  }
  const btn = document.querySelector('.ws-git-sec[data-sec="worktree"] .ws-git-sec-toggle')
  const body = document.getElementById('wsGitSecWorktree')
  if (!isCurrentProject(project, seq) || !btn || !body || typeof gitSections.worktree === 'boolean') return
  setGitSection(btn, body, trees.length > 1)
  renderGitSection('worktree')
}

/**
 * 開一個新工作樹。**只問名字**——資料夾位置由 main 決定（repo 的兄弟資料夾），
 * renderer 送得了路徑就等於能在任意位置建東西。
 */
async function addWorktree() {
  return worktreeFlow.add()
}

/**
 * @param {{ id: string }} project
 * @param {{ path: string, branch: string }} tree
 */
async function removeWorktree(project, tree) {
  // 先問「有沒有東西擋著」：git 只會回一個非 0，講不出是哪幾個檔案還沒提交
  let state
  try {
    state = await call(electronAPI.workspace.worktreeCheck(project.id, tree.path), '看不出這棵樹的狀態')
  } catch {
    return
  }
  if (state.runningTerminals?.length) {
    await showAlert('工作樹仍有終端機在使用', {
      desc: `請先關閉這些終端機，再移除工作樹：${NEWLINE}${state.runningTerminals.map((item) => `${item.title}（${item.preset}）`).join(NEWLINE)}`
    })
    return
  }
  if (!state.removable) {
    const detail = state.samples?.length ? `${NEWLINE}${state.samples.join(NEWLINE)}` : ''
    await showAlert('移不掉這棵工作樹', { desc: `${state.reason}${detail}` })
    return
  }
  if (!await confirmRemoveWorktree(tree, state)) return
  const wasCurrent = Boolean(tree.projectId) && tree.projectId === currentId
  try {
    const { leftover, mainProjectId } = await deleteOrExplain(electronAPI.workspace.worktreeRemove(project.id, tree.path), '移不掉這棵工作樹')
    if (leftover) void showAlert('工作樹已移除，但資料夾還在', { desc: `${leftover}${NEWLINE}${tree.path}` })
    else showToast('已移除工作樹')
    if (tree.projectId) await leaveProject(tree.projectId)
    await reloadList()
    if (wasCurrent && mainProjectId) await selectProject(mainProjectId)
    else if (wasCurrent) renderPanel()
    else await renderWorktrees()
  } catch {
    // call() 已經提示過了
  }
}

/** 移除前最後問一次，會不見的東西全部講清楚 */
function confirmRemoveWorktree(tree, state) {
  const title = `確定要移除工作樹 ${tree.branch || tree.path} 嗎？`
  if (state.missing) {
    return askConfirm(title, {
      desc: `資料夾已經不在了，只會把它從清單清掉，分支與提交仍會保留。${NEWLINE}如果它放在外接磁碟，請先接上磁碟，不要在這裡清掉。`,
      confirmText: '清掉',
      danger: true
    })
  }
  // git 移除時會連被 .gitignore 忽略的檔案（.env、本機設定）一起刪，事前講清楚
  const ignored = state.ignored
  const ignoredNote = !ignored
    ? `${NEWLINE}被 .gitignore 忽略的檔案也會一起刪掉（這次讀不出有哪些）。`
    : ignored.count > 0
      ? `${NEWLINE}以下 ${ignored.count} 項被 .gitignore 忽略的檔案也會一起刪掉：${NEWLINE}` +
        ignored.samples.join(NEWLINE) + (ignored.count > ignored.samples.length ? `${NEWLINE}…` : '')
      : ''
  const unpushedNote = state.unpushed === null
    ? `${NEWLINE}讀不出這個分支有沒有還沒推上遠端的提交。`
    : state.unpushed > 0 ? `${NEWLINE}這個分支還有 ${state.unpushed} 個提交沒推上遠端。` : ''
  return askConfirm(title, {
    desc: `裡面沒有未提交的變更，移除後資料夾會消失，分支與提交仍會保留。${unpushedNote}${ignoredNote}`,
    confirmText: '移除',
    danger: true
  })
}

/**
 * 把一棵已經存在的工作樹加進側欄。
 * @param {{ id: string }} project
 * @param {{ path: string, branch: string }} tree
 */
async function adoptWorktree(project, tree) {
  try {
    const added = await call(electronAPI.workspace.worktreeAdopt(project.id, tree.path), '加不進來')
    await reloadList()
    showToast(`已加入 ${tree.branch || tree.path}`)
    if (added?.projectId) await selectProject(added.projectId)
  } catch {
    // call() 已經提示過了
  }
}

/** 每一組的標題與滑鼠說明 */
const GIT_GROUPS = {
  conflict: { label: '衝突', title: '合併衝突還沒解完，改好後逐一按＋' },
  staged: { label: '已暫存', title: '按「提交」就會進下一筆' },
  worktree: { label: '變更', title: '改過、還沒暫存的檔案' }
}

/**
 * 一組檔案：標題（這組幾個、一次全做的圖示）＋每一列。
 * 衝突沒有整組操作：一次全 `add` 等於盲簽。
 *
 * @param {Array<object>} files
 * @param {'staged' | 'worktree' | 'conflict'} side
 * @param {{ id: string }} project
 * @param {HTMLElement} host
 * @param {Set<string>} [ambiguous] 撞名的檔名（往下傳給每一列）
 */
function gitGroup(files, side, project, host, ambiguous) {
  if (!files.length) return
  const head = document.createElement('div')
  head.className = 'ws-git-group'
  if (side === 'conflict') head.classList.add('is-conflict')
  head.title = GIT_GROUPS[side].title

  const label = document.createElement('span')
  label.className = 'ws-git-group-label'
  label.textContent = GIT_GROUPS[side].label
  const sideOf = (file) => (side === 'worktree' && file.index === '?' ? 'untracked' : side)
  const totals = gitLineTotals(files.map((f) => gitSideLines(f, sideOf(f))))
  const totalCounts = totals ? gitLineCounts(totals) : null
  head.appendChild(label)
  if (totalCounts) head.appendChild(totalCounts)

  if (side === 'worktree') {
    head.append(
      gitAct('git-open-all', '打開所有變更', () => void openAllChanged()),
      gitAct('git-stage', '全部暫存', (btn) => void stageGroup(btn, project, files))
    )
  } else if (side === 'staged') {
    head.appendChild(gitAct('git-unstage', '全部取消暫存', (btn) => (
      void eachGitFile(btn, files, (file) => electronAPI.workspace.gitUnstage(project.id, file.path))
    )))
  }
  const count = document.createElement('span')
  count.className = 'ws-git-group-count'
  count.textContent = String(files.length)
  count.title = `${files.length} 個檔案`
  head.appendChild(count)

  host.appendChild(head)
  for (const file of files) host.appendChild(gitRow(project, file, sideOf(file), ambiguous))
}

/** 「變更」整組暫存。正在篩選或有衝突時只能一個一個送，`add -A` 會連看不到的一起帶走。 */
async function stageGroup(btn, project, files) {
  const partial = gitFilter || (lastGitStatus?.files || []).some((f) => f.index === 'U' || f.worktree === 'U')
  if (partial) {
    await eachGitFile(btn, files, (file) => electronAPI.workspace.gitStage(project.id, file.path))
    return
  }
  btn.disabled = true
  await call(electronAPI.workspace.gitStageAll(project.id), '暫存失敗').catch(() => {})
  await repaintGit()
}

/**
 * 一個一個送：main 的 stage／unstage 只吃單一路徑，失敗的那個不該把整組拖下水；
 * 也不能同時送，N 個 git 一起搶 `.git/index.lock` 會有幾個直接失敗。
 */
async function eachGitFile(btn, files, run) {
  btn.disabled = true
  let failed = 0
  for (const file of files) {
    try { if (!(await run(file))?.ok) failed += 1 } catch { failed += 1 }
  }
  if (failed) showToast(`${failed} 個檔案沒處理成功`, 'error')
  await repaintGit()
}

/**
 * 一筆提交展開之後的檔案清單。`git log --numstat` 本來就帶著這些列，
 * 所以展開不用再打一趟 git——點一下就畫得出來。
 *
 * @param {{ id: string, name: string }} project
 * @param {{ short: string, files?: Array<{ path: string, added: number, removed: number, binary: boolean }>, more?: number }} entry
 * @returns {HTMLElement}
 */
function gitLogFiles(project, entry) {
  const box = document.createElement('div')
  box.className = 'ws-git-log-files'
  const files = Array.isArray(entry.files) ? entry.files : []
  if (!files.length) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = '這筆沒有檔案變更'
    box.appendChild(note)
    return box
  }
  for (const file of files) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'ws-git-log-file'
    row.title = file.path
    row.appendChild(gitFileName(file.path, true))
    const counts = gitLineCounts(file)
    if (counts) row.appendChild(counts)
    row.addEventListener('click', () => void openCommitTab(project, file.path, entry.short, {
      additions: file.added, deletions: file.removed
    }))
    box.appendChild(row)
  }
  if (entry.more) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = `還有 ${entry.more} 個檔案沒列出來`
    box.appendChild(note)
  }
  return box
}

/**
 * 最近提交的一列：主旨＋時間。點一下展開作者、編號與這筆改了哪些檔案。
 *
 * @param {{ id: string, name: string }} project
 * @param {{ short: string, subject: string, at: number, author?: string, added?: number, removed?: number, files?: Array<object>, more?: number }} entry
 * @param {boolean} open 一開始就展開（重畫前本來就開著）
 * @returns {HTMLElement}
 */
function gitLogRow(project, entry, open) {
  const row = document.createElement('div')
  row.className = 'ws-git-log-row'
  row.dataset.commit = entry.short

  const top = document.createElement('button')
  top.type = 'button'
  top.className = 'ws-git-log-top'
  top.title = entry.at ? new Date(entry.at * 1000).toLocaleString('zh-TW', { hour12: false }) : ''
  const subject = document.createElement('span')
  subject.className = 'ws-git-log-subject'
  subject.textContent = entry.subject || '（無訊息）'
  const time = document.createElement('span')
  time.className = 'ws-git-log-time'
  time.dataset.at = String(entry.at)
  time.textContent = gitTimeOf(entry.at)
  top.append(subject, time)
  row.appendChild(top)

  // 清單第一次展開才建（三十筆提交 × 幾百個檔案全部先畫出來是白工）
  /** @type {HTMLElement | null} */
  let detail = null
  const setOpen = (next) => {
    if (next && !detail) {
      detail = document.createElement('div')
      detail.className = 'ws-git-log-detail'
      detail.append(gitLogMeta(entry), gitLogFiles(project, entry))
      row.appendChild(detail)
    }
    top.setAttribute('aria-expanded', String(next))
    if (detail) detail.hidden = !next
  }
  setOpen(open)
  top.addEventListener('click', () => setOpen(top.getAttribute('aria-expanded') !== 'true'))
  return row
}

/** 展開後第一行：作者、這筆的增刪、編號（點一下複製）。 */
function gitLogMeta(entry) {
  const meta = document.createElement('div')
  meta.className = 'ws-git-log-meta'
  const author = document.createElement('span')
  author.className = 'ws-git-log-author'
  author.textContent = entry.author || ''
  meta.appendChild(author)
  const counts = gitLineCounts({ added: entry.added, removed: entry.removed })
  if (counts) meta.appendChild(counts)
  const hash = document.createElement('button')
  hash.type = 'button'
  hash.className = 'ws-git-log-hash'
  hash.textContent = entry.short
  hash.title = `複製 ${entry.short}`
  hash.setAttribute('aria-label', `複製 ${entry.short}`)
  hash.addEventListener('click', () => {
    void navigator.clipboard.writeText(entry.short).then(
      () => showToast(`已複製 ${entry.short}`),
      () => showToast('複製失敗', 'error')
    )
  })
  meta.appendChild(hash)
  return meta
}

/** 最近提交最多列幾筆（跟 main `git.js` 的 LOG_LIMIT 對齊，兩邊一起改） */
const GIT_LOG_LIMIT = 30

async function renderGitLog() {
  const project = currentProject()
  if (!project || !el.gitLog) return
  const seq = projectSeq
  let log
  try {
    log = await call(electronAPI.workspace.gitLog(project.id), '讀不到提交紀錄')
  } catch {
    return
  }
  if (!isCurrentProject(project, seq)) return
  // 沒有新提交就不重畫（別人每存一次檔都會走到這裡），只把「幾分鐘前」更新掉
  const key = JSON.stringify([project.id, log.map((entry) => entry.short)])
  if (el.gitLog.childElementCount && el.gitLog.dataset.key === key) {
    for (const node of el.gitLog.querySelectorAll('.ws-git-log-time')) node.textContent = gitTimeOf(Number(node.dataset.at))
    return
  }
  el.gitLog.dataset.key = key
  const opened = new Set([...el.gitLog.querySelectorAll('.ws-git-log-top[aria-expanded="true"]')]
    .map((node) => node.parentElement?.dataset.commit))
  el.gitLog.replaceChildren()
  if (!log.length) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = '還沒有提交'
    el.gitLog.appendChild(note)
    return
  }
  for (const entry of log) el.gitLog.appendChild(gitLogRow(project, entry, opened.has(entry.short)))
  if (log.length >= GIT_LOG_LIMIT) {
    const note = document.createElement('p')
    note.className = 'ws-tree-note'
    note.textContent = `只列出最近 ${GIT_LOG_LIMIT} 筆，再舊的請在終端機看 git log`
    el.gitLog.appendChild(note)
  }
}

/**
 * 開啟所有 Git 變更檔案的 Diff 分頁
 */
async function openAllChanged() {
  const project = currentProject()
  if (!project) return
  const seq = projectSeq
  let status
  try {
    status = await call(electronAPI.workspace.gitStatus(project.id), '讀不到 Git 狀態')
  } catch {
    return
  }
  if (!isCurrentProject(project, seq)) return
  if (!status?.files?.length) {
    showToast('目前沒有變更的檔案')
    return
  }
  for (const file of status.files) {
    const isStaged = file.index !== '.' && file.index !== '?'
    void openDiffTab(project, file.path, isStaged)
  }
}

async function commitStaged() {
  const project = currentProject()
  const input = /** @type {HTMLTextAreaElement | null} */ (el.gitMessage)
  const message = input?.value || ''
  // Ctrl+Enter 也走這裡：沒東西可提交、或衝突還沒解完就不動
  if (!project || gitMainAction(lastGitStatus).run !== commitStaged) return
  if (!message.trim()) {
    showToast('先寫一句提交訊息', 'error')
    input?.focus()
    return
  }
  // 暫存區空的就全部一起提交（跟 VS Code 的 smart commit 一樣）
  const stageAll = !(lastGitStatus?.files || []).some(isStagedFile)
  await runGitAction('提交中…', async () => {
    await call(electronAPI.workspace.gitCommit(project.id, message, stageAll), '提交失敗')
    if (input && input.value === message) input.value = ''
    showToast('已提交')
  })
}

async function pushCurrent() {
  const project = currentProject()
  if (!project) return
  await runGitAction('推送中…', async () => {
    await call(electronAPI.workspace.gitPush(project.id), '推送失敗')
    showToast('已推送')
  })
}

async function pullCurrent() {
  const project = currentProject()
  if (!project) return
  await runGitAction('拉取中…', async () => {
    await call(electronAPI.workspace.gitPull(project.id), '拉取失敗')
    showToast('已拉取')
  })
}

// ===== AI 對話記錄（清單在專案側欄，見 ws-project-sessions.js）=====

/**
 * 接續一段對話。指令由 main 組，而且 main 會**先確認這段對話真的屬於這個專案**
 * （只驗 id 格式的話，別的專案的 session id 送進來照樣接得起來）。
 * @param {{ id: string }} project
 * @param {{ agent: string, id: string, title: string, agentLabel: string }} row
 */
async function resumeSession(project, row) {
  let info
  try {
    info = await call(
      electronAPI.workspace.agentResume(project.id, row.agent, row.id),
      '接續不了這段對話'
    )
  } catch {
    return
  }
  if (currentProject()?.id !== project.id) return
  await newTerminalWithCommand(`${info.agentLabel} · ${row.sessionTitle || row.title || '接續'}`, info.command, info)
}

// ===== 對外 =====

/**
 * 工作區的全域快捷鍵：Ctrl+P 快速開檔、Ctrl+W 關分頁、Ctrl+Tab 切分頁，
 * 以及跟 Windows 終端機一樣的 Ctrl+Shift+T 開終端機、Ctrl+Shift+W 關分頁。
 *
 * **只在使用者真的在看工作區時才收**（`#termMain` 看得見＝聊天頁在前、
 * 而且切到工作區那半邊），否則會把瀏覽器的列印快捷鍵搶走。
 * **焦點在終端機裡時 Ctrl+P／Ctrl+W 不收**——那兩顆在 shell 裡本來就有意思
 * （Ctrl+W 刪一個詞、Ctrl+P 上一筆指令），搶走等於把終端機弄壞。
 * Ctrl+Tab 與 Ctrl+Shift+T／W 在 shell 裡沒有用途，終端機裡也收（`terminal-page.js` 放行給這裡）。
 *
 * @param {KeyboardEvent} event
 */
function onGlobalKeydown(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return
  const key = event.key.toLowerCase()
  if (key !== 'p' && key !== 'w' && key !== 't' && event.key !== 'Tab') return
  const main = document.getElementById('termMain')
  if (!main || main.offsetParent === null) return
  if (event.key === 'Tab') {
    event.preventDefault()
    void cycleTab(event.shiftKey ? -1 : 1)
    return
  }
  if (event.shiftKey) {
    if (key === 't') {
      event.preventDefault()
      void newShellTerminal()
    } else if (key === 'w') {
      event.preventDefault()
      void closeActiveTab()
    }
    return
  }
  const project = currentProject()
  if (!project || key === 't') return
  if (document.activeElement?.closest('#termHost')) return
  if (key === 'w') {
    event.preventDefault()
    void closeActiveTab()
    return
  }
  if (isQuickOpenOpen()) return
  event.preventDefault()
  void openQuickOpen(project, (rel) => void openEditorTab(project, rel))
}

/** Git 面板的收合狀態存這裡（每一段一個布林；預設只有「最近提交」展開） */
const GIT_SECTIONS_KEY = 'wsGitSections'
/** 使用者自己開關過的那幾段 @type {Record<string, boolean>} */
let gitSections = {}

/**
 * 下面三段各自可展開收起。狀態存 localStorage，切專案／重畫都不會被洗掉
 * （收合走 `hidden`，而 `.ws-git-sec-body` 有作者的 `display: flex`，
 * 所以 CSS 那邊要自己補 `[hidden] { display: none }`）。
 */
function initGitSections() {
  try {
    gitSections = JSON.parse(localStorage.getItem(GIT_SECTIONS_KEY) || '{}') || {}
  } catch {
    gitSections = {}
  }
  const toggles = document.querySelectorAll('.ws-git-sec-toggle')
  for (const node of toggles) {
    const btn = /** @type {HTMLButtonElement} */ (node)
    const key = btn.closest('.ws-git-sec')?.getAttribute('data-sec') || ''
    const body = document.getElementById(btn.getAttribute('aria-controls') || '')
    if (!key || !body) continue
    if (typeof gitSections[key] === 'boolean') setGitSection(btn, body, gitSections[key])
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('aria-expanded') !== 'true'
      setGitSection(btn, body, next)
      if (next) renderGitSection(key)
      gitSections[key] = next
      try {
        localStorage.setItem(GIT_SECTIONS_KEY, JSON.stringify(gitSections))
      } catch {
        /* 隱私模式寫不進去就算了，這一輪照樣展得開 */
      }
    })
  }
}

/**
 * @param {HTMLButtonElement} btn
 * @param {HTMLElement} body
 * @param {boolean} open
 */
function setGitSection(btn, body, open) {
  btn.setAttribute('aria-expanded', String(open))
  body.hidden = !open
}

function initWorktreeList() {
  const host = document.getElementById('wsWorktrees')
  if (!host) return
  worktreeList = createWorktreeList({
    host,
    sessions: terminalStatuses,
    onOpen: (tree) => void selectProject(tree.projectId),
    onAdopt: (tree) => void adoptWorktree(currentProject(), tree),
    onRemove: (tree) => void removeWorktree(currentProject(), tree),
    onSession: (session) => void focusSession(session),
    onDiff: (relPath, other, tree) => void openTreeDiffTab(currentProject(), relPath,
      { path: other.path, label: treeLabel(other) }, { path: tree.path, label: treeLabel(tree) }),
    mountMenu: (row, tree) => worktreeFlow.mountMenu(row, currentProject, tree)
  })
  document.addEventListener('ws:terminal-status', () => worktreeList?.paintAgents())
  // 監看只看目前這個專案的資料夾，別棵樹裡的 AI 改了什麼要自己定時問；這一段沒露出來就不問
  window.setInterval(() => {
    if (host.offsetParent && !document.hidden && !worktreeLoad) void renderWorktrees({ silent: true })
  }, POLL_MS)
}

function initWorkspacePage() {
  if (initialized) return
  initialized = true
  ensureProjectCatalog()
  initWsTabs()

  worktreeFlow = createWorktreeFlow({
    api: electronAPI.workspace, currentProject, reloadList, selectProject,
    getPresets: async () => (await call(electronAPI.terminal.catalog(), '讀不到終端機種類')).presets,
    runSetup: runInTerminal, newAgent: newPresetTerminal
  })

  createWorkspaceCommands({
    isActive: () => Boolean(document.getElementById('termMain')?.offsetParent) && !document.querySelector('dialog[open]'),
    getCommands: async () => {
      const { presets } = await call(electronAPI.terminal.catalog(), '讀不到終端機種類')
      return workspaceCommandItems({
        projects, project: currentProject(), sessions: terminalStatuses(), presets,
        selectProject, focusSession, newAgent: newPresetTerminal, addWorktree, setPanel, setFilesView,
        quickOpen: (project) => openQuickOpen(project, (rel) => void openEditorTab(project, rel))
      })
    }
  })
  worktreeFlow.mountMenu(document.getElementById('wsWorktreeAddBtn')?.parentElement, currentProject)

  el.list = document.getElementById('projList')
  el.newBtn = document.getElementById('projNewBtn')
  el.rightEmpty = document.getElementById('wsRightEmpty')
  el.panelFiles = document.getElementById('wsPanelFiles')
  el.panelGit = document.getElementById('wsPanelGit')
  el.filesProject = document.getElementById('wsFilesProject')
  el.tree = document.getElementById('wsTree')
  el.gitBranch = document.getElementById('wsGitBranch')
  el.gitHub = document.getElementById('wsGitHubBtn')
  el.gitFiles = document.getElementById('wsGitFiles')
  el.gitFilter = document.getElementById('wsGitFilter')
  el.gitMessage = document.getElementById('wsGitMessage')
  el.gitLog = document.getElementById('wsGitLog')
  el.gitMainBtn = document.getElementById('wsGitMainBtn')
  initWorktreeList()
  el.reviewRef = document.getElementById('wsReviewRef')
  el.reviewFiles = document.getElementById('wsReviewFiles')
  el.portList = document.getElementById('wsPortList')
  el.search = document.getElementById('wsSearch')
  el.searchInput = document.getElementById('wsSearchInput')
  el.searchResults = document.getElementById('wsSearchResults')

  initGitSections()
  document.addEventListener('ws:terminal-status', paintProjectStatuses)
  el.newBtn?.addEventListener('click', () => void addProject())
  document.getElementById('projNewFolderBtn')?.addEventListener('click', () => void projectFolders.create())
  // MCP 與 Skills 是全域設定、不屬於任何專案：開成獨立主畫面，不是專案分頁
  document.getElementById('projCcToolsBtn')?.addEventListener('click', () => setChatPaneMode('tools'))
  projectSessions.start()
  initProjectDrop()
  document.querySelectorAll('.ws-right-tab[data-panel]').forEach((btn) => {
    btn.addEventListener('click', () => setPanel(/** @type {HTMLElement} */ (btn).dataset.panel))
  })
  document.getElementById('wsFilesRevealBtn')?.addEventListener('click', () => void revealProject())
  el.tree?.addEventListener('contextmenu', (event) => void openTreeBlankMenu(event))
  // 篩選只動畫面，不重問 main（狀態已經在手上了，但重畫最省事也最不會不同步）
  el.gitFilter?.addEventListener('input', () => {
    gitFilter = String(/** @type {HTMLInputElement} */ (el.gitFilter).value || '').trim().toLowerCase()
    const project = currentProject()
    if (project && lastGitStatus) paintGitFiles(project, lastGitStatus)
  })
  document.getElementById('wsWorktreeAddBtn')?.addEventListener('click', () => void addWorktree())
  el.gitMessage?.addEventListener('keydown', (event) => {
    const e = /** @type {KeyboardEvent} */ (event)
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault()
      void commitStaged()
    }
  })
  document.getElementById('wsGitPullBtn')?.addEventListener('click', () => void pullCurrent())
  el.reviewRef?.addEventListener('change', () => void runCompare())
  document.getElementById('wsFilesSearchBtn')?.addEventListener('click', () => {
    setFilesView(filesView === 'search' ? 'tree' : 'search')
    if (filesView === 'tree') void renderTree()
    else setSearchMode(searchMode)
  })
  document.getElementById('wsSearchModeName')?.addEventListener('click', () => setSearchMode('name'))
  document.getElementById('wsSearchModeContent')?.addEventListener('click', () => setSearchMode('content'))
  el.tree?.setAttribute('role', 'tree')
  el.tree?.addEventListener('keydown', onTreeKeydown)
  // 樹的空白處＝專案根目錄（拖到最外層要有地方放）
  el.tree?.addEventListener('dragover', (event) => {
    const external = Array.from(event.dataTransfer?.types ?? []).includes('Files') && !dragging.length
    if (!external && !canDropInto('')) return
    event.preventDefault()
    if (event.dataTransfer) setDropEffect(event, external ? 'copy' : 'move')
    clearDropMarks()
    el.tree?.classList.add('is-drop')
  })
  el.tree?.addEventListener('dragleave', () => el.tree?.classList.remove('is-drop'))
  el.tree?.addEventListener('drop', (event) => {
    const project = currentProject()
    if (project) void onTreeDrop(event, project, null)
  })
  // ws-tabs 切到某個編輯器分頁時會發這個事件（用事件而不是 import，避免兩個模組互相 import）
  document.addEventListener('ws:active-file', (event) => {
    const detail = /** @type {CustomEvent<{ projectId: string, rel: string }>} */ (event).detail
    void markOpenFile(detail.projectId, detail.rel, Boolean(detail.dir))
  })
  document.addEventListener('keydown', onGlobalKeydown)
  document.addEventListener('paste', onDocumentPaste, true)
  // 資料夾被別人改了（AI 跑完、git 換分支、另一個編輯器存檔）→ 自己更新
  electronAPI.workspace.onChanged?.(onProjectChanged)
  electronAPI.remote.onChanged(({ what }) => { if (what === 'projects') void reloadList().catch(() => {}) })
  // 回到視窗時多半已經不一樣了（剛在別的地方 commit 過）；監看半路斷掉的也趁這時重新掛上
  window.addEventListener('focus', () => {
    refreshVisiblePanel()
    if (currentId) void startWatching(currentId)
  })
  // 終端機裡那一行指令跑完了（多半是 agent 收工）→ 重讀一次 Git
  document.addEventListener('ws:terminal-idle', () => {
    if (panel === 'git' && currentProject()) void renderGit()
  })
  // 點了「終端機完成了／等你回答」的系統通知 → 切回那顆終端機的專案與分頁
  electronAPI.terminal.onReveal?.(({ id }) => {
    const item = terminalStatuses().find((row) => row.id === id)
    if (!item) return
    setSidebarMode('projects')
    void focusSession(item)
  })
  el.searchInput?.addEventListener('input', queueSearch)
  el.searchInput?.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return // 輸入法選字的 Enter 不算
    if (/** @type {KeyboardEvent} */ (event).key === 'Enter') {
      window.clearTimeout(searchTimer)
      void runSearch()
    }
  })
}

export function refreshWorkspacePage() {
  initWorkspacePage()
  void reloadList().then(() => renderPanel()).catch(() => {})
}

/**
 * 在專案瀏覽器開網址。有指定專案（專案腳本開的）就切過去；還沒選專案就還原上次的，再不行用清單第一個；
 * 一個專案都沒有才交給系統瀏覽器。
 * @param {string} url
 * @param {string} [projectId]
 */
export async function openUrlInProject(url, projectId = '') {
  if (projectId && projectId !== currentId) {
    initWorkspacePage()
    await reloadList()
    if (!projects.some((item) => item.id === projectId && !item.missing)) {
      showToast('原專案已移除或找不到，無法開啟服務頁面', 'error')
      return
    }
    await selectProject(projectId)
  }
  if (!currentId && !(await restoreLastProject())) {
    const first = projects.find((item) => !item.missing)
    if (first) await selectProject(first.id)
  }
  if (!currentId) {
    await call(electronAPI.workspace.openExternal(url), '開不了這個網址').catch(() => {})
    return
  }
  await openBrowserTab(url)
}

/** App 重開時還原上次的專案；等待期間若使用者已切換，就以使用者為準。 */
export async function restoreLastProject(fallbackId = '') {
  initWorkspacePage()
  if (projectSeq) return true
  await reloadList()
  if (projectSeq) return true
  let id = fallbackId
  try { id = localStorage.getItem('wsLastProject') || id } catch { /* 沿用終端機的專案 */ }
  const target = projects.find(item => item.id === id && !item.missing)
  return target ? selectProject(target.id) : false
}
