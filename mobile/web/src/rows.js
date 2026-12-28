/** 工作階段的一列：哪個 CLI、叫什麼、現在怎樣。清單、側欄、專案頁共用。 */
import { agentIcon, projectOf, statusOf, titleOf } from './desk.js'
import { ago, el, icon } from './ui.js'

/** @param {any} row @param {() => void} run @param {{ project?: boolean }} [options] */
export function terminalRow(row, run, { project = false, group = '' } = {}) {
  const status = statusOf(row)
  const node = el('button', `row is-session is-${status.key}`)
  node.type = 'button'
  const words = el('span', 'row-words')
  words.append(el('span', 'row-label', titleOf(row)), el('span', 'row-note', [project && projectOf(row.projectId)?.name, row.createdAt && status.key === 'stopped' ? ago(row.createdAt) : ''].filter(Boolean).join(' · ')))
  node.append(icon(agentIcon(row.preset)), words)
  // 分組標題已經說過的狀態不重寫
  if (status.text !== group) node.append(el('span', 'state', status.text))
  node.addEventListener('click', run)
  return node
}
