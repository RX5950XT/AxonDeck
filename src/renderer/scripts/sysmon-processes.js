/**
 * 系統監控 ▸ 處理程序：清單、展開、選取與結束。
 * 每輪取樣進 `onProcessSample`；指令列與說明開起來就不會變，每個 pid 只問一次。
 */
import '../styles/processes.css'
import { electronAPI, openInFilesPage, showToast } from './app.js'
import { askConfirm } from './app-dialog.js'
import { showMenu } from './ws-menu.js'
import { buildViewRows, createProcessTable, isProcessSortKey, sortProcessRows } from './sysmon-procs.js'
import { describeProcess, friendlyName, searchText } from './proc-info.js'
import { createProcPanel } from './proc-panel.js'

const HISTORY = 60
const INFO_BATCH = 400
/** 滑鼠停在清單上這麼久沒動，就當成不是在找東西，恢復自動排序 */
const HOLD_MS = 8000

const state = {
  sample: null,
  sortKey: 'cpu',
  sortDir: 'desc',
  filter: '',
  selected: '',
  expanded: new Set(),
  closed: new Set(),
  viewRows: [],
  scrollTop: 0
}
/** `pid:啟動時間` → 來歷；null＝問過但讀不到 @type {Map<string, any>} */
const info = new Map()
/** 列的 key → 最近的 CPU／記憶體 @type {Map<string, { cpu: number[], memory: number[] }>} */
const trends = new Map()
/** 按過結束、還沒從清單消失的 pid */
const ending = new Set()
/** 上次畫出來的順序；滑鼠停在清單上時沿用，免得要點的那列跑掉 @type {Map<string, number>} */
let lastOrder = new Map()
let pointerAt = 0
let asking = false
let visible = false
let owner = { key: '', name: '' }
/** @type {ReturnType<typeof createProcessTable> | null} */
let table = null
/** @type {ReturnType<typeof createProcPanel> | null} */
let panel = null
/** @type {{ fmtBytes: (n: number) => string, fmtPct: (n: number) => string, onError: (text: string) => void }} */
let ui

const $ = (id) => document.getElementById(id)
const groupKey = (p) => `g:${p.name.toLowerCase()}`
const infoOf = (p) => info.get(`${p.pid}:${p.startedAt || 0}`)
const allMembers = () => (state.sample?.processes || []).flatMap((group) => group.members.map((m) => ({ ...m, name: group.name })))

/** 這一組的代表：有視窗的優先，其次最早開的（通常是主程式） */
const leadOf = (group) => group.members.find((m) => m.app)
  || group.members.reduce((a, b) => ((b.startedAt || Infinity) < (a.startedAt || Infinity) ? b : a))

/** 有些成員（受保護的服務）讀不到檔案說明：代表的那個沒有就找別的 */
function titleOf(group) {
  const about = [leadOf(group), ...group.members].map(infoOf).find((one) => one?.description)
  return friendlyName(group.name, about)
}

function decorate(group) {
  const about = infoOf(leadOf(group))
  const title = titleOf(group)
  const notes = [title.toLowerCase() === group.name.toLowerCase() ? '' : group.name, group.count === 1 ? describeProcess(group.name, about) : '']
  return {
    ...group, key: groupKey(group), title, note: notes.filter(Boolean).join(' · '),
    ending: group.pids.every((pid) => ending.has(pid))
  }
}

function decorateMember(group, m) {
  const label = describeProcess(group.name, infoOf(m))
  // 主程式的指令列多半只有一串 -- 開頭的參數，看不出是誰
  const plain = !label || label.startsWith('-')
  return {
    ...m, key: `p:${m.pid}`, member: true, name: group.name, system: group.system, exePath: group.exePath, icon: group.icon, count: 1,
    title: plain ? (m.pid === leadOf(group).pid ? '主程式' : group.name) : label, note: plain ? label : '', ending: ending.has(m.pid)
  }
}

// ===== 排序與篩選 =====

const holding = () => Date.now() - pointerAt < HOLD_MS

function sortRows(rows) {
  const sorted = sortProcessRows(rows, state.sortKey, state.sortDir)
  if (!holding() || !lastOrder.size) return sorted
  const place = (p) => lastOrder.get(p.key) ?? Infinity
  return sorted.map((p, i) => ({ p, i })).sort((a, b) => (place(a.p) - place(b.p)) || a.i - b.i).map((x) => x.p)
}

function memberMatches(group, m, needle) {
  return String(m.pid).includes(needle) || searchText(group.name, infoOf(m)).includes(needle)
}

