/**
 * 檔案總管拖放與右鍵選單。
 */

import { showMenu } from './ws-menu.js'
import { IS_MAC, copyDragKey, keyHint } from './key-hint.js'

export const RECYCLE_CWD = 'recyclebin'

/** macOS 的路徑是 `/Users/x`：分隔字元與根目錄都跟 Windows 不同 */
const platformName = /** @type {any} */ (globalThis).window?.electronAPI?.platform
export const IS_POSIX = typeof platformName === 'string' && platformName !== 'win32'
export const PATH_SEP = IS_POSIX ? '/' : '\\'

/** Linux 的 Foo 與 foo 是兩個資料夾；虛擬位置（thispc、recyclebin）本來就是小寫 */
export function pathKey(value) {
  const key = String(value || '').replace(/[\\/]+$/, '')
  return platformName === 'linux' ? key : key.toLowerCase()
}

/**
 * 拖進來的是哪些檔案。**一律從 `dataTransfer.files` 讀**：自家的拖曳交給 main 的
 * `startDrag`（＝OS 的原生拖放，那樣才拖得出視窗），拖回自己視窗時跟「從桌面拖進來」
 * 是同一種事件，沒有自訂 MIME 可讀。
 *
 * @param {DragEvent} event
 * @param {(file: File) => string} toPath renderer 那邊的 `getPathForFile`
 * @returns {string[]}
 */
export function readDragPaths(event, toPath) {
  const files = event.dataTransfer && event.dataTransfer.files
  if (!files || !files.length || typeof toPath !== 'function') return []
  const out = []
  for (const file of files) {
    let full = ''
    try {
      full = toPath(file)
    } catch {
      full = ''
    }
    if (typeof full === 'string' && full) out.push(full)
  }
  return out
}

/**
 * 設拖放游標。來源沒宣告允許這個動作時要退回 copy——設成不被允許的值，
 * Chromium 會把它當成 none，`drop` 就整個不發生。
 * @param {DragEvent} event
 * @param {'copy'|'move'} want
 */
export function setDropEffect(event, want) {
  const allowed = String(event.dataTransfer.effectAllowed || 'all').toLowerCase()
  const free = allowed === 'all' || allowed === 'uninitialized'
  event.dataTransfer.dropEffect = free || allowed.includes(want) ? want : 'copy'
}

export function dropMode(event, fromPath, toDir) {
  if (pathKey(toDir) === RECYCLE_CWD) return 'trash'
  if (copyDragKey(event)) return 'copy'
  if (event.shiftKey || (IS_MAC && event.metaKey)) return 'move'
  const a = volumeOf(fromPath)
  return a && a === volumeOf(toDir) ? 'move' : 'copy'
}

/** 同一顆磁碟才預設搬移：C:、或 UNC 的 \\伺服器\分享（只比第一個字的話兩台 NAS 都是 '\'） */
function volumeOf(p) {
  const text = String(p || '').toLowerCase()
  // macOS：外接碟都掛在 /Volumes/<名稱>，其餘都在開機碟上
  if (IS_POSIX && text.startsWith('/')) return /^\/volumes\/[^/]+/.exec(text)?.[0] || '/'
  const unc = /^\\\\[^\\]+\\[^\\]+/.exec(text)
  if (unc) return unc[0]
  return /^[a-z]:/.exec(text)?.[0] || ''
}

export function hasExplorerDrag(event) {
  return [...event.dataTransfer.types].includes('Files')
}

/** 拖著東西停在資料夾上多久會自己進去（Windows 大約 0.7 秒）。 */
export const HOVER_ENTER_MS = 700

/**
 * @param {HTMLElement} el
 * @param {() => string} destFn
 * @param {(event: DragEvent, dest: string) => void} onDrop
 * @param {(dest: string) => void} [onHover] 停留夠久就叫一次（拖到深層資料夾用）
 */
export function bindDropTarget(el, destFn, onDrop, onHover) {
  let timer = 0
  const stopTimer = () => {
    if (!timer) return
    clearTimeout(timer)
    timer = 0
  }
  el.addEventListener('dragover', (event) => {
    if (!hasExplorerDrag(event)) return
    event.preventDefault()
    const dest = destFn()
    setDropEffect(event, pathKey(dest) === RECYCLE_CWD || !copyDragKey(event) ? 'move' : 'copy')
    el.classList.add('is-drop')
    if (onHover && !timer) {
      timer = setTimeout(() => {
        timer = 0
        onHover(destFn())
      }, HOVER_ENTER_MS)
    }
  })
  el.addEventListener('dragleave', (event) => {
    // 在列裡的子元素之間移動也會冒泡 dragleave：沒真的離開就別重設懸停計時
    if (event.relatedTarget instanceof Node && el.contains(event.relatedTarget)) return
    stopTimer()
    el.classList.remove('is-drop')
  })
  el.addEventListener('drop', (event) => {
    event.preventDefault()
    stopTimer()
    el.classList.remove('is-drop')
    onDrop(event, destFn())
  })
}

