/** 電腦上的專案與終端機：連上就抓一份，有變再重抓。離線時先給上次看到的。 */
import { terminalTabTitle } from '@desk/term-title.js'
import { mergeState } from '@desk/term-agent.js'
import { desk, link, on } from './bridge.js'
import { kept } from './computers.js'

const CACHE = 'axon.desk'
const saved = (() => { try { return JSON.parse(kept.get(CACHE) || '{}') } catch { return {} } })()

export const store = {
  projects: saved.projects || [],
  folders: saved.folders || [],
  terminals: saved.terminals || [],
  /** @type {{ presets: Array<{ key: string, label: string }>, homeDir: string } | null} */
  catalog: saved.catalog || null,
  loaded: false
}

const watchers = new Set()
/** 專案或終端機有變 @param {() => void} run */
export function onDesk(run) { watchers.add(run) }
const tell = () => { for (const run of watchers) run() }

function keep() {
  const { projects, folders, terminals, catalog } = store
  try { kept.set(CACHE, JSON.stringify({ projects, folders, terminals, catalog })) } catch { /* 存不下就算了，下次連上再抓 */ }
}

export async function loadProjects() {
  const [projects, folders] = await Promise.all([desk('workspace:listProjects'), desk('workspace:listFolders')])
  Object.assign(store, { projects: projects.map(({ id, name, path, folderId, missing }) => ({ id, name, path, folderId, missing })), folders })
  keep()
  tell()
}

export async function loadTerminals() {
  store.terminals = await desk('terminal:list')
  keep()
  tell()
}

let queued = 0
/** 一連串變動只重抓一次 */
export function terminalsSoon() {
  clearTimeout(queued)
  queued = window.setTimeout(() => { if (link.state === 'ready') loadTerminals().catch((error) => console.warn(error)) }, 350)
}

async function loadAll() {
  await Promise.all([loadProjects(), loadTerminals(), desk('terminal:catalog').then((catalog) => { store.catalog = { presets: catalog.presets, homeDir: catalog.homeDir } })])
  store.loaded = true
  keep()
  tell()
}

const patch = (id, change) => {
  let hit = false
  store.terminals = store.terminals.map((row) => { if (row.id !== id) return row; hit = true; return { ...row, ...change(row) } })
  if (hit) tell()
  else terminalsSoon()
}

export function bindDesk() {
  on('native:state', ({ state }) => { if (state === 'ready') loadAll().catch((error) => console.warn(error)); else tell() })
  on('terminal:agent', ({ id, ...agent }) => patch(id, (row) => ({ agent: { ...row.agent, ...agent } })))
  on('terminal:status', ({ id, state, exitCode, title }) => patch(id, () => ({ state, exitCode, ...(title === undefined ? {} : { osTitle: title }) })))
  on('terminal:session', terminalsSoon)
  on('terminal:created', terminalsSoon)
  on('workspace:projectsChanged', () => void loadProjects().catch(() => {}))
  on('remote:changed', ({ what }) => {
    if (what === 'terminals') terminalsSoon()
    if (what === 'projects') void loadProjects().catch(() => {})
  })
}

/* ── 說法 ── */

export const projectOf = (id) => store.projects.find((row) => row.id === id)
export const terminalOf = (id) => store.terminals.find((row) => row.id === id)
/** Claude 會在標題前面放轉圈的星號，手機上狀態已經另外寫了 */
export const titleOf = (row) => terminalTabTitle(row).replace(/^[\s·*✢✳✶✻✽◐◑◒◓\u2801-\u28ff]+\s+/u, '') || '終端機'
export const agentName = (key) => store.catalog?.presets.find((row) => row.key === key)?.label || key
export const agentIcon = (key) => (key === 'shell' || !key ? 'shell' : key)

/** 一句話的狀態 @returns {{ key: 'waiting' | 'running' | 'background' | 'idle' | 'stopped', text: string }} */
export function statusOf(row) {
  const agent = row?.agent || {}
  const key = row?.preset === 'shell' && !agent.state ? row.state : mergeState({ host: row?.state, hook: agent.state, sure: agent.sure })
  if (key === 'waiting') return { key: 'waiting', text: '等你回答' }
  if (key === 'running') return { key: 'running', text: '進行中' }
  if (key === 'exited' || key === 'stopped') return { key: 'stopped', text: '沒在跑' }
  if (agent.background) return { key: 'background', text: '背景還在做' }
  return { key: 'idle', text: '做完了' }
}

const ORDER = { waiting: 0, running: 1, background: 2, idle: 3, stopped: 4 }
/** 先放在等你的，再放正在做的，其餘照新舊 */
export const sortTerminals = (rows) => [...rows].sort((a, b) => ORDER[statusOf(a).key] - ORDER[statusOf(b).key] || (b.createdAt || 0) - (a.createdAt || 0))