function rebuild() {
  if (!state.sample || !$('sysmonBody')) return
  const needle = state.filter.trim().toLowerCase()
  const groups = state.sample.processes.map(decorate)
  const named = (g) => g.title.toLowerCase().includes(needle) || g.name.toLowerCase().includes(needle)
  const shown = needle ? groups.filter((g) => named(g) || g.members.some((m) => memberMatches(g, m, needle))) : groups
  state.viewRows = buildViewRows(sortRows(shown), {
    // 找東西時全部攤開，不然結果藏在收起來的段落裡
    closed: needle ? new Set() : state.closed,
    expanded: (g) => state.expanded.has(g.key) || Boolean(needle && !named(g)),
    membersOf: (g) => sortRows(g.members
      .filter((m) => !needle || named(g) || memberMatches(g, m, needle)).map((m) => decorateMember(g, m)))
  })
  lastOrder = new Map(state.viewRows.map((row, i) => [row.key, i]))
  const total = state.sample.processes.reduce((n, p) => n + p.count, 0)
  $('sysmonProcCount').textContent = needle ? `找到 ${shown.length} 個程式` : `${groups.length} 個程式，${total} 個處理程序`
  $('sysmonProcEmpty').hidden = state.viewRows.length > 0
  // 結束了，或被篩掉了
  if (state.selected && !(needle ? lastOrder.has(state.selected) : selection())) state.selected = ''
  table?.updateHead()
  table?.renderRows()
  paintPanel()
}

/** 換了排序或篩選：不沿用舊順序 */
function resort() {
  lastOrder = new Map()
  pointerAt = 0
  rebuild()
}

// ===== 來歷 =====

/** 沒問過的 pid 一次問一批；問完重畫 */
async function askInfo() {
  if (asking || !visible) return
  const missing = allMembers().filter((m) => infoOf(m) === undefined).slice(0, INFO_BATCH)
  if (!missing.length) return
  asking = true
  const res = await electronAPI.sysmon.processInfo(missing.map((m) => m.pid)).catch(() => null)
  asking = false
  // 取樣器還沒起來會回空清單：下一輪再問，不要記成讀不到
  if (!res?.ok || !res.data.length) return
  const found = new Map(res.data.map((row) => [row.pid, row]))
  for (const m of missing) info.set(`${m.pid}:${m.startedAt || 0}`, found.get(m.pid) || null)
  rebuild()
  void askInfo()
}

function forgetGone(members) {
  const alive = new Set(members.map((m) => `${m.pid}:${m.startedAt || 0}`))
  for (const key of info.keys()) if (!alive.has(key)) info.delete(key)
  const pids = new Set(members.map((m) => m.pid))
  for (const pid of ending) if (!pids.has(pid)) ending.delete(pid)
}

function record(key, p) {
  const old = trends.get(key) || { cpu: [], memory: [] }
  trends.set(key, { cpu: [...old.cpu, p.cpu].slice(-HISTORY), memory: [...old.memory, p.memory].slice(-HISTORY) })
}

export function onProcessSample(sample) {
  state.sample = sample
  const members = allMembers()
  forgetGone(members)
  const keys = new Set()
  for (const [key, p] of [...sample.processes.map((g) => [groupKey(g), g]), ...members.map((m) => [`p:${m.pid}`, m])]) {
    keys.add(key)
    record(key, p)
  }
  for (const key of trends.keys()) if (!keys.has(key)) trends.delete(key)
  if (!visible) return
  rebuild()
  void askInfo()
}

// ===== 選取 =====

/** 選中的那一列（含它所屬的那組）；已經結束就是 null */
function selection() {
  for (const raw of state.sample?.processes || []) {
    if (groupKey(raw) === state.selected) return { row: decorate(raw), group: raw, members: raw.members }
    const m = raw.members.find((one) => `p:${one.pid}` === state.selected)
    if (m) return { row: decorateMember(raw, m), group: raw, members: [m] }
  }
  return null
}

function select(key) {
  state.selected = key
  table?.renderRows()
  paintPanel()
  const at = selection()
  if (!at || at.members.length !== 1 || owner.key === key) return
  owner = { key, name: '' }
  electronAPI.sysmon.detail(at.members[0].pid).then((res) => {
    if (owner.key !== key || !res?.ok || !res.data?.owner) return
    owner = { key, name: res.data.owner }
    paintPanel()
  })
}

