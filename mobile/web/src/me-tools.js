/** AI 設定下半：記憶與設定檔、MCP、Skills、外掛、子代理、Hooks。每種一頁，上面切換是哪一家的。 */
import { EVENTS, GROUPS } from '@desk/cc-loaded-names.js'
import { renderMarkdown } from '@desk/markdown.js'
import { desk, native } from './bridge.js'
import { attempt, button, card, el, empty, listRow, sheet, skeleton, toast, toggleRow } from './ui.js'

const LAST = 'axon.toolHome'

/** @param {(title: string, fill: (box: HTMLElement) => any) => void} enter @returns {HTMLElement[]} */
export function toolPages(enter) {
  const go = (title, method, fill) => () => enter(title, (box) => perHome(box, method, fill))
  return [
    listRow({ label: '記憶與設定檔', icon: 'text', more: true, run: go('記憶與設定檔', 'ccswitch:skillHomes', memory) }),
    listRow({ label: 'MCP', icon: 'proxy', more: true, run: go('MCP', 'ccswitch:mcpHomes', mcp) }),
    listRow({ label: 'Skills', icon: 'sparkles', more: true, run: go('Skills', 'ccswitch:skillHomes', skills) }),
    listRow({ label: '外掛', icon: 'puzzle', more: true, run: go('外掛', 'ccswitch:skillHomes', plugins) }),
    listRow({ label: '子代理', icon: 'bubbles', more: true, run: go('子代理', 'ccswitch:skillHomes', agents) }),
    listRow({ label: 'Hooks', icon: 'activity', more: true, run: go('Hooks', 'ccswitch:skillHomes', hooks) })
  ]
}

async function perHome(box, method, fill) {
  // 共用資料夾只放 Skills
  const homes = (await desk(method)).filter((home) => home.id !== 'agents' || fill === skills)
  const tabs = el('div', 'tabs is-scroll')
  const body = el('div')
  const open = (home) => {
    localStorage.setItem(LAST, home.id)
    for (const node of tabs.children) node.setAttribute('aria-selected', String(node.dataset.key === home.id))
    // 每次換一個新的盒子：上一家慢回來的結果不會蓋到這一家
    const next = el('div', 'stack')
    next.append(skeleton(5))
    body.replaceChildren(next)
    void attempt(fill(next, home))
  }
  for (const home of homes) {
    const node = button({ label: home.label, className: 'tab', run: () => open(home) })
    node.dataset.key = home.id
    tabs.append(node)
  }
  box.replaceChildren(tabs, body)
  open(homes.find((home) => home.id === localStorage.getItem(LAST)) || homes[0])
  tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' })
}

async function show(title, work) {
  const data = await attempt(work)
  if (!data) return
  const words = el('div', 'md-content doc')
  // 開頭那段設定（名稱、說明）清單上已經有了
  const text = (data.content || '').replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
  words.append(renderMarkdown(text.trim() || '（空的）', 0, '', { openLink: (url) => native('openLink', url), image: (label) => document.createTextNode(label) }))
  sheet({ title, body: [...(data.path ? [el('p', 'path-now', data.path)] : []), words, ...(data.truncated ? [el('p', 'side-note', '太長了，只顯示前面這段。')] : [])], tall: true })
}

/** 「還會載入」：不是自己放的，只能看 @param {any} home @param {'skills' | 'agents' | 'mcp' | 'hooks'} kind */
async function loaded(home, kind) {
  const data = await desk('ccswitch:listLoaded', home.id, kind).catch(() => null)
  if (!data?.supported) return { count: 0, nodes: [] }
  const line = (item) => toggleRow({
    label: (kind === 'hooks' && EVENTS[item.name]) || item.name, note: [item.badges?.join('、'), item.description].filter(Boolean).join(' · '), on: item.enabled !== false,
    open: item.path || item.content ? () => void show(item.name, desk('ccswitch:readLoaded', home.id, kind, item.id)) : undefined
  })
  const nodes = GROUPS.map(([origin, title]) => [title, data.rows.filter((row) => row.origin === origin)]).filter(([, rows]) => rows.length)
    .flatMap(([title, rows]) => [el('h3', 'section', /** @type {string} */ (title)), card(.../** @type {any[]} */ (rows).map(line))])
  return { count: data.rows.length, nodes: [...nodes, ...(data.note ? [el('p', 'side-note', data.note)] : [])] }
}

