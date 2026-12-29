/**
 * Axon 獨立排程頁：已排好的提醒與自動任務，可以現在跑、暫停、取消。
 */
import { pressTwice } from './press-twice.js'
import { el } from './axon-view.js'

const $ = (id) => document.getElementById(id)
const KINDS = { remind: '提醒', task: '自動做事' }
const EXAMPLES = [
  '每天早上 8:00 整理今天的科技重點新聞',
  '下午 3:00 提醒我準備開會',
  '每天早上 7:30 看今天會不會下雨，會才提醒我帶傘'
]

/**
 * @param {{ onOpen: (threadId: string) => void, onCancel: (id: string) => void, onTune: (id: string, action: 'run' | 'pause' | 'resume') => void, onTryExample: (text: string) => void }} on
 */
export function initSchedules({ onOpen, onCancel, onTune, onTryExample }) {
  let rows = []
  let titleOf = (_id) => ''

  const examplesBox = $('axonScheduleExamples')
  examplesBox.replaceChildren(...EXAMPLES.map((text) => {
    const btn = el('button', 'axon-example-btn', text)
    btn.type = 'button'
    btn.addEventListener('click', () => onTryExample(text))
    return btn
  }))

  function rowNode(row) {
    const node = el('li', 'axon-schedule')
    const info = el('div', 'axon-schedule-info')
    const top = el('div', 'axon-schedule-top')
    top.append(
      el('span', `axon-schedule-kind${row.kind === 'remind' ? ' is-remind' : ''}`, KINDS[row.kind] || '排程'),
      el('strong', '', row.text)
    )
    info.append(top)
    if (row.condition) {
      const gate = el('div', 'axon-schedule-gate')
      gate.append(el('span', 'axon-schedule-if', '如果'), el('span', '', row.condition))
      info.append(gate)
    }
    const meta = el('div', 'axon-schedule-meta')
    meta.append(el('span', '', row.when), el('span', '', row.paused ? '暫停中' : `下一次：${row.next}`))
    if (row.afterMet) meta.append(el('span', '', row.afterMet))
    info.append(meta)
    if (row.checking || row.last) info.append(el('div', 'axon-schedule-last', row.checking ? '正在查…' : `上次：${row.last}`))
    node.classList.toggle('is-paused', row.paused)

    const buttons = el('div', 'axon-schedule-actions')
    const open = el('button', 'btn btn-secondary btn-sm', `前往「${titleOf(row.threadId)}」`)
    const run = el('button', 'btn btn-secondary btn-sm', row.condition ? '現在查' : '現在跑')
    const hold = el('button', 'btn btn-secondary btn-sm', row.paused ? '繼續' : '暫停')
    const cancel = el('button', 'btn btn-secondary btn-sm', '取消排程')
    for (const button of [open, run, hold, cancel]) button.type = 'button'
    run.disabled = row.checking
    run.addEventListener('click', () => onTune(row.id, 'run'))
    hold.addEventListener('click', () => onTune(row.id, row.paused ? 'resume' : 'pause'))
    open.addEventListener('click', () => onOpen(row.threadId))
    cancel.addEventListener('click', () => {
      if (pressTwice(cancel, '確定取消？')) onCancel(row.id)
    })
    buttons.append(run, hold, open, cancel)
    node.append(info, buttons)
    return node
  }

  /** @param {any[]} next @param {(id: string) => string} [names] 對話代號 → 名稱 */
  function render(next, names = titleOf) {
    rows = next
    titleOf = names
    $('axonScheduleCount').textContent = rows.length ? String(rows.length) : ''
    const summary = $('axonScheduleSummary')
    summary.textContent = rows.length ? `共 ${rows.length} 個排程` : ''
    summary.hidden = !rows.length
    $('axonScheduleList').replaceChildren(...rows.map(rowNode))
    $('axonScheduleEmpty').hidden = rows.length > 0
  }

  return { render }
}
