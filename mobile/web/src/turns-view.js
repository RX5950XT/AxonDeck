/**
 * 工作階段的對話畫面：你說的話、它的回答，中間做的事收成一行「做了 12 步」，點開才看細節。
 */
import { renderMarkdown } from '@desk/markdown.js'
import { native } from './bridge.js'
import { button, el, empty, icon, toast } from './ui.js'

const NAMES = [
  [/^(bash|shell|exec_command|local_shell|run_command|run_terminal_cmd|powershell)/i, '跑指令'],
  [/^(edit|multiedit|write|write_file|apply_patch|search_replace|replace|create_file|str_replace|notebookedit|write_to_file|update)/i, '改檔案'],
  [/^(read|read_file|view_file|view|cat|notebookread)/i, '看檔案'],
  [/^(grep|glob|search|find|list|ls|codebase_search|file_search)/i, '找東西'],
  [/^(web|fetch|browser|open_page)/i, '上網查'],
  [/^(task|agent|spawn)/i, '派幫手'],
  [/^(todo|update_plan|plan)/i, '更新待辦'],
  [/^(askuser|ask_user|question)/i, '問你']
]
const SUBJECTS = ['description', 'command', 'cmd', 'file_path', 'filePath', 'path', 'target_file', 'AbsolutePath', 'CommandLine', 'TargetFile', 'pattern', 'query', 'url', 'prompt', 'skill', 'name']
const NEAR_END = 90

export const toolLabel = (name) => NAMES.find(([test]) => test.test(name))?.[1] || name.replace(/^mcp__/, '').replace(/__/g, ' · ')

function readInput(detail) {
  try { const value = JSON.parse(detail); return value && typeof value === 'object' ? value : {} } catch { return {} }
}
function subjectOf(turn) {
  const input = readInput(turn.detail)
  const key = SUBJECTS.find((name) => typeof input[name] === 'string' && input[name])
  const text = key ? input[key] : Object.keys(input).length ? '' : turn.detail
  const line = String(text).trim().split('\n')[0]
  return /path|file/i.test(key || '') ? line.split(/[\\/]/).slice(-2).join('/') : line.slice(0, 160)
}

function detailNodes(turn) {
  const input = readInput(turn.detail)
  const edits = Array.isArray(input.edits) ? input.edits : typeof input.old_string === 'string' ? [input] : []
  if (edits.length) {
    const box = el('pre', 'diff')
    for (const { old_string: before = '', new_string: after = '' } of edits) {
      for (const line of before.split('\n')) box.append(el('span', 'is-removed', `- ${line}\n`))
      for (const line of after.split('\n')) box.append(el('span', 'is-added', `+ ${line}\n`))
    }
    return [box]
  }
  const text = input.command || input.cmd || input.CommandLine || input.content || (Object.keys(input).length ? JSON.stringify(input, null, 2) : turn.detail)
  return text && text !== '{}' ? [el('pre', '', typeof text === 'string' ? text : JSON.stringify(text))] : []
}