/** 自己的在上面、別處載入的在下面 @param {HTMLElement} box @param {any} home @param {any} kind @param {HTMLElement[]} own @param {string} none */
async function withLoaded(box, home, kind, own, none) {
  const mine = own.length ? [card(...own)] : []
  if (mine.length) box.replaceChildren(...mine)
  const { nodes, count } = await loaded(home, kind)
  box.replaceChildren(...mine, ...(mine.length || count ? [] : [empty(none, `${home.label} 目前沒有。`)]), ...nodes)
}

const mcp = async (box, home) => {
  const { servers } = await desk('ccswitch:listMcp', home.id)
  await withLoaded(box, home, 'mcp', servers.map((row) => toggleRow({
    label: row.id, note: row.spec?.url || [row.spec?.command, ...(row.spec?.args || [])].join(' ').slice(0, 120), on: row.enabled, change: (on) => desk('ccswitch:toggleMcp', home.id, row.id, on)
  })), '還沒接 MCP')
}
const skills = async (box, home) => {
  const { skills: rows } = await desk('ccswitch:listSkills', home.id)
  await withLoaded(box, home, 'skills', rows.map((row) => toggleRow({
    label: row.name, note: row.description, on: row.enabled, change: (on) => desk('ccswitch:setSkillEnabled', home.id, row.id, on), open: () => void show(row.name, desk('ccswitch:readSkill', home.id, row.id))
  })), '還沒有 Skill')
}
const agents = async (box, home) => {
  const { agents: rows } = await desk('ccswitch:listAgents', home.id)
  await withLoaded(box, home, 'agents', rows.map((row) => toggleRow({
    label: row.name, note: row.description, on: row.enabled, change: (on) => desk('ccswitch:setAgentEnabled', home.id, row.id, on), open: () => void show(row.name, desk('ccswitch:readAgent', home.id, row.id))
  })), '還沒有子代理')
}
const hooks = (box, home) => withLoaded(box, home, 'hooks', [], '沒有 Hook')

async function plugins(box, home) {
  const { supported, plugins: rows } = await desk('ccswitch:listPlugins', home.id)
  if (!rows.length) { box.replaceChildren(empty(supported ? '還沒裝外掛' : '這家不支援外掛', supported ? '在電腦的「AI 設定 › 外掛」安裝。' : `${home.label} 沒有外掛功能。`)); return }
  box.replaceChildren(card(...rows.map((row) => toggleRow({
    label: row.name, note: [row.version, row.description].filter(Boolean).join(' · '), on: row.enabled, open: () => void show(row.name, desk('ccswitch:readPlugin', home.id, row.id)),
    change: row.canToggle ? (on) => desk('ccswitch:setPluginEnabled', home.id, row.id, on) : null
  }))))
}

async function memory(box, home) {
  const rows = await desk('ccswitch:memoryFiles', home.id)
  box.replaceChildren(card(...rows.map((row) => listRow({ label: row.file, note: row.exists ? row.path : '還沒有，存了就會建立', icon: 'file', more: true, run: () => void write(home, row) }))))
}
async function write(home, { file }) {
  const data = await attempt(desk('ccswitch:readMemory', home.id, file))
  if (data === undefined) return
  const area = /** @type {HTMLTextAreaElement} */ (el('textarea', 'big-text is-code'))
  area.value = typeof data === 'string' ? data : data?.content ?? ''
  area.spellcheck = false
  area.setAttribute('aria-label', file)
  const save = button({ label: '存起來', className: 'btn btn-primary btn-wide', run: async () => { if (await attempt(desk('ccswitch:writeMemory', home.id, file, area.value)) !== undefined) { toast('存好了'); panel.close() } } })
  const panel = sheet({ title: file, body: [area, save], tall: true })
}
