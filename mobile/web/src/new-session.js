/** 開新對話、加專案兩個面板。 */
import { desk } from './bridge.js'
import { defaultBrain } from './brain-defaults.js'
import { brainOf } from './commands.js'
import { brainName, pickBrain } from './brain-sheet.js'
import { agentIcon, loadProjects, store } from './desk.js'
import { askInput, attempt, button, el, empty, field, listRow, onBack, sheet, skeleton, toast } from './ui.js'

const LAST = 'axon.lastAgent'

/** @param {{ projectId: string, onMade: (session: any, text: string) => void }} options */
export function newSession({ projectId, onMade }) {
  const project = store.projects.find((row) => row.id === projectId)
  const presets = (store.catalog?.presets || []).toSorted((a, b) => Number(a.key === 'shell') - Number(b.key === 'shell'))
  let preset = presets.some((row) => row.key === localStorage.getItem(LAST)) ? localStorage.getItem(LAST) : presets[0]?.key
  let picked = defaultBrain(preset)
  /** 這一種可以選的模型 @type {any} */
  let brain = null
  const body = el('div', 'new-session')
  const agents = el('div', 'agent-grid')
  const brainBox = el('div', 'rows is-card')
  const first = field({ label: '第一句話', placeholder: '要它做什麼？也可以先空著', lines: 3 })
  const go = button({ label: '開始', className: 'btn btn-primary btn-wide', run: () => void start() })
  go.dataset.haptic = 'confirm'

  function paintAgents() {
    agents.replaceChildren(...presets.map((row) => {
      const node = button({ icon: agentIcon(row.key), label: row.key === 'shell' ? '一般終端機' : row.label, className: `agent-choice${row.key === preset ? ' is-picked' : ''}`, run: () => { preset = row.key; picked = defaultBrain(preset); localStorage.setItem(LAST, preset); paintAgents(); void paintBrain() } })
      node.setAttribute('aria-pressed', String(row.key === preset))
      return node
    }))
    first.node.querySelector('.field-label').textContent = preset === 'shell' ? '第一個指令' : '第一句話'
  }
  async function paintBrain() {
    const mine = preset
    brainBox.hidden = true
    const next = preset === 'shell' ? null : await brainOf(preset)
    if (mine !== preset) return
    brain = next
    drawBrain()
  }
  function drawBrain() {
    brainBox.hidden = !brain
    if (brain) brainBox.replaceChildren(listRow({ label: '模型', value: brainName(brain, picked), more: true, run: () => pickBrain({ title: '模型', models: brain, ...picked, auto: '自動', done: (next) => { picked = next; drawBrain() } }) }))
  }
  async function start() {
    go.disabled = true
    const text = first.input.value.trim()
    const made = await attempt(desk('remote:start', { projectId, preset, ...picked, text }))
    go.disabled = false
    if (!made) return
    panel.close()
    onMade(made, text)
  }

  paintAgents()
  void paintBrain()
  body.append(agents, brainBox, first.node, go)
  const panel = sheet({ title: project ? `在「${project.name}」開新的` : '開新的', body })
}

/** 選資料夾：第一層就是電腦「檔案」頁左邊釘選的那一排 @param {{ onAdded: (id: string) => void }} options */
export function addProject({ onAdded }) {
  const list = el('div', 'rows')
  const where = el('p', 'path-now')
  const use = button({ label: '把這個資料夾加進來', className: 'btn btn-primary btn-wide', run: () => void add(here) })
  const make = button({ label: '在這裡新建資料夾', className: 'btn btn-wide', run: () => void create() })
  const foot = el('div', 'sheet-foot')
  foot.append(make, use)
  const panel = sheet({ title: '加入專案', body: [where, list, foot], tall: true, onClose: () => release?.() })
  const trail = []
  let here = ''
  let release = null

  /** Windows 是磁碟代號，Mac、Linux 是掛載的位置 */
  const driveName = ({ letter, path }) => (/^[A-Z]:/i.test(path) ? `${letter} 磁碟` : path === '/' ? '整台電腦' : path.split('/').pop())
  const SKIP = new Set(['recyclebin', 'thispc'])
  async function roots() {
    here = ''
    release?.()
    release = null
    foot.hidden = true
    where.textContent = '電腦上釘選的資料夾'
    list.replaceChildren(skeleton(6))
    const row = await attempt(desk('explorer:bootstrap'))
    if (!row) return
    const known = row.places.filter((place) => !SKIP.has(place.path))
    list.replaceChildren(
      ...known.map((place) => listRow({ label: place.label, note: place.path, icon: 'folder', more: true, run: () => void enter(place.path) })),
      ...row.drives.map((drive) => listRow({ label: driveName(drive), icon: 'desktop', more: true, run: () => void enter(drive.path) }))
    )
  }
  async function enter(dir) {
    if (here) trail.push(here)
    await show(dir)
  }
  async function show(dir) {
    here = dir
    release ||= onBack(up)
    foot.hidden = false
    where.textContent = dir
    list.replaceChildren(skeleton(6))
    const data = await attempt(desk('explorer:listDir', dir, {}))
    if (here !== dir) return
    const folders = (data?.entries || []).filter((entry) => entry.dir && !entry.hidden).sort((a, b) => b.mtimeMs - a.mtimeMs)
    const known = new Set(store.projects.map((project) => project.path.toLowerCase()))
    list.replaceChildren(listRow({ label: '回上一層', icon: 'back', run: up }),
      ...folders.map((entry) => listRow({ label: entry.name, note: known.has(entry.path.toLowerCase()) ? '已經是專案' : '', icon: 'folder', more: true, run: () => void enter(entry.path) })),
      ...(folders.length ? [] : [empty('裡面沒有資料夾', '可以直接把這一層加進來。')]))
    panel.node.querySelector('.sheet-body').scrollTop = 0
  }
  function up() { const back = trail.pop(); if (back) void show(back); else void roots() }

  async function create() {
    const name = await askInput('新資料夾的名字')
    if (!name) return
    const made = await attempt(desk('explorer:createEntry', here, name, true))
    if (made) await enter(made.path || `${here.replace(/[\\/]$/, '')}${here.includes('\\') ? '\\' : '/'}${name}`)
  }
  async function add(path) {
    use.disabled = true
    const done = await attempt(desk('workspace:addDropped', [path]))
    use.disabled = false
    if (!done) return
    await loadProjects()
    const found = store.projects.find((project) => project.path.toLowerCase() === path.toLowerCase())
    panel.close()
    if (found) onAdded(found.id)
    else toast('這個資料夾沒有加進來。', true)
  }
  void roots()
}