function toggle(key) {
  if (key.startsWith('p:')) return
  const set = key.startsWith('s:') ? state.closed : state.expanded
  if (!set.delete(key.startsWith('s:') ? key.slice(2) : key)) set.add(key.startsWith('s:') ? key.slice(2) : key)
  rebuild()
}

/** 一路往上是誰開的（父程序的 pid 被別人拿去用過就到此為止） */
function openedBy(m) {
  const byPid = new Map(allMembers().map((one) => [one.pid, one]))
  const chain = []
  for (let p = m; chain.length < 5;) {
    const parent = byPid.get(p.parentPid)
    if (!parent || parent.pid === p.pid || (parent.startedAt && p.startedAt && parent.startedAt > p.startedAt)) break
    chain.push(parent.name)
    p = parent
  }
  return chain.join(' ← ')
}

function runningFor(startedAt) {
  if (!startedAt) return ''
  const minutes = Math.max(0, Math.floor((Date.now() - startedAt) / 60000))
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24]
  const text = days ? `${days} 天 ${hours} 小時` : hours ? `${hours} 小時 ${minutes % 60} 分` : `${minutes} 分`
  return `${text}（${new Date(startedAt).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} 開的）`
}

function factsOf({ row, group, members }) {
  const lead = members.length === 1 ? members[0] : leadOf(group)
  const about = infoOf(lead)
  const one = members.length === 1
  return [
    ['服務', one ? about?.services : ''],
    ['發行者', about?.company],
    ['已執行', runningFor(lead.startedAt)],
    ['由誰開啟', openedBy(lead)],
    ['使用者', one && owner.key === state.selected ? owner.name : ''],
    ['PID', one ? String(lead.pid) : ''],
    ['位置', row.exePath],
    ['指令', one ? about?.command : '']
  ].filter(([, value]) => value)
}

function paintPanel() {
  const at = state.selected ? selection() : null
  $('sysmonProcLayout')?.classList.toggle('has-panel', Boolean(at))
  if (!at) { panel?.update(null); return }
  const { row, group, members } = at
  const trend = trends.get(row.key) || { cpu: [], memory: [] }
  panel?.update({
    icon: group.icon, title: row.title, sub: row.member ? titleOf(group) : row.note,
    hung: row.hung, locked: row.locked, count: members.length, path: group.exePath,
    canQuit: !row.locked && members.some((m) => m.app),
    cpu: trend.cpu, memory: trend.memory, cpuText: ui.fmtPct(row.cpu), memoryText: ui.fmtBytes(row.memory),
    facts: factsOf(at)
  })
}

// ===== 動作 =====

async function end(pids, opts) {
  for (const pid of pids) ending.add(pid)
  rebuild()
  const res = await electronAPI.sysmon.kill(pids, opts).catch(() => null)
  if (res?.ok) { ui.onError(''); return }
  for (const pid of pids) ending.delete(pid)
  rebuild()
  ui.onError(res?.error?.message || '結束處理程序失敗')
}

/** 只對有視窗的送關閉訊息：沒有視窗的收不到，會被回報成失敗 */
function quit() {
  const at = selection()
  if (at && !at.row.locked) void end(at.members.filter((m) => m.app).map((m) => m.pid), { force: false })
}

function childrenOf(pids) {
  const all = allMembers()
  const found = new Set(pids)
  // 清單沒有照父子排：掃到不再增加為止
  for (let size = 0; size !== found.size;) {
    size = found.size
    for (const m of all) if (found.has(m.parentPid)) found.add(m.pid)
  }
  return all.filter((m) => found.has(m.pid) && !pids.includes(m.pid))
}

async function kill(tree) {
  const at = selection()
  if (!at || at.row.locked) return
  const pids = at.members.map((m) => m.pid)
  const kids = tree ? childrenOf(pids) : []
  const names = [...new Set(kids.map((m) => m.name))]
  const name = at.row.member ? `${titleOf(at.group)}：${at.row.title}` : at.row.title
  const ok = await askConfirm(pids.length > 1 ? `強制結束「${name}」全部 ${pids.length} 個？` : `強制結束「${name}」？`, {
    desc: [
      '沒存檔的資料會不見。',
      kids.length ? `會一起結束它開的 ${kids.length} 個：${names.slice(0, 8).join('、')}${names.length > 8 ? '…' : ''}。` : '',
      pids.length > 1 ? '只想結束其中一個的話，先展開再選。' : ''
    ].filter(Boolean).join(''),
    confirmText: '強制結束',
    danger: true
  })
  if (ok) void end(pids, { force: true, tree })
}

