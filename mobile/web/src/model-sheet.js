/** 選模型：照供應商分組，可以打字找。 */
import { el, empty, field, listRow, sheet } from './ui.js'

/** @param {string} title @param {Array<{ value: string, id: string, group: string }>} models @param {string} picked @param {(value: string) => any} choose @param {{ none?: string }} [options] */
export function pickModel(title, models, picked, choose, { none = '' } = {}) {
  const search = field({ label: '找模型', placeholder: '找模型', type: 'search', hideLabel: true })
  const list = el('div')
  const panel = sheet({ title, body: [search.node, list], tall: true })
  const pick = (value) => { panel.close(); choose(value) }
  const draw = () => {
    const need = search.input.value.trim().toLowerCase()
    const groups = Map.groupBy(models.filter((row) => `${row.id} ${row.group}`.toLowerCase().includes(need)), (row) => row.group)
    list.replaceChildren(...(none && !need ? [listRow({ label: none, on: !picked, run: () => pick('') })] : []), ...[...groups].flatMap(([group, rows]) => {
      const box = el('div', 'rows')
      box.append(...rows.map((row) => listRow({ label: row.id, on: row.value === picked, run: () => pick(row.value) })))
      return [el('h3', 'section', group), box]
    }))
    if (!groups.size) list.append(empty(models.length ? '找不到' : '還沒有模型', models.length ? '換個字試試。' : '到「用量與設定」的供應商加一個。'))
  }
  search.input.addEventListener('input', draw)
  draw()
}
