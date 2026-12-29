/** 一個專案：對話（正在跑的＋舊的）、檔案、變更。 */
import { renderMarkdown } from '@desk/markdown.js'
import { desk, native } from './bridge.js'
import { agentIcon, agentName, onDesk, projectOf, sortTerminals, store } from './desk.js'
import { newSession } from './new-session.js'
import { terminalRow } from './rows.js'
import { sizeText } from './shims/axon-files.js'
import { download, saveToPhone } from './transfer.js'
import { ago, askConfirm, askInput, attempt, button, choose, el, empty, listRow, onBack, openViewer, sheet, skeleton, toast } from './ui.js'

const TABS = [['talks', '對話'], ['files', '檔案'], ['changes', '變更']]
const IMAGE = /^(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i
const STATUS = { M: '改', A: '新增', D: '刪除', R: '改名', '?': '新檔', U: '衝突', C: '複製' }
const SHOW = 60

export function createProjectView({ onOpenTerminal, onOpenHistory, onGone }) {
  const node = el('div', 'project')
  const tabs = el('div', 'tabs')
  const body = el('div', 'project-body')
  let id = ''
  let tab = 'talks'
  let dir = ''
  let turn = 0
  let release = null
  tabs.setAttribute('role', 'tablist')
  for (const [key, label] of TABS) {
    const node = button({ label, className: 'tab', run: () => { dir = ''; show(key) } })
    node.dataset.tab = key
    node.setAttribute('role', 'tab')
    tabs.append(node)
  }
  node.append(tabs, body)
  onDesk(() => { if (id && tab === 'talks' && !node.closest('[hidden]')) drawLive() })

  function show(next) {
    tab = next
    turn += 1
    for (const item of tabs.children) item.setAttribute('aria-selected', String(item.dataset.tab === tab))
    if (!dir) { release?.(); release = null }
    body.scrollTop = 0
    void ({ talks, files, changes })[tab](turn)
  }

  /* ── 對話 ── */

  const live = el('div', 'rows')
  function drawLive() {
    live.replaceChildren(...sortTerminals(store.terminals.filter((row) => row.projectId === id)).map((row) => terminalRow(row, () => onOpenTerminal(row))))
  }
  async function talks(mine) {
    drawLive()
    const old = el('div', 'rows')
    old.append(skeleton(5))
    const start = button({ icon: 'plus', label: '開新對話', className: 'btn btn-primary btn-wide', run: () => newSession({ projectId: id, onMade: onOpenTerminal }) })
    body.replaceChildren(start, live, el('h3', 'section', '舊對話'), old)
    const rows = await attempt(desk('workspace:agentSessions', id))
    if (mine !== turn) return
    let count = SHOW
    const draw = () => {
      const list = (rows || []).slice(0, count)
      old.replaceChildren(...list.map((row) => listRow({ label: row.title || '沒有標題', note: `${agentName(row.agent)} · ${ago(row.mtime)}`, icon: agentIcon(row.agent), run: () => openOld(row) })))
      if (rows && rows.length > count) old.append(button({ label: `再看 ${Math.min(SHOW, rows.length - count)} 個`, className: 'btn btn-quiet', run: () => { count += SHOW; draw() } }))
      if (rows && !rows.length) old.append(empty('還沒有對話', '在這個專案開過的對話會留在這裡，隨時接著講。'))
    }
    draw()
  }
  /** 這段對話正開在某個終端機就直接過去，不要開第二份 */
  function openOld(row) {
    const running = store.terminals.find((item) => [item.agentSessionId, item.claudeSessionId].includes(row.id))
    if (running) onOpenTerminal(running)
    else onOpenHistory({ project: id, agent: row.agent, session: row.id, title: row.title })
  }

  /* ── 檔案 ── */

  async function files(mine) {
    body.replaceChildren(skeleton(8))
    const data = await attempt(desk('workspace:listDir', id, dir))
    if (mine !== turn) return
    if (!data) { body.replaceChildren(empty('這個資料夾讀不到', '可能搬走了，或電腦沒有權限。', button({ label: '再試一次', className: 'btn', run: () => show('files') }))); return }
    const list = el('div', 'rows')
    const entries = [...data.entries].sort((a, b) => Number(b.dir) - Number(a.dir) || Number(Boolean(a.ignored)) - Number(Boolean(b.ignored)))
    const enter = (next) => { dir = next; if (dir) release ||= onBack(up); show('files') }
    const up = () => enter(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '')
    if (dir) list.append(listRow({ label: dir, icon: 'back', run: up }))
    for (const entry of entries) {
      const row = listRow({ label: entry.name, icon: entry.dir ? 'folder' : 'file', more: entry.dir, run: () => (entry.dir ? enter(entry.rel) : void openFile(entry)) })
      row.classList.toggle('is-dim', Boolean(entry.ignored))
      list.append(row)
    }
    body.replaceChildren(list)
    if (!entries.length) list.append(empty('這個資料夾是空的', ''))
  }

  async function openFile({ name, rel }) {
    const box = el('div', 'file-view')
    box.append(skeleton(8))
    sheet({ title: name, body: [box], tall: true })
    const ext = name.split('.').pop()
    const save = button({ label: '存到手機', className: 'btn', run: async () => { const file = await attempt(download(id, rel)); const saved = file && await attempt(saveToPhone(file)); if (saved) toast(`「${saved}」存到手機的「下載」了`) } })
    if (IMAGE.test(ext)) {
      const file = await attempt(download(id, rel))
      if (!file) return
      const img = el('img', 'file-image')
      img.src = URL.createObjectURL(new Blob([file.blob], { type: /svg/i.test(ext) ? 'image/svg+xml' : `image/${ext.toLowerCase().replace('jpg', 'jpeg')}` }))
      img.alt = name
      img.addEventListener('click', () => openViewer(img.src))
      box.replaceChildren(img, save)
      return
    }
    const file = await attempt(desk('workspace:readFile', id, rel))
    if (!file) return
    if (file.binary || file.tooLarge || file.media) { box.replaceChildren(empty('手機上看不了這種檔案', `${sizeText(file.size)}，可以存到手機用別的 App 開。`, save)); return }
    const words = el('div', 'md-content')
    const fence = '~'.repeat(Math.max(3, ...(file.content.match(/~+/g) || []).map((run) => run.length)) + 1)
    words.append(renderMarkdown(/^(md|markdown)$/i.test(ext) ? file.content : `${fence}${ext}\n${file.content}\n${fence}`, 0, '', { openLink: (url) => native('openLink', url), image: (label) => document.createTextNode(label) }))
    box.replaceChildren(words, save)
  }

  /* ── 變更 ── */

  async function changes(mine) {
    body.replaceChildren(skeleton(6))
    const status = await attempt(desk('workspace:gitStatus', id))
    if (mine !== turn) return
    if (!status?.repo) { body.replaceChildren(empty('沒有版本紀錄', '這個專案還沒用 Git。')); return }
    const again = async (work, done) => { if (await attempt(work) !== undefined) { toast(done); show('changes') } }
    const head = el('div', 'git-head')
    head.append(el('strong', '', status.branch || '（沒有分支）'), el('span', '', [status.ahead && `領先 ${status.ahead}`, status.behind && `落後 ${status.behind}`].filter(Boolean).join('、') || '跟遠端一樣'))
    const actions = el('div', 'git-actions')
    actions.append(
      button({ label: '拉回', className: 'btn', run: () => void again(desk('workspace:gitPull', id), '拉回來了') }),
      button({ label: '推上去', className: 'btn', run: async () => { if (await askConfirm('推到遠端？', { desc: `把「${status.branch}」領先的 ${status.ahead || 0} 個提交送上去。`, confirmText: '推上去' })) void again(desk('workspace:gitPush', id), '推上去了') } }),
      button({ label: '提交全部', className: 'btn btn-primary', run: async () => { const message = await askInput('這次改了什麼', { desc: `會提交 ${status.files.length} 個檔案。`, placeholder: 'fix: …', confirmText: '提交' }); if (message) void again(desk('workspace:gitCommit', id, message, true), '提交好了') } })
    )
    actions.lastChild.disabled = !status.files.length
    const list = el('div', 'rows')
    for (const file of status.files) {
      const staged = file.worktree === '.' && file.index !== '.'
      const mark = file.index === '?' || file.worktree === '?' ? '?' : staged ? file.index : file.worktree
      const row = listRow({ label: file.path.split('/').pop(), note: file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '', value: file.binary ? '' : `+${file.added ?? 0} −${file.removed ?? 0}`, run: () => void openDiff(file, staged) })
      row.prepend(el('span', `git-mark is-${mark === '?' ? 'new' : mark.toLowerCase()}`, STATUS[mark] || mark))
      list.append(row)
    }
    if (!status.files.length) list.append(empty('沒有改動', '東西都已經提交了。'))
    body.replaceChildren(head, actions, list)
  }

  async function openDiff(file, staged) {
    const box = el('div', 'file-view')
    box.append(skeleton(8))
    sheet({ title: file.path.split('/').pop(), body: box, tall: true })
    const data = await attempt(desk('workspace:gitDiff', id, file.path, staged))
    if (data === undefined) return
    const text = typeof data === 'string' ? data : data.diff ?? data.text ?? data.patch ?? ''
    const pre = el('pre', 'diff')
    for (const line of text.split('\n').slice(0, 4000)) {
      const kind = /^\+(?!\+\+)/.test(line) ? 'is-added' : /^-(?!--)/.test(line) ? 'is-removed' : /^@@/.test(line) ? 'is-hunk' : ''
      if (/^(diff |index |--- |\+\+\+ )/.test(line)) continue
      pre.append(el('span', kind, `${line}\n`))
    }
    box.replaceChildren(text.trim() ? pre : empty('沒有可以看的差異', '可能是新檔案或圖片。'))
  }

  function moveTo(project) {
    const put = async (folderId) => { if (await attempt(desk('workspace:reorderProjects', orderOf({ ...project, folderId })))) await attempt(loadProjects()) }
    choose('搬到哪個分類？', [
      ...[...store.folders, { id: '', name: '未分類' }].map((row) => ({ label: row.name, on: (project.folderId || '') === row.id, run: () => void put(row.id) })),
      { label: '新增分類', icon: 'plus', run: async () => { const made = await createFolder(); if (made) await put(made) } }
    ])
  }
  function menu() {
    const project = projectOf(id)
    choose(project?.name || '專案', [
      { label: '改名字', icon: 'pencil', run: async () => { const name = await askInput('專案名稱', { value: project.name, desc: '只改清單上的名字，資料夾不動。' }); if (name) await attempt(desk('workspace:renameProject', id, name)) } },
      { label: '搬到分類', icon: 'folder', run: () => moveTo(project) },
      { label: '複製路徑', icon: 'copy', note: project?.path, run: () => { native('copy', project.path); toast('已複製') } },
      { label: '從清單拿掉', note: '電腦上的檔案不會刪', icon: 'trash', danger: true, run: async () => { if (await askConfirm(`把「${project.name}」從清單拿掉？`, { desc: '只是不列出來，資料夾和檔案都還在。', confirmText: '拿掉', danger: true }) && await attempt(desk('workspace:removeProject', id)) !== undefined) onGone() } }
    ])
  }

  return {
    node, menu,
    open(next) { if (id !== next) { id = next; tab = 'talks'; dir = '' } show(tab) },
    leave() { release?.(); release = null; dir = '' },
    get id() { return id }
  }
}
