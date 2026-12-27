/** Axon 交出來的檔案：手機上是一張卡片，點了抓回來看或存進手機。 */
import { icon, el } from '../ui.js'

const UNITS = ['B', 'KB', 'MB', 'GB']
export function sizeText(bytes) {
  let value = Number(bytes) || 0
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) { value /= 1024; unit += 1 }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${UNITS[unit]}`
}

export function fileCards(rows, ctx) {
  const box = el('div', 'axon-files')
  for (const row of rows) {
    const card = el('button', 'axon-file')
    card.type = 'button'
    const words = el('span', 'axon-file-words')
    words.append(el('strong', '', row.name), el('small', '', row.dir ? '資料夾，在電腦上' : sizeText(row.size)))
    card.append(icon(row.dir ? 'folder' : 'file'), words)
    card.addEventListener('click', () => ctx.onFile(row.path, row.dir))
    box.append(card)
  }
  return box
}
