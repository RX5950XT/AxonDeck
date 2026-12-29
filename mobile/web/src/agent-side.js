/** Agent 頁的側欄：電腦、分類、專案與工作階段。分類與專案長按就能拖。 */
import { desk, link, on } from './bridge.js'
import { computers, kept, pickComputer } from './computers.js'
import { loadProjects, sortTerminals, store } from './desk.js'
import { holdDrag } from './hold-drag.js'
import { addProject } from './new-session.js'
import { terminalRow } from './rows.js'
import { askConfirm, askInput, attempt, button, choose, el, icon } from './ui.js'

const FOLDED = 'axon.folders'
const STATES = { ready: '已連上', waiting: '電腦沒開 AxonDeck', connecting: '連線中', offline: '連不上，重試中' }

/** 新增分類；取消或失敗回空字串 @returns {Promise<string>} */
export async function createFolder() {
  const name = await askInput('新分類', { placeholder: '例如：工作、課業' })
  const made = name && await attempt(desk('workspace:createFolder', name))
  if (!made) return ''
  await attempt(loadProjects())
  return made.id
}

/** 專案現在的順序與分類；`move` 裡的那個改放到別的分類最後面 */
export const orderOf = (move) => [...store.projects.filter((row) => row.id !== move.id), move].map(({ id, folderId }) => ({ id, folderId: folderId || '' }))

/**
 * @param {HTMLElement} panel
 * @param {{ project: () => string, terminal: () => string, home: () => void, openProject: (id: string) => void, openTerminal: (row: any) => void, startIn: (id: string) => void }} on
 *   `project`／`terminal`＝現在畫面上的是哪一個
 */