/** @param {HTMLElement} box @param {{ earlier: () => Promise<any>, onImage?: (url: string) => void }} on */
export function createTurns(box, { earlier }) {
  const list = el('div', 'turns')
  const more = button({ label: '看更早的', className: 'btn btn-quiet turns-more', run: () => void loadEarlier() })
  const toEnd = button({ icon: 'down', title: '到最新的', className: 'to-end', run: () => jump(true) })
  more.hidden = true
  toEnd.hidden = true
  box.append(more, list)
  box.parentElement.append(toEnd)

  /** key → 畫好的那一塊 @type {Map<string, { turn: any, node: HTMLElement, group?: any }>} */
  let shown = new Map()
  /** 還沒有結果的工具，照順序 @type {any[]} */
  let open = []
  let pending = []
  let pinned = true
  let loading = false

  const jump = (smooth = false) => { pinned = true; box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'instant' }) }
  box.addEventListener('scroll', () => {
    pinned = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END
    toEnd.hidden = pinned
    if (box.scrollTop < 300 && !more.hidden && !loading) void loadEarlier()
  }, { passive: true })
  new ResizeObserver(() => { if (pinned) jump() }).observe(list)
  new ResizeObserver(() => { if (pinned) jump() }).observe(box)

  async function loadEarlier() {
    loading = true
    more.disabled = true
    try { await earlier() } catch (error) { toast(error.message, true) }
    more.disabled = false
    loading = false
  }

  /* ── 一塊 ── */

  function prose(turn) {
    const node = el('div', 'turn is-text')
    const body = el('div', 'md-content')
    body.append(renderMarkdown(turn.text, 0, '', { math: true, tags: true, openLink: (url) => native('openLink', url), image: (label) => document.createTextNode(label) }))
    node.append(body)
    node.append(button({ icon: 'copy', title: '複製這段回答', className: 'turn-copy', run: () => { native('copy', turn.text); toast('已複製') } }))
    return node
  }
  function said(turn) {
    const node = el('div', 'turn is-user')
    node.append(el('div', 'turn-bubble', turn.text))
    return node
  }

  /** 連續做的事是一組 */
  function makeGroup() {
    const node = el('details', 'work')
    const summary = el('summary')
    const mark = el('span', 'work-mark')
    const label = el('span', 'work-label')
    summary.append(mark, label, icon('next'))
    const steps = el('div', 'work-steps')
    node.append(summary, steps)
    const group = { node, steps, label, rows: [] }
    return group
  }
  function paintGroup(group) {
    const tools = group.rows.filter((row) => row.turn.kind === 'tool')
    const last = group.rows.at(-1)?.turn
    const waitingFor = tools.at(-1)
    const live = waitingFor && !waitingFor.result && group === lastGroup()
    group.node.classList.toggle('is-live', Boolean(live))
    group.node.classList.toggle('has-error', tools.some((row) => row.result?.error))
    if (live) group.label.textContent = `${toolLabel(waitingFor.turn.name)} ${subjectOf(waitingFor.turn)}`
    else if (!tools.length) group.label.textContent = '想了一下'
    else {
      const counts = new Map()
      for (const row of tools) { const name = toolLabel(row.turn.name); counts.set(name, (counts.get(name) || 0) + 1) }
      const parts = [...counts].sort((a, b) => b[1] - a[1])
      group.label.textContent = parts.slice(0, 3).map(([name, count]) => (count > 1 ? `${name} ${count} 次` : name)).join('、') + (parts.length > 3 ? '…' : '')
    }
    group.node.dataset.last = last?.kind || ''
  }
  const lastGroup = () => { const node = list.lastElementChild; return node?.classList.contains('work') ? node.group : null }

  function addStep(group, turn) {
    const row = { turn, result: null, group, node: el('details', 'step') }
    const summary = el('summary')
    row.state = el('span', 'step-state')
    summary.append(row.state, el('span', 'step-name', turn.kind === 'think' ? '想' : toolLabel(turn.name)), el('span', 'step-subject', turn.kind === 'think' ? turn.text.trim().split('\n')[0].slice(0, 120) : subjectOf(turn)))
    row.node.append(summary)
    row.node.addEventListener('toggle', () => { if (row.node.open) fillStep(row) })
    group.rows.push(row)
    group.steps.append(row.node)
    if (turn.kind === 'tool') open.push(row)
    return row
  }
  function fillStep(row) {
    const body = el('div', 'step-body')
    if (row.turn.kind === 'think') body.append(el('p', '', row.turn.text))
    else {
      body.append(...detailNodes(row.turn))
      if (row.result?.text) body.append(el('pre', row.result.error ? 'is-error' : '', row.result.text))
    }
    row.node.querySelector('.step-body')?.remove()
    row.node.append(body)
  }
  function giveResult(turn) {
    const at = turn.id ? open.findIndex((row) => row.turn.id === turn.id) : 0
    const row = open[at]
    if (!row) return
    open.splice(at, 1)
    row.result = turn
    row.node.classList.toggle('is-error', Boolean(turn.error))
    row.node.classList.add('is-done')
    if (row.node.open) fillStep(row)
    paintGroup(row.group)
  }

  /** @param {any[]} turns @param {{ append: (node: Node) => void, tail: () => any }} spot */
  function place(turns, spot) {
    for (const turn of turns) {
      const old = shown.get(turn.key)
      if (turn.kind === 'result') { giveResult(turn); continue }
      if (old) { if (JSON.stringify(old.turn) !== JSON.stringify(turn)) replace(old, turn); continue }
      if (turn.kind === 'tool' || turn.kind === 'think') {
        let group = spot.tail()
        if (!group) { group = makeGroup(); group.node.group = group; spot.append(group.node) }
        shown.set(turn.key, addStep(group, turn))
        paintGroup(group)
        continue
      }
      if (turn.kind === 'user') settle(turn.text)
      const node = turn.kind === 'user' ? said(turn) : turn.kind === 'text' ? prose(turn) : el('p', 'turn-note', turn.text)
      shown.set(turn.key, { turn, node })
      const before = spot.tail()
      spot.append(node)
      if (before) paintGroup(before)
    }
  }
  function replace(row, turn) {
    row.turn = turn
    if (row.group) { if (row.node.open) fillStep(row); paintGroup(row.group); return }
    const node = turn.kind === 'user' ? said(turn) : turn.kind === 'text' ? prose(turn) : el('p', 'turn-note', turn.text)
    row.node.replaceWith(node)
    row.node = node
  }

  /* ── 剛送出、對話檔還沒寫到的那句 ── */

  const flat = (text) => text.replace(/\s+/g, '')
  function settle(text) {
    const at = pending.findIndex((row) => flat(text).includes(flat(row.text).slice(0, 80)) || flat(row.text).includes(flat(text).slice(0, 80)))
    if (at < 0) return
    pending[at].node.remove()
    pending.splice(at, 1)
  }

  const bottom = {
    append: (node) => { const first = pending[0]?.node; if (first?.isConnected) first.before(node); else list.append(node) },
    tail: () => { let node = pending[0]?.node?.previousElementSibling ?? (pending.length ? null : list.lastElementChild); return node?.classList.contains('work') ? node.group : null }
  }

  return {
    /** @param {{ reset?: boolean, turns: any[], before?: number | null }} payload */
    update({ reset, turns, before }) {
      if (reset) {
        shown = new Map()
        open = []
        list.replaceChildren(...pending.map((row) => row.node))
        pinned = true
        more.hidden = !before
      }
      place(turns, bottom)
      if (!list.childElementCount) list.append(empty('還沒有對話', '在下面打字，它就會開始做。'))
      else if (list.childElementCount > 1) list.querySelector(':scope > .empty')?.remove()
      if (pinned) jump()
    },
    prepend(turns, before) {
      const part = document.createDocumentFragment()
      const height = box.scrollHeight
      const waitingNow = open
      open = []
      place(turns, { append: (node) => part.append(node), tail: () => (part.lastElementChild?.classList.contains('work') ? part.lastElementChild.group : null) })
      open = [...open, ...waitingNow]
      list.prepend(part)
      more.hidden = !before
      box.scrollTop += box.scrollHeight - height
    },
    say(text) {
      const node = said({ text })
      node.classList.add('is-pending')
      list.querySelector(':scope > .empty')?.remove()
      pending.push({ text, node })
      list.append(node)
      jump()
    },
    /** 沒送出去的收回來 */
    unsay(text) {
      pending.filter((row) => row.text === text).forEach((row) => row.node.remove())
      pending = pending.filter((row) => row.text !== text)
    },
    clear() { pending = []; shown = new Map(); open = []; more.hidden = true; list.replaceChildren(); pinned = true },
    list, jump
  }
}