function reveal() {
  const path = selection()?.group.exePath
  if (path) void openInFilesPage(path, 'file')
}

function copy(text) {
  navigator.clipboard.writeText(text).then(() => showToast('已複製'), () => showToast('複製失敗', 'error'))
}

function openMenu(e) {
  const at = selection()
  if (!at) return
  const { row, group, members } = at
  const one = members.length === 1
  const command = one ? infoOf(members[0])?.command : ''
  const locked = Boolean(row.locked)
  showMenu({ x: e.clientX, y: e.clientY }, [
    ...(!row.member && row.count > 1 ? [{ label: state.expanded.has(row.key) ? '收合' : '展開', onSelect: () => toggle(row.key) }, { sep: true }] : []),
    ...(members.some((m) => m.app) ? [{ label: '關閉程式', disabled: locked, onSelect: quit }] : []),
    { label: one ? '強制結束' : `強制結束全部 ${members.length} 個`, hint: 'Delete', danger: true, disabled: locked, onSelect: () => { void kill(false) } },
    ...(childrenOf(members.map((m) => m.pid)).length ? [{ label: '連它開的程式一起結束', danger: true, disabled: locked, onSelect: () => { void kill(true) } }] : []),
    { sep: true },
    ...(group.exePath ? [{ label: '開啟檔案位置', onSelect: reveal }, { label: '複製路徑', onSelect: () => copy(group.exePath) }] : []),
    ...(command ? [{ label: '複製指令', onSelect: () => copy(command) }] : []),
    { label: one ? '複製 PID' : '複製全部 PID', onSelect: () => copy(members.map((m) => m.pid).join(' ')) }
  ])
}

function onKey(e) {
  const rows = state.viewRows
  const at = rows.findIndex((row) => row.key === state.selected)
  const row = rows[at]
  const move = (step) => {
    let next = at + step
    while (rows[next]?.section) next += step
    if (!rows[next]) return
    pointerAt = Date.now()
    select(rows[next].key)
    table?.reveal(next)
  }
  const setOpen = (open) => { if (row && !row.member && row.count > 1 && state.expanded.has(row.key) !== open) toggle(row.key) }
  const actions = {
    ArrowDown: () => move(1), ArrowUp: () => move(at < 0 ? 1 : -1),
    ArrowRight: () => setOpen(true), ArrowLeft: () => setOpen(false),
    Delete: () => { void kill(false) }, Escape: () => select('')
  }
  if (!actions[e.key] || e.altKey || e.ctrlKey || e.metaKey) return
  e.preventDefault()
  actions[e.key]()
}

// ===== 進出 =====

export function showProcesses(sample) {
  visible = true
  if (sample) state.sample = sample
  table?.renderHead()
  rebuild()
  void askInfo()
}

export function hideProcesses() { visible = false }

/** @param {typeof ui} deps */
export function initProcesses(deps) {
  ui = deps
  table = createProcessTable({
    state, $, fmtBytes: deps.fmtBytes, fmtPct: deps.fmtPct, fmtRate: deps.fmtRate,
    onSelect: select, onToggle: toggle, onMenu: openMenu,
    onSort(key) {
      state.sortDir = state.sortKey === key ? (state.sortDir === 'desc' ? 'asc' : 'desc') : (key === 'name' || key === 'pid' ? 'asc' : 'desc')
      state.sortKey = key
      electronAPI.store.set('sysmonSort', `${key}:${state.sortDir}`)
      resort()
    }
  })
  panel = createProcPanel($('sysmonProcPanel'), { onClose: () => select(''), onQuit: quit, onKill: (tree) => { void kill(tree) }, onReveal: reveal })
  const body = $('sysmonBody')
  body.addEventListener('scroll', () => {
    state.scrollTop = body.scrollTop
    table?.renderRows()
  }, { passive: true })
  body.addEventListener('pointermove', () => { pointerAt = Date.now() }, { passive: true })
  body.addEventListener('pointerleave', () => { pointerAt = 0 })
  body.addEventListener('keydown', onKey)
  $('sysmonSearch').addEventListener('input', (e) => {
    state.filter = e.target.value
    body.scrollTop = 0
    resort()
  })
  electronAPI.store.get('sysmonSort', 'cpu:desc').then((sort) => {
    const [key, dir] = String(sort || '').split(':')
    if (!isProcessSortKey(key)) return
    state.sortKey = key
    state.sortDir = dir === 'asc' ? 'asc' : 'desc'
    rebuild()
  })
}
