/** 第一頁：電腦上的專案與工作階段。側欄選專案，中間是總覽、專案或一個工作階段。 */
import { link, native, on } from './bridge.js'
import { createDrawer } from './drawer.js'
import { onDesk, projectOf, sortTerminals, statusOf, store, terminalOf, titleOf } from './desk.js'
import { addProject, newSession } from './new-session.js'
import { createProjectView } from './project-view.js'
import { terminalRow } from './rows.js'
import { createSessionView } from './session-view.js'
import { button, choose, el, empty, haptic, icon, onBack, skeleton } from './ui.js'

const OPEN_FOLDERS = 'axon.folders'
const LAST_SPOT = 'axon.spot'
/** 離開不到這麼久，重開就回到剛才的對話（Android 會把背景的 App 收掉） */
const COME_BACK_MS = 30 * 60 * 1000
const GONE_AFTER_MS = 3000

function lastSpot() {
  try {
    const { spot, at } = JSON.parse(localStorage.getItem(LAST_SPOT) || '{}')
    return spot && Date.now() - at < COME_BACK_MS ? spot : null
  } catch { return null }
}

export function createAgentPage(page, { topbar, goto }) {
  const main = el('div', 'view')
  const home = el('div', 'home scroll')
  const panel = el('aside', 'side')
  let view = 'home'
  let release = null
  let shared = null
  const session = createSessionView({ page, onTitle: paintBar, onOpenTerminal: openTerminal })
  const project = createProjectView({ onOpenTerminal: openTerminal, onOpenHistory: (spot) => openSpot(spot), onGone: () => go('home') })
  const bar = topbar(page, { menu: () => drawer.open() })
  main.append(home, project.node, session.node)
  page.append(main)
  const drawer = createDrawer(page, panel, { onOpen: paintSide })

  function go(next) {
    const from = view
    if (from === 'session') session.leave()
    if (from === 'project' && next !== 'project') project.leave()
    view = next
    if (next !== 'session') localStorage.removeItem(LAST_SPOT)
    home.hidden = next !== 'home'
    project.node.hidden = next !== 'project'
    session.node.hidden = next !== 'session'
    release?.()
    // 從專案頁點進來的，返回就回那個專案
    release = next === 'home' ? null : onBack(() => (next === 'session' && from === 'project' ? openProject(project.id) : go('home')))
    paint()
  }
  const projectNow = () => (session.spot?.terminal ? terminalOf(session.spot.terminal)?.projectId : session.spot?.project) || ''

  function openProject(id) {
    drawer.close()
    go('project')
    project.open(id)
    paintBar()
  }
  function openSpot(spot, mode) {
    drawer.close()
    go('session')
    session.open(spot, mode)
    keepSpot()
    paintBar()
    if (shared) { if (shared.files.length) session.attach(shared.files); if (shared.text) session.putBack(shared.text); shared = null }
  }
  function keepSpot() {
    const { terminal, project: projectId, agent, session: chat, title } = session.spot
    localStorage.setItem(LAST_SPOT, JSON.stringify({ spot: { terminal, project: projectId, agent, session: chat, title }, at: Date.now() }))
  }
  /** @param {{ id: string, preset?: string, projectId?: string }} row 清單裡的一列，或剛開好的 */
  function openTerminal(row, text = '') {
    goto('agent')
    openSpot({ terminal: row.id, agent: row.preset, project: row.projectId })
    if (text) session.say(text)
  }

  /* ── 頁首 ── */

  function paintBar() {
    if (view === 'session' && session.spot) {
      const { title, note } = session.title()
      const swap = session.canChat() ? [button({ icon: session.mode === 'chat' ? 'terminal' : 'bubbles', title: session.mode === 'chat' ? '看終端機' : '看對話', className: 'icon-btn', run: () => session.setMode(session.mode === 'chat' ? 'term' : 'chat') })] : []
      bar.set({ title, note, actions: [...swap, button({ icon: 'more', title: '更多', className: 'icon-btn', run: () => session.menu() })] })
      return
    }
    if (view === 'project') {
      const row = projectOf(project.id)
      bar.set({ title: row?.name || '專案', note: row?.path || '', actions: [button({ icon: 'more', title: '更多', className: 'icon-btn', run: () => project.menu() })] })
      return
    }
    const waiting = store.terminals.filter((row) => statusOf(row).key === 'waiting').length
    bar.set({ title: '工作階段', note: waiting ? `${waiting} 個在等你回答` : link.welcome?.name || '', actions: [button({ icon: 'plus', title: '開新對話', className: 'icon-btn', run: startNew })] })
  }

  function startNew() {
    if (project.id && view === 'project') { newSession({ projectId: project.id, onMade: openTerminal }); return }
    const recent = [...new Set(store.terminals.toSorted((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((row) => row.projectId))].map(projectOf).filter(Boolean)
    const rows = [...recent, ...store.projects.filter((row) => !recent.includes(row))]
    choose('在哪個專案？', [...rows.map((row) => ({ label: row.name, note: row.path, icon: 'folder', run: () => newSession({ projectId: row.id, onMade: openTerminal }) })), { label: '加入專案', icon: 'folder-plus', run: () => addProject({ onAdded: openProject }) }])
  }

  /* ── 總覽 ── */

  function paintHome() {
    const top = home.scrollTop
    const rows = sortTerminals(store.terminals)
    const groups = [['等你回答', (key) => key === 'waiting'], ['進行中', (key) => key === 'running' || key === 'background'], ['做完了', (key) => key === 'idle'], ['沒在跑', (key) => key === 'stopped']]
    const parts = groups.flatMap(([label, test]) => {
      const mine = rows.filter((row) => test(statusOf(row).key))
      if (!mine.length) return []
      const list = el('div', 'rows')
      list.append(...mine.map((row) => terminalRow(row, () => openTerminal(row), { project: true, group: label })))
      return [el('h3', 'section', label), list]
    })
    if (!parts.length) parts.push(!store.loaded && link.state === 'ready' ? skeleton(6) : empty('電腦上沒有開著的工作階段', '開一個新對話，或從左邊選專案接續舊的。', button({ icon: 'plus', label: '開新對話', className: 'btn btn-primary', run: startNew })))
    home.replaceChildren(...parts)
    home.scrollTop = top
  }

  /* ── 側欄 ── */

  const search = el('input', 'side-search')
  search.type = 'search'
  search.placeholder = '找專案'
  search.setAttribute('aria-label', '找專案')
  const tree = el('div', 'side-list scroll')
  const computer = el('div', 'side-computer')
  const tools = el('div', 'side-tools')
  tools.append(button({ icon: 'activity', label: '工作階段總覽', className: 'side-item', run: () => { drawer.close(); go('home') } }), button({ icon: 'folder-plus', label: '加入專案', className: 'side-item', run: () => addProject({ onAdded: openProject }) }))
  panel.append(computer, tools, search, tree)
  search.addEventListener('input', paintSide)
  const folded = new Set(JSON.parse(localStorage.getItem(OPEN_FOLDERS) || 'null') || store.folders.filter((row) => row.collapsed).map((row) => row.id))

  function projectNode(row) {
    const box = el('div', 'side-project')
    const line = el('div', 'side-line')
    const name = button({ icon: 'folder', label: row.name, className: 'side-item', run: () => openProject(row.id) })
    if (row.missing) name.classList.add('is-dim')
    name.setAttribute('aria-current', String((view === 'project' ? project.id : view === 'session' ? projectNow() : '') === row.id))
    line.append(name, button({ icon: 'plus', title: `在 ${row.name} 開新的`, className: 'icon-btn', run: () => { drawer.close(); newSession({ projectId: row.id, onMade: openTerminal }) } }))
    box.append(line)
    for (const item of sortTerminals(store.terminals.filter((terminal) => terminal.projectId === row.id))) {
      const node = terminalRow(item, () => openTerminal(item))
      node.setAttribute('aria-current', String(view === 'session' && session.spot?.terminal === item.id))
      box.append(node)
    }
    return box
  }
  function paintSide() {
    const states = { ready: '已連上', waiting: '電腦沒開 AxonDeck', connecting: '連線中', offline: '連不上，重試中' }
    computer.replaceChildren(icon('desktop'), el('strong', '', link.welcome?.name || '電腦'), el('span', `dot is-${link.state}`), el('span', '', states[link.state] || ''))
    const need = search.value.trim().toLowerCase()
    if (need) { tree.replaceChildren(...store.projects.filter((row) => `${row.name} ${row.path}`.toLowerCase().includes(need)).map(projectNode)); return }
    const loose = store.projects.filter((row) => !store.folders.some((folder) => folder.id === row.folderId))
    tree.replaceChildren(...store.folders.flatMap((folder) => {
      const mine = store.projects.filter((row) => row.folderId === folder.id)
      const shut = folded.has(folder.id)
      const head = button({ icon: shut ? 'next' : 'down', label: folder.name, className: 'side-folder', run: () => { if (shut) folded.delete(folder.id); else folded.add(folder.id); localStorage.setItem(OPEN_FOLDERS, JSON.stringify([...folded])); paintSide() } })
      head.append(el('span', 'side-count', String(mine.length)))
      head.setAttribute('aria-expanded', String(!shut))
      return [head, ...(shut ? [] : mine.map(projectNode))]
    }), ...loose.map(projectNode))
  }

  function paint() {
    paintBar()
    if (view === 'home') paintHome()
    if (drawer?.shown) paintSide()
  }

  const missing = () => view === 'session' && session.spot?.terminal && store.loaded && link.state === 'ready' && !terminalOf(session.spot.terminal)
  let doubt = 0
  onDesk(() => {
    // 剛開好的那顆可能還沒進清單；過一會兒還是沒有才是真的被關了
    if (missing() && !doubt) {
      const { terminal } = session.spot
      doubt = window.setTimeout(() => { doubt = 0; if (missing() && session.spot.terminal === terminal) { haptic('tick'); go('home') } }, GONE_AFTER_MS)
    }
    paint()
  })
  on('native:state', paint)
  const last = lastSpot()
  go('home')
  if (last) openSpot(last)

  return {
    openTerminal, repaint: () => session.repaint(),
    show() { if (view === 'session') session.wake() },
    hide() { if (view === 'session') { keepSpot(); session.pause() } native('watching', '') },
    /** 別的 App 分享進來的：先選要給哪個工作階段 */
    share(next) {
      const rows = sortTerminals(store.terminals.filter((row) => row.preset !== 'shell'))
      // 選了才收下：關掉選單就算了，不能塞進之後打開的對話
      choose('交給哪一個？', [
        ...rows.map((row) => ({ label: titleOf(row), note: projectOf(row.projectId)?.name, icon: row.preset, run: () => { shared = next; openTerminal(row) } })),
        { label: '開新對話', icon: 'plus', run: () => { shared = next; startNew() } }
      ])
    }
  }
}
