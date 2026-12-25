'use strict'

/**
 * 把 Word、Excel、簡報（docx／xlsx／pptx 與 OpenDocument）裡的字抽出來。
 * 這些檔案都是 zip 包著 XML，只讀文字與表格，不管版面。
 */

const { readEntry } = require('../explorer/zip')

const MAX_XML = 64 * 1024 * 1024
/** 試算表最多讀到第幾欄；再過去多半是格式留下的空格子 */
const MAX_COLUMNS = 200
const MAX_REPEAT = 50
/** 一份檔案最多抽這麼多字 */
const MAX_CHARS = 5 * 1000 * 1000

/** 群組：CDATA、結尾斜線、標籤名（不含前綴）、屬性、自己收尾、文字 */
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)(?:[\w.-]+:)?([\w.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<[^>]*>|([^<]+)/g
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

const decode = (raw) => raw.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex, dec, name) => {
  const code = hex ? parseInt(hex, 16) : Number(dec)
  if (name) return ENTITIES[name] ?? whole
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
})

/** 屬性值，不管前綴 */
const attr = (raw, name) => decode(raw.match(new RegExp(`(?:^|[\\s:])${name}\\s*=\\s*["']([^"']*)["']`))?.[1] || '')

/** 逐個標籤走一遍；`skip` 裡的標籤整段不看 */
function walk(xml, { open = () => {}, close = () => {}, text = () => {}, skip = [] }) {
  let hidden = 0
  for (const [, cdata, end, name, attrs, empty, plain] of xml.matchAll(TOKEN)) {
    if (name && skip.includes(name) && !empty) hidden += end ? -1 : 1
    if (hidden > 0) continue
    if (name && !end) { open(name, attrs); if (empty) close(name) }
    else if (name) close(name)
    else if (cdata || plain) text(cdata ?? decode(plain))
  }
}

/** 寫字的紙：表格的一格先寫在自己的小紙上，整格寫完才接回那一行 */
function createPaper() {
  const layers = ['']
  const rows = []
  const write = (text) => { layers[layers.length - 1] += text }
  return {
    write,
    openRow: () => rows.push([]),
    openCell: () => layers.push(''),
    closeCell: (repeat = 1) => {
      const cell = layers.length > 1 ? layers.pop().trim().replace(/\s*\n\s*/g, ' ') : ''
      rows.at(-1)?.push(...Array(cell ? Math.min(repeat, MAX_REPEAT) : Math.min(repeat, MAX_COLUMNS)).fill(cell))
    },
    closeRow: () => write(rowText(rows.pop() || [])),
    text: () => layers[0]
  }
}

/** 一列；後面的空格子不要 */
function rowText(cells) {
  const last = cells.findLastIndex(Boolean)
  return last < 0 ? '' : `| ${cells.slice(0, last + 1).join(' | ')} |\n`
}

/** 打開一份檔案，回傳「讀裡面某個 XML」的函式；沒有就是空字串 */
const opener = (file) => async (name) => (await readEntry(file, name, MAX_XML))?.toString('utf8') || ''

/** 關聯檔：代號 → 裡面的路徑 */
async function relationsOf(xml, part) {
  const [, dir, name] = part.match(/^(.*\/)?([^/]+)$/)
  const map = new Map()
  walk(await xml(`${dir || ''}_rels/${name}.rels`), {
    open: (tag, raw) => {
      if (tag !== 'Relationship') return
      const target = attr(raw, 'Target')
      const url = new URL(target, `x:/${dir || ''}`)
      map.set(attr(raw, 'Id'), { path: decodeURIComponent(url.pathname).replace(/^\/+/, ''), type: attr(raw, 'Type').split('/').pop() })
    }
  })
  return map
}

/* ── Word 與簡報（兩種的段落、表格標籤同名） ── */

/** 樣式代號 → 第幾層標題；中文版 Word 的代號是數字，要看名稱 */
function headingLevels(xml) {
  const levels = new Map()
  let id = ''
  walk(xml, {
    open: (tag, raw) => {
      if (tag === 'style') id = attr(raw, 'styleId')
      const level = tag === 'name' ? attr(raw, 'val').match(/^heading (\d)$/i)?.[1] : ''
      if (level) levels.set(id, Number(level))
    }
  })
  return levels
}

