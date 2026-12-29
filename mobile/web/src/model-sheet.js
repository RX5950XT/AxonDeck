/** 模型清單：照供應商分組，點一下就選。組多時只攤開有選中的那組，不用打字找。 */
import { button, el, empty, listRow, sheet } from './ui.js'

/** 全部加起來超過這麼多個，才把沒選中的組收起來 */
const ROOMY = 12
const NOTHING = ['還沒有模型', '到「用量與設定 › AI 設定」的供應商加一個。']

/**
 * 畫在 `host` 裡的分組清單。`group` 是空字串的直接列在最前面；`old` 的收進最後一組。
 * @param {HTMLElement} host
 * @param {{ rows: () => Array<{ value: string, label: string, note?: string, group?: string, old?: boolean }>, picked: (row: any) => boolean, run: (row: any) => void }} options
 * @returns {{ draw: () => void }}
 */
export function modelList(host, { rows, picked, run }) {
  /** 使用者自己開合過的 @type {Map<string, boolean>} */
  const chosen = new Map()
  const line = (row) => listRow({ label: row.label, note: row.note, on: picked(row), run: () => run(row) })
  function draw() {
    const all = rows()
    const groups = Map.groupBy(all, (row) => (row.old ? '較舊的版本' : row.group || ''))
    const old = groups.get('較舊的版本')
    // 舊版一律排最後
    if (old) { groups.delete('較舊的版本'); groups.set('較舊的版本', old) }
    host.replaceChildren(...[...groups].flatMap(([name, inside]) => {
      const box = el('div', 'rows')
      box.append(...inside.map(line))
      if (!name) return [box]
      const open = chosen.get(name) ?? (inside.some(picked) || (inside !== old && all.length <= ROOMY))
      const head = button({ icon: 'down', label: name, className: 'model-group', run: () => { chosen.set(name, !open); draw() } })
      head.append(el('span', 'side-count', String(inside.length)))
      head.setAttribute('aria-expanded', String(open))
      return open ? [head, box] : [head]
    }))
    if (!all.length) host.append(empty(NOTHING[0], NOTHING[1]))
  }
  return { draw }
}

/** 挑一個就關 @param {string} title @param {Array<{ value: string, id: string, group: string }>} models @param {string} picked @param {(value: string) => any} choose @param {{ none?: string }} [options] */
export function pickModel(title, models, picked, choose, { none = '' } = {}) {
  const list = el('div', 'model-list')
  const panel = sheet({ title, body: list })
  const rows = [...(none ? [{ value: '', label: none, group: '' }] : []), ...models.map((row) => ({ value: row.value, label: row.id, group: row.group }))]
  modelList(list, { rows: () => rows, picked: (row) => row.value === picked, run: (row) => { panel.close(); choose(row.value) } }).draw()
}

/** 勾選好幾個 @param {string} title @param {Array<{ value: string, label: string, note?: string, group: string }>} rows @param {string[]} picked @param {(values: string[]) => any} done */
export function pickModels(title, rows, picked, done) {
  const now = new Set(picked)
  const list = el('div', 'model-list')
  const foot = el('div', 'sheet-foot')
  const go = button({ label: '好', className: 'btn btn-primary btn-wide', run: () => { panel.close(); done([...now]) } })
  const paint = () => { go.querySelector('span').textContent = `好，共 ${now.size} 個` }
  foot.append(go)
  const panel = sheet({ title, body: [list, foot], tall: rows.length > ROOMY })
  const view = modelList(list, { rows: () => rows, picked: (row) => now.has(row.value), run: (row) => { if (!now.delete(row.value)) now.add(row.value); view.draw(); paint() } })
  view.draw()
  paint()
}