export function clearDrop() {
  document.querySelectorAll('.ex-row.is-drop, .ex-side-item.is-drop').forEach((el) => {
    el.classList.remove('is-drop')
  })
}

/** 殼層也有、但 App 自己做過的動詞——再畫一次會變成兩份「開啟／複製」。 */
const SKIP_SHELL_VERBS = new Set([
  'open', 'cut', 'copy', 'paste', 'pastelink', 'delete', 'rename', 'link', 'copyaspath', 'properties'
])

const SKIP_SHELL_LABELS = new Set([
  '開啟', '打開', '剪下', '複製', '貼上', '刪除', '重新命名',
  '複製路徑', '複製為路徑', '建立捷徑', '顯示更多選項', '內容',
  'Open', 'Cut', 'Copy', 'Paste', 'Delete', 'Rename',
  'Copy as path', 'Create shortcut', 'Show more options', 'Properties'
])

function ownedLabel(label) {
  return SKIP_SHELL_LABELS.has(String(label || '').replace(/\s/g, ''))
}

/**
 * 去掉跟 App 自己那組重複的殼層項目，連續分隔線收成一條。
 * @param {object[]} items
 * @returns {object[]}
 */
export function filterShellItems(items) {
  if (!Array.isArray(items)) return []
  const out = []
  for (const item of items) {
    if (!item) continue
    if (item.sep) {
      if (out.length && !out[out.length - 1].sep) out.push({ sep: true })
      continue
    }
    const verb = String(item.verb || '').toLowerCase()
    if (SKIP_SHELL_VERBS.has(verb)) continue
    const kids = Array.isArray(item.children) ? filterShellItems(item.children) : null
    if (ownedLabel(item.label) && !(kids && kids.length)) continue
    const next = { ...item }
    if (kids) next.children = kids
    out.push(next)
  }
  while (out.length && out[0].sep) out.shift()
  while (out.length && out[out.length - 1].sep) out.pop()
  return out
}

function asMenuItems(items, invoke) {
  return filterShellItems(items).map((item) => {
    if (item.sep) return { sep: true }
    const row = {
      label: item.label || '⋯',
      icon: item.icon || '',
      disabled: Boolean(item.disabled)
    }
    if (item.children && item.children.length) row.children = asMenuItems(item.children, invoke)
    else {
      const cmd = item.cmd
      row.onSelect = () => invoke(cmd)
    }
    return row
  })
}

/**
 * 手機裡的右鍵選單：看、複製出去、貼進來、永久刪除（改名／新增不做）。
 * @param {{ x: number, y: number }} at
 * @param {object[]} items
 * @param {Record<string, (() => void) | null>} act
 */
function showPhoneMenu(at, items, act) {
  const menu = []
  if (items.length) {
    menu.push({ label: '開啟', onSelect: act.open })
    if (act.preview) menu.push({ label: '預覽（空白鍵）', onSelect: act.preview })
    if (items.length === 1 && items[0].dir && act.openTab) menu.push({ label: '在新分頁開啟', onSelect: act.openTab })
    menu.push({ label: '複製', onSelect: act.copy })
    if (act.copyName) menu.push({ label: '複製名稱', onSelect: act.copyName })
  }
  menu.push({ label: '貼上', onSelect: act.paste })
  if (items.length) {
    menu.push({ sep: true })
    menu.push({ label: '永久刪除', danger: true, onSelect: act.remove })
  }
  if (act.refresh) {
    menu.push({ sep: true })
    menu.push({ label: '重新整理', onSelect: act.refresh })
  }
  showMenu(at, menu)
}

/**
 * 「本機」首頁卡片（釘選的資料夾、磁碟、手機）：開啟＋內容＋殼層那份（磁碟會有格式化、退出…）。
 * 剪下／刪除／改名不給：磁碟根目錄本來就動不了，釘選的資料夾要改去它所在的地方改。
 * @param {{ x: number, y: number }} at
 * @param {{ items: object[], shell?: object[], invokeShell?: Function, onClose?: Function, actions: Record<string, (() => void) | null> }} spec
 */
function showHomeMenu(at, spec) {
  const act = spec.actions
  const phone = /^mtp:/i.test(String(spec.items[0]?.path || ''))
  const menu = [
    { label: '開啟', onSelect: act.open },
    { label: '在新分頁開啟', onSelect: act.openTab }
  ]
  if (!phone) {
    menu.push({ label: '複製路徑', onSelect: act.copyPath })
    menu.push({ label: keyHint('內容（Alt+Enter）'), onSelect: act.properties })
  }
  const extra = spec.shell && typeof spec.invokeShell === 'function' ? asMenuItems(spec.shell, spec.invokeShell) : []
  if (extra.length) menu.push({ sep: true }, ...extra)
  showMenu(at, menu, { onClose: spec.onClose })
}

/**
 * 壓縮檔裡（唯讀）的右鍵選單：只有看、複製、解壓縮。
 * @param {{ x: number, y: number }} at
 * @param {object[]} items
 * @param {Record<string, (() => void) | null>} act
 */