function readFlow(xml, levels = new Map()) {
  const paper = createPaper()
  let run = 0
  let writing = false
  walk(xml, {
    // Fallback 是同一段字的舊格式備份；fld 是頁碼
    skip: ['Fallback', 'fld'],
    open: (tag, raw) => {
      if (tag === 'tr') paper.openRow()
      if (tag === 'tc') paper.openCell()
      if (tag === 'r') run += 1
      if (tag === 't') writing = true
      if (tag === 'br' || tag === 'cr') paper.write('\n')
      if (tag === 'tab' && run) paper.write('\t')
      if (tag === 'numPr') paper.write('- ')
      const level = tag === 'pStyle' && (levels.get(attr(raw, 'val')) || Number(attr(raw, 'val').match(/^Heading(\d)$/)?.[1]))
      if (level) paper.write(`\n${'#'.repeat(level)} `)
    },
    close: (tag) => {
      if (tag === 't') writing = false
      if (tag === 'r') run -= 1
      if (tag === 'p') paper.write('\n')
      if (tag === 'tc') paper.closeCell()
      if (tag === 'tr') paper.closeRow()
    },
    text: (value) => { if (writing) paper.write(value) }
  })
  return paper.text().replace(/\n{3,}/g, '\n\n').trim()
}

async function readWord(file) {
  const xml = opener(file)
  const body = readFlow(await xml('word/document.xml'), headingLevels(await xml('word/styles.xml')))
  const notes = readFlow(await xml('word/footnotes.xml'))
  return notes ? `${body}\n\n## 註腳\n${notes}` : body
}

