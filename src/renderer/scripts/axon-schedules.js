/**
 * Axon 獨立排程頁：查看與取消已排好的提醒與自動任務。
 */
import { askConfirm } from './app-dialog.js'
import { el } from './axon-view.js'

const $ = (id) => document.getElementById(id)
const KINDS = { remind: '提醒', task: '自動做事' }
const EXAMPLES = [
  '每天早上 8:00 整理今天的科技重點新聞',
  '下午 3:00 提醒我準備開會',
  '每週一早上 9:00 列出本週待辦重點'
]

/**
 * @param {{ onOpen: (threadId: string) => void, onCancel: (id: string) => void, onTryExample: (text: string) => void }} on
 */
export function initSchedules({ onOpen, onCancel, onTryExample }) {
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
    const meta = el('div', 'axon-schedule-meta')
    meta.append(
      el('span', '', row.when),
      el('span', '', `下一次：${row.next}`)
    )
    info.append(top, meta)

    const buttons = el('div', 'axon-schedule-actions')
    const open = el('button', 'btn btn-secondary btn-sm', `前往「${titleOf(row.threadId)}」`)
    const cancel = el('button', 'btn btn-secondary btn-sm', '取消排程')
    open.type = 'button'
    cancel.type = 'button'
    open.addEventListener('click', () => onOpen(row.threadId))
    cancel.addEventListener('click', async () => {
      if (await askConfirm('取消這個排程？', { desc: `${row.when}：${row.text}`, confirmText: '取消排程', danger: true })) onCancel(row.id)
    })
    buttons.append(open, cancel)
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