export function createAgentSide(panel, { project, terminal, home, openProject, openTerminal, startIn }) {
  const folded = new Set(JSON.parse(kept.get(FOLDED) || 'null') || store.folders.filter((row) => row.collapsed).map((row) => row.id))
  const keepFolded = () => kept.set(FOLDED, JSON.stringify([...folded]))
  const computer = button({ title: '換電腦', className: 'side-computer', run: () => pickComputer() })
  const tools = el('div', 'side-tools')
  const search = /** @type {HTMLInputElement} */ (el('input', 'side-search'))
  const tree = el('div', 'side-list scroll')
  search.type = 'search'
  search.placeholder = '找專案'
  search.setAttribute('aria-label', '找專案')
  search.addEventListener('input', () => render())
  tools.append(
    button({ icon: 'activity', label: '工作階段總覽', className: 'side-item', run: home }),
    button({ icon: 'folder-plus', label: '加入專案', className: 'side-item', run: () => addProject({ onAdded: openProject }) }),
    button({ icon: 'plus', label: '新增分類', className: 'side-item', run: () => void createFolder() })
  )
  panel.append(computer, tools, search, tree)

  function projectNode(row) {
    const box = el('div', 'side-project')
    const line = el('div', 'side-line')
    const name = button({ icon: 'folder', label: row.name, className: 'side-item', run: () => openProject(row.id) })
    box.dataset.id = row.id
    if (row.missing) name.classList.add('is-dim')
    name.setAttribute('aria-current', String(project() === row.id))
    line.append(name, button({ icon: 'plus', title: `在 ${row.name} 開新的`, className: 'icon-btn', run: () => startIn(row.id) }))
    box.append(line)
    for (const item of sortTerminals(store.terminals.filter((one) => one.projectId === row.id))) {
      const node = terminalRow(item, () => openTerminal(item))
      node.setAttribute('aria-current', String(terminal() === item.id))
      box.append(node)
    }
    return box
  }

  function folderMenu(folder) {
    choose(folder.name, [
      { label: '改名字', icon: 'pencil', run: async () => { const name = await askInput('分類名稱', { value: folder.name }); if (name && await attempt(desk('workspace:updateFolder', folder.id, { name }))) await attempt(loadProjects()) } },
      { label: '刪除分類', note: '裡面的專案會留著', icon: 'trash', danger: true, run: async () => { if (await askConfirm(`刪除「${folder.name}」？`, { desc: '只拿掉分類，裡面的專案會移到「未分類」。', confirmText: '刪除', danger: true }) && await attempt(desk('workspace:removeFolder', folder.id)) !== undefined) await attempt(loadProjects()) } }
    ])
  }

  /** 一個分類；`folder` 是 null 就是沒分類的那些 */
  function groupNode(folder, rows) {
    const box = el('section', 'side-group')
    const body = el('div', 'side-group-body')
    box.dataset.folder = folder?.id || ''
    body.append(...rows.map(projectNode))
    if (!folder) {
      if (store.folders.length) box.append(el('h3', 'side-folder', '未分類'))
      box.append(body)
      return box
    }
    const line = el('div', 'side-line')
    const head = button({ icon: 'down', label: folder.name, className: 'side-folder', run: () => { if (!folded.delete(folder.id)) folded.add(folder.id); keepFolded(); render() } })
    head.append(el('span', 'side-count', String(rows.length)))
    head.setAttribute('aria-expanded', String(!folded.has(folder.id)))
    box.classList.toggle('is-shut', folded.has(folder.id))
    line.append(head, button({ icon: 'more', title: `${folder.name} 的選項`, className: 'icon-btn', run: () => folderMenu(folder) }))
    if (!rows.length) body.append(el('p', 'side-note', '長按專案，拖進來'))
    box.append(line, body)
    return box
  }

  /* ── 長按拖曳 ── */

  const groups = () => /** @type {HTMLElement[]} */ ([...tree.querySelectorAll('.side-group')])
  const middle = (node) => { const box = node.getBoundingClientRect(); return box.top + box.height / 2 }

  function moveFolder(node, y) {
    const others = groups().filter((row) => row !== node && row.dataset.folder)
    tree.insertBefore(node, others.find((row) => middle(row) > y) || groups().find((row) => !row.dataset.folder) || null)
  }
  function moveProject(node, y) {
    const all = groups()
    const into = all.findLast((row) => row.getBoundingClientRect().top <= y) || all[0]
    into.classList.remove('is-shut')
    const body = into.querySelector('.side-group-body')
    const before = [...body.querySelectorAll('.side-project')].find((row) => row !== node && middle(row) > y) || null
    if (node.parentElement !== body || node.nextElementSibling !== before) body.insertBefore(node, before)
  }
  async function saveOrder(node) {
    tree.classList.remove('is-sorting')
    const ids = groups().map((row) => row.dataset.folder).filter(Boolean)
    const order = groups().flatMap((group) => [...group.querySelectorAll('.side-project')].map((row) => ({ id: row.dataset.id, folderId: group.dataset.folder })))
    const isFolder = node.classList.contains('side-group')
    if (isFolder) store.folders = ids.map((id) => store.folders.find((row) => row.id === id))
    else {
      folded.delete(node.closest('.side-group').dataset.folder)
      keepFolded()
      store.projects = order.map(({ id, folderId }) => ({ ...store.projects.find((row) => row.id === id), folderId }))
    }
    render()
    await attempt(isFolder ? desk('workspace:reorderFolders', ids) : desk('workspace:reorderProjects', order))
    await attempt(loadProjects())
  }
  const drag = holdDrag(tree, {
    pick: (target) => {
      if (search.value.trim() || link.state !== 'ready') return null
      const head = target.closest('.side-folder')
      if (head) return head.closest('.side-group[data-folder]:not([data-folder=""])')
      return target.closest('.side-item') && target.closest('.side-project')
    },
    // 拖的時候只留標題，才看得出要放哪；收起來後讓它留在手指下面
    lift: (node) => {
      const top = node.getBoundingClientRect().top
      tree.classList.add('is-sorting')
      tree.classList.toggle('is-sorting-folders', node.classList.contains('side-group'))
      tree.scrollTop += node.getBoundingClientRect().top - top
    },
    move: (node, y) => (node.classList.contains('side-group') ? moveFolder(node, y) : moveProject(node, y)),
    drop: (node) => { tree.classList.remove('is-sorting-folders'); void saveOrder(node) }
  })

  function render() {
    computer.replaceChildren(icon('desktop'), el('strong', '', computers.nameNow()), icon('down'), el('span', `dot is-${link.state}`), el('span', '', STATES[link.state] || ''))
    // 正拖著時重畫，手上那塊會不見
    if (drag.active) return
    const need = search.value.trim().toLowerCase()
    if (need) { tree.replaceChildren(...store.projects.filter((row) => `${row.name} ${row.path}`.toLowerCase().includes(need)).map(projectNode)); return }
    const loose = store.projects.filter((row) => !store.folders.some((folder) => folder.id === row.folderId))
    tree.replaceChildren(...store.folders.map((folder) => groupNode(folder, store.projects.filter((row) => row.folderId === folder.id))), groupNode(null, loose))
  }
  on('native:computers', render)
  return { render }
}