async function readSlides(file) {
  const xml = opener(file)
  const main = await relationsOf(xml, 'ppt/presentation.xml')
  const slides = []
  walk(await xml('ppt/presentation.xml'), { open: (tag, raw) => { if (tag === 'sldId') slides.push(main.get(raw.match(/\br:id="([^"]+)"/)?.[1])?.path) } })
  const out = []
  for (const [index, slide] of slides.entries()) {
    if (!slide) continue
    const notes = [...(await relationsOf(xml, slide)).values()].find((row) => row.type === 'notesSlide')
    const said = notes ? readFlow(await xml(notes.path)) : ''
    out.push(`## 第 ${index + 1} 張\n${readFlow(await xml(slide))}${said ? `\n講稿：${said}` : ''}`)
  }
  return out.join('\n\n')
}

/* ── Excel ── */

/** 內建的日期、時間格式代號 */
const isDateId = (id) => (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)
/** 格式字串裡（引號與方括號之外）有年月日時秒 */
const isDateCode = (code) => /[ymdhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''))

/** 每種儲存格樣式是不是日期 */
function dateStyles(xml) {
  const custom = new Map()
  const styles = []
  let inside = false
  walk(xml, {
    open: (tag, raw) => {
      if (tag === 'numFmt') custom.set(attr(raw, 'numFmtId'), isDateCode(attr(raw, 'formatCode')))
      if (tag === 'cellXfs') inside = true
      if (tag === 'xf' && inside) styles.push(custom.get(attr(raw, 'numFmtId')) ?? isDateId(Number(attr(raw, 'numFmtId'))))
    },
    close: (tag) => { if (tag === 'cellXfs') inside = false }
  })
  return styles
}

/** Excel 的日期是「第幾天」；小數是時間 */
function dateText(serial, from1904) {
  const time = new Date(Math.round((serial + (from1904 ? 1462 : 0) - 25569) * 86400) * 1000)
  if (Number.isNaN(time.getTime())) return String(serial)
  const [day, clock] = time.toISOString().slice(0, 16).split('T')
  if (serial < 1) return clock
  return Number.isInteger(serial) ? day : `${day} ${clock}`
}

function sharedStrings(xml) {
  const rows = []
  let writing = false
  walk(xml, {
    // rPh 是日文注音，不是內容
    skip: ['rPh'],
    open: (tag) => { if (tag === 'si') rows.push(''); if (tag === 't') writing = true },
    close: (tag) => { if (tag === 't') writing = false },
    text: (value) => { if (writing) rows[rows.length - 1] += value }
  })
  return rows
}

const columnOf = (ref) => [...ref.replace(/\d+/g, '')].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0)
const letterOf = (column) => (column > 26 ? letterOf(Math.floor((column - 1) / 26)) : '') + String.fromCharCode(65 + (column - 1) % 26)

function cellText({ type, style, value, formula }, { strings, dates, from1904 }) {
  if (!value) return formula ? `=${formula}` : ''
  if (type === 's') return strings[Number(value)] || ''
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE'
  if (!type || type === 'n') return dates[style] ? dateText(Number(value), from1904) : String(Number(value))
  return value
}

function readSheet(xml, book) {
  const lines = []
  let size = 0
  let width = 0
  let row = null
  let cell = null
  let field = ''
  walk(xml, {
    open: (tag, raw) => {
      if (tag === 'row') row = { number: attr(raw, 'r') || String(lines.length + 1), cells: [] }
      if (tag === 'c') cell = { column: columnOf(attr(raw, 'r')) || (row?.cells.length || 0) + 1, type: attr(raw, 't'), style: Number(attr(raw, 's')) || 0, value: '', formula: '' }
      if (tag === 'v' || tag === 't') field = 'value'
      if (tag === 'f') field = 'formula'
    },
    close: (tag) => {
      if (tag === 'v' || tag === 't' || tag === 'f') field = ''
      if (tag === 'c' && row && cell.column <= MAX_COLUMNS) row.cells[cell.column - 1] = cellText(cell, book).replace(/\s*\n\s*/g, ' ')
      if (tag !== 'row' || !row || size > MAX_CHARS) return
      const line = rowText([row.number, ...Array.from(row.cells, (value) => value || '')])
      if (!row.cells.some(Boolean)) return
      width = Math.max(width, row.cells.length)
      size += line.length
      lines.push(line)
    },
    text: (value) => { if (cell && field) cell[field] += value }
  })
  if (!lines.length) return '（空的）'
  return `${rowText(['列', ...Array.from({ length: width }, (_, i) => letterOf(i + 1))])}${lines.join('')}`
}

async function readWorkbook(file) {
  const xml = opener(file)
  const main = await relationsOf(xml, 'xl/workbook.xml')
  const book = { strings: sharedStrings(await xml('xl/sharedStrings.xml')), dates: dateStyles(await xml('xl/styles.xml')), from1904: false }
  const sheets = []
  walk(await xml('xl/workbook.xml'), {
    open: (tag, raw) => {
      if (tag === 'workbookPr') book.from1904 = /^(?:1|true)$/.test(attr(raw, 'date1904'))
      if (tag === 'sheet') sheets.push({ name: attr(raw, 'name'), part: main.get(raw.match(/\br:id="([^"]+)"/)?.[1]) })
    }
  })
  const out = []
  for (const { name, part } of sheets) {
    if (part?.type === 'worksheet') out.push(`## 工作表：${name}\n${readSheet(await xml(part.path), book)}`)
  }
  return out.join('\n\n')
}

/* ── OpenDocument（LibreOffice） ── */

async function readOpenDocument(file) {
  const paper = createPaper()
  let deep = 0
  let page = 0
  let repeat = 1
  walk(await opener(file)('content.xml'), {
    skip: ['annotation', 'tracked-changes'],
    open: (tag, raw) => {
      if (tag === 'page') { page += 1; paper.write(`\n## 第 ${page} 張\n`) }
      if (tag === 'table' && /\.ods$/i.test(file)) paper.write(`\n## 工作表：${attr(raw, 'name')}\n`)
      if (tag === 'table-row') paper.openRow()
      if (tag === 'table-cell' || tag === 'covered-table-cell') { repeat = Number(attr(raw, 'number-columns-repeated')) || 1; paper.openCell() }
      if (tag === 'h') paper.write(`\n${'#'.repeat(Number(attr(raw, 'outline-level')) || 1)} `)
      if (tag === 'h' || tag === 'p') deep += 1
      if (tag === 's') paper.write(' '.repeat(Math.min(Number(attr(raw, 'c')) || 1, MAX_REPEAT)))
      if (tag === 'tab') paper.write('\t')
      if (tag === 'line-break') paper.write('\n')
    },
    close: (tag) => {
      if (tag === 'h' || tag === 'p') { deep -= 1; paper.write('\n') }
      if (tag === 'table-cell' || tag === 'covered-table-cell') paper.closeCell(repeat)
      if (tag === 'table-row') paper.closeRow()
    },
    text: (value) => { if (deep) paper.write(value) }
  })
  return paper.text().replace(/\n{3,}/g, '\n\n').trim()
}

const READERS = {
  docx: readWord, docm: readWord, dotx: readWord,
  xlsx: readWorkbook, xlsm: readWorkbook, xltx: readWorkbook,
  pptx: readSlides, pptm: readSlides, ppsx: readSlides,
  odt: readOpenDocument, ods: readOpenDocument, odp: readOpenDocument
}

module.exports = { READERS }