function showZipMenu(at, items, act) {
  const menu = []
  if (items.length) {
    menu.push({ label: '開啟', onSelect: act.open })
    if (act.preview) menu.push({ label: '預覽（空白鍵）', onSelect: act.preview })
    menu.push({ label: '複製', onSelect: act.copy })
    if (act.copyPath) menu.push({ label: '複製路徑', onSelect: act.copyPath })
    if (act.copyName) menu.push({ label: '複製名稱', onSelect: act.copyName })
    menu.push({ sep: true })
    menu.push({ label: '解壓縮到…', onSelect: act.extractTo })
  }
  if (act.extractAll) menu.push({ label: '全部解壓縮', onSelect: act.extractAll })
  if (act.refresh) {
    menu.push({ sep: true })
    menu.push({ label: '重新整理', onSelect: act.refresh })
  }
  showMenu(at, menu)
}

/**
 * @param {{ x: number, y: number }} at
 * @param {{ recycle: boolean, home?: boolean, zip?: boolean, phone?: boolean, items: object[], shell?: object[], invokeShell?: Function, onClose?: Function, actions: Record<string, () => void> }} spec
 */
export function showExplorerMenu(at, spec) {
  const items = spec.items || []
  const act = spec.actions
  /** @type {{ label: string, danger?: boolean, onSelect: () => void }[]} */
  const menu = []
  if (spec.recycle) {
    if (items.length) {
      menu.push({ label: '還原', onSelect: act.restore })
      menu.push({ label: '永久刪除', danger: true, onSelect: act.purge })
    }
    menu.push({ label: '清空資源回收筒', danger: true, onSelect: act.empty })
    if (act.refresh) menu.push({ label: '重新整理', onSelect: act.refresh })
    showMenu(at, menu)
    return
  }
  if (spec.zip) {
    showZipMenu(at, items, act)
    return
  }
  if (spec.phone) {
    showPhoneMenu(at, items, act)
    return
  }
  if (spec.home) {
    showHomeMenu(at, spec)
    return
  }
  if (items.length) {
    menu.push({ label: '開啟', onSelect: act.open })
    // 大預覽（空白鍵也是同一支）。只有選到圖片才列，資料夾與別的檔案看不到這一條。
    if (act.preview) menu.push({ label: '預覽（空白鍵）', onSelect: act.preview })
    if (items.length === 1 && items[0].dir && act.openTab) menu.push({ label: '在新分頁開啟', onSelect: act.openTab })
    if (items.length === 1 && items[0].dir && act.openProject) {
      menu.push({ label: '加入工作區專案', onSelect: act.openProject })
    }
    if (act.reveal) menu.push({ label: '顯示位置', onSelect: act.reveal })
    if (act.pin) menu.push({ label: '釘到側欄', onSelect: act.pin })
    menu.push({ sep: true })
    menu.push({ label: '剪下', onSelect: act.cut })
    menu.push({ label: '複製', onSelect: act.copy })
  }
  menu.push({ label: '貼上', onSelect: act.paste })
  if (items.length) {
    if (act.copyPath) menu.push({ label: '複製路徑', onSelect: act.copyPath })
    if (act.copyName) menu.push({ label: '複製名稱', onSelect: act.copyName })
    // 單張點陣圖才有：寫進系統剪貼簿的圖片，對話框 Ctrl+V 直接變附件
    if (act.copyImage) menu.push({ label: '複製圖片', onSelect: act.copyImage })
    if (act.shortcut) menu.push({ label: '建立捷徑', onSelect: act.shortcut })
    menu.push({ sep: true })
  }
  if (items.length === 1) menu.push({ label: '重新命名', onSelect: act.rename })
  if (items.length > 1 && act.batchRename) menu.push({ label: '批次重新命名', onSelect: act.batchRename })
  if (items.length) menu.push({ label: '刪除', danger: true, onSelect: act.remove })
  if (items.length && act.extractAll) {
    menu.push({ sep: true })
    menu.push({ label: '全部解壓縮', onSelect: act.extractAll })
    if (act.extractTo) menu.push({ label: '解壓縮到…', onSelect: act.extractTo })
  }
  if (!items.length) {
    menu.push({ label: '新增資料夾', onSelect: act.newFolder })
    menu.push({ label: '新增檔案', onSelect: act.newFile })
    if (act.pinHere) menu.push({ label: '釘到側欄', onSelect: act.pinHere })
    if (act.openProjectHere) menu.push({ label: '把這個資料夾加入專案', onSelect: act.openProjectHere })
  }
  if (act.refresh) {
    menu.push({ sep: true })
    menu.push({ label: '重新整理', onSelect: act.refresh })
  }
  if (act.properties) menu.push({ label: keyHint('內容（Alt+Enter）'), onSelect: act.properties })
  if (spec.shell && spec.shell.length && typeof spec.invokeShell === 'function') {
    const extra = asMenuItems(spec.shell, spec.invokeShell)
    if (extra.length) {
      if (menu.length) menu.push({ sep: true })
      menu.push(...extra)
    }
  }
  showMenu(at, menu, { onClose: spec.onClose })
}
