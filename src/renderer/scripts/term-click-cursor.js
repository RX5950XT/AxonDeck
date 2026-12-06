/**
 * 點一下輸入列就把游標移過去：算出點的位置跟游標差幾個字，送同樣多的左右方向鍵。
 * 只在游標所在那一行（含終端機自動折行的續行）有效——點到別行的輸出不送任何鍵，
 * 免得 shell 把上下鍵當成翻歷史。中文一個字佔兩格但只算一次方向鍵。
 * CLI 自己開了滑鼠模式、有選取、點在連結上、畫面往上捲著時都不動作。
 */
/** @typedef {import('@xterm/xterm').Terminal} Terminal */

const MAX_MOVE_PX = 3
const MAX_CLICK_MS = 500
const MAX_KEYS = 2000

/** 滑鼠位置 → 畫面上的格子（0 起算）。 @param {Terminal} term @param {MouseEvent} event */
function cellAt(term, event) {
  const screen = term.element?.querySelector('.xterm-screen')
  if (!screen || !term.cols || !term.rows) return null
  const rect = screen.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  const col = Math.floor((event.clientX - rect.left) / (rect.width / term.cols))
  const row = Math.floor((event.clientY - rect.top) / (rect.height / term.rows))
  if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return null
  return { col, row }
}

/**
 * 游標走到（col, 緩衝區絕對列 row）要送的方向鍵；不在游標那一行就回空字串。
 * @param {Terminal} term
 * @param {number} col
 * @param {number} row
 */
export function arrowsTo(term, col, row) {
  const buf = term.buffer.active
  const cols = term.cols
  const curRow = buf.baseY + buf.cursorY
  let top = curRow
  while (top > 0 && buf.getLine(top)?.isWrapped) top--
  let bottom = curRow
  while (buf.getLine(bottom + 1)?.isWrapped) bottom++
  if (row < top || row > bottom) return ''

  // 這一行每個字的起點（線性格子位置）與寬度；寬字的後半格 width 是 0，不算一個字
  const starts = []
  let end = 0
  for (let r = top; r <= bottom; r++) {
    const line = buf.getLine(r)
    if (!line) continue
    for (let x = 0; x < cols; x++) {
      const cell = line.getCell(x)
      const width = cell?.getWidth() || 0
      if (!width) continue
      const off = (r - top) * cols + x
      starts.push({ off, width })
      if (cell.getChars() !== '') end = off + width
    }
  }
  const from = (curRow - top) * cols + Math.min(buf.cursorX, cols)
  // 點在文字後面的空白：停在文字尾（游標本來就更後面就不動）
  let to = Math.min((row - top) * cols + col, Math.max(end, from))
  const inside = starts.find((s) => s.off < to && to < s.off + s.width)
  if (inside) to = inside.off
  if (to === from) return ''
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const count = Math.min(starts.filter((s) => s.off >= lo && s.off < hi).length, MAX_KEYS)
  const key = (term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + (to < from ? 'D' : 'C')
  return key.repeat(count)
}

/**
 * @param {Terminal} term
 * @returns {() => void} 收掉監聽
 */
export function bindClickToCursor(term) {
  const el = term.element
  if (!el) return () => {}
  let down = null
  const plain = (event) => event.button === 0 && !event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey
  const onDown = (event) => {
    down = plain(event) ? { x: event.clientX, y: event.clientY, t: event.timeStamp } : null
  }
  const onUp = (event) => {
    const start = down
    down = null
    if (!start || !plain(event) || event.detail > 1) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > MAX_MOVE_PX) return
    if (event.timeStamp - start.t > MAX_CLICK_MS) return
    if (term.modes.mouseTrackingMode !== 'none' || term.hasSelection()) return
    if (el.querySelector('.xterm-cursor-pointer')) return
    const buf = term.buffer.active
    if (buf.viewportY !== buf.baseY) return
    const cell = cellAt(term, event)
    if (!cell) return
    const keys = arrowsTo(term, cell.col, buf.viewportY + cell.row)
    if (keys) term.input(keys, true)
  }
  el.addEventListener('mousedown', onDown)
  el.addEventListener('mouseup', onUp)
  return () => {
    el.removeEventListener('mousedown', onDown)
    el.removeEventListener('mouseup', onUp)
  }
}
