/** 終端機下面那排按鍵：常用的左右滑，方向鍵與刪除按住會連發，其他的在「更多」。 */
import { button, el, haptic, sheet } from './ui.js'

const ctrl = (letter) => String.fromCharCode(letter.charCodeAt(0) - 64)
const HOLD_MS = 380
const REPEAT_MS = 75

/** [字樣, 送出的內容, 按住會不會連發] */
const STRIP = [
  ['Esc', '\x1b'], ['↑', '\x1b[A', true], ['↓', '\x1b[B', true], ['Enter', '\r'], ['⇧Tab', '\x1b[Z'], ['Tab', '\t'], ['^C', ctrl('C')],
  ['←', '\x1b[D', true], ['→', '\x1b[C', true], ['空白', ' '], ['⌫', '\x7f', true], ['^O', ctrl('O')], ['^R', ctrl('R')], ['^B', ctrl('B')]
]
const MOVES = [
  ['Home', '\x1b[H'], ['End', '\x1b[F'], ['PgUp', '\x1b[5~', true], ['PgDn', '\x1b[6~', true], ['Del', '\x1b[3~', true], ['換行', '\x1b\r'], ['Esc Esc', '\x1b\x1b']
]
/** 只寫各家 CLI 與 shell 都通用的意思 */
const NOTES = { A: '行首', C: '中斷', D: '結束', E: '行尾', K: '刪到行尾', L: '清畫面', R: '找舊指令', U: '清掉整行', W: '刪一個字', Z: '暫停' }

/** @param {(data: string) => any} press */
function keyButton([label, data, repeat], press, className = 'key') {
  let timer = 0
  let repeated = false
  const stop = () => { clearInterval(timer); timer = 0 }
  const node = button({ label, className, run: () => { if (repeated) repeated = false; else void press(data) } })
  if (!repeat) return node
  node.addEventListener('pointerdown', () => {
    repeated = false
    stop()
    timer = window.setTimeout(() => {
      repeated = true
      haptic('long')
      timer = window.setInterval(() => { if (node.isConnected) void press(data); else stop() }, REPEAT_MS)
    }, HOLD_MS)
  })
  // 開始左右滑時瀏覽器會送 pointercancel，不會變成連發
  for (const name of ['pointerup', 'pointercancel', 'pointerleave']) node.addEventListener(name, stop)
  node.addEventListener('contextmenu', (event) => event.preventDefault())
  return node
}

/** @param {(data: string) => any} press */
function openMore(press) {
  const grid = (rows) => { const box = el('div', 'key-grid'); box.append(...rows); return box }
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => {
    const node = keyButton([`^${letter}`, ctrl(letter)], press)
    if (NOTES[letter]) { node.append(el('small', '', NOTES[letter])); node.setAttribute('aria-label', `Ctrl ${letter}，${NOTES[letter]}`) }
    return node
  })
  sheet({ title: '更多按鍵', body: [grid(MOVES.map((row) => keyButton(row, press))), el('h3', 'section', 'Ctrl 加一個字母'), grid(letters)] })
}

/** @param {(data: string) => any} press @returns {HTMLElement} */
export function createKeys(press) {
  const node = el('div', 'session-keys')
  const strip = el('div', 'key-strip')
  strip.append(...STRIP.map((row) => keyButton(row, press)))
  node.append(strip, button({ icon: 'more', title: '更多按鍵', className: 'key key-more', run: () => openMore(press) }))
  return node
}
