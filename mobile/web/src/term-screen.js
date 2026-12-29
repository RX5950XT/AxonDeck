/**
 * 終端機畫面。看對話時它在背後默默解析（看得出「正在等你選哪個」），切到終端機才放上來。
 * 放上來時把終端機調成手機的寬度；離開就還給電腦。
 */
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import { CONPTY_UNICODE } from '@desk/term-width.js'
import { themeColorsOf } from '@desk/term-themes.js'
import { viewportLines } from '@desk/term-agent.js'
import { splitForPty } from '@desk/term-write-chunks.js'
import { desk, link, on } from './bridge.js'
import { haptic } from './ui.js'

const FONT_KEY = 'axon.termFont'
const FONT = { min: 7, max: 20, start: 11 }
/** Android 沒有這個字的字型（會變空框），換成一樣寬的 */
const drawable = (data) => data.replaceAll('\u23f5', '\u25b8')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function createScreen({ onChange, onTaken }) {
  const host = document.createElement('div')
  host.className = 'term-host'
  /** @type {Terminal | null} */
  let term = null
  let fit = null
  let id = ''
  let seq = 0
  let holding = false
  let early = null
  let turn = 0
  let fontSize = Number(localStorage.getItem(FONT_KEY)) || FONT.start
  let announced = 0

  function fresh(cols, rows) {
    term?.dispose()
    host.replaceChildren()
    term = new Terminal({ cols, rows, fontSize, fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono') || 'monospace', allowProposedApi: true, scrollback: 5000, cursorBlink: false, disableStdin: true, theme: themeColorsOf('app'), drawBoldTextInBrightColors: false })
    term.unicode.register(/** @type {any} */ (CONPTY_UNICODE))
    term.unicode.activeVersion = 'conpty'
    fit = new FitAddon()
    term.loadAddon(fit)
    term.onWriteParsed(() => { cancelAnimationFrame(announced); announced = requestAnimationFrame(() => onChange?.()) })
    if (holding) show()
  }

  function show() {
    if (term.element) return
    term.open(host)
    // 手機鍵盤一律走下面的輸入框：中文輸入法直接打進終端機會漏字
    if (term.textarea) { term.textarea.readOnly = true; term.textarea.inputMode = 'none' }
    try {
      const gl = new WebglAddon()
      gl.onContextLoss(() => gl.dispose())
      term.loadAddon(gl)
    } catch { /* 沒有 WebGL 就用一般畫法 */ }
  }

  const measure = () => { const size = fit?.proposeDimensions(); return size && size.cols > 10 ? { cols: size.cols, rows: Math.max(8, size.rows) } : null }

  async function attach(next, hold) {
    const mine = ++turn
    id = next
    holding = hold
    early = []
    if (hold) { fresh(80, 24); if (!host.clientWidth) await new Promise(requestAnimationFrame) }
    const size = hold ? measure() : null
    let snapshot
    try { snapshot = await desk('remote:watch', id, size?.cols, size?.rows) } catch (error) {
      if (mine !== turn) return
      early = null
      throw error
    }
    if (mine !== turn || !snapshot) return
    fresh(size?.cols || snapshot.cols, size?.rows || snapshot.rows)
    seq = snapshot.seq
    if (snapshot.buffer) term.write(drawable(snapshot.buffer))
    // 先放掉 early 再補：不然 feed 會把同一筆又塞回正在讀的清單，永遠讀不完
    const missed = early
    early = null
    for (const row of missed) feed(row)
    onChange?.()
  }

  function feed({ id: from, data, seq: at }) {
    if (from !== id) return
    if (early) { early.push({ id: from, data, seq: at }); return }
    if (at <= seq) return
    seq = at
    term?.write(drawable(data))
  }

  const offs = [
    on('terminal:data', feed),
    on('terminal:size', (row) => { if (row.id === id && term && (term.cols !== row.cols || term.rows !== row.rows)) term.resize(row.cols, row.rows) }),
    on('terminal:stale', (row) => { if (row.id === id) void attach(id, holding).catch(() => {}) }),
    on('terminal:taken', (row) => { if (row.id === id && holding) onTaken?.() }),
    on('native:state', ({ state }) => { if (state === 'ready' && id) void attach(id, holding).catch(() => {}) })
  ]

  /* ── 大小 ── */

  let resizing = 0
  new ResizeObserver(() => {
    if (!holding || !term?.element || !host.clientWidth) return
    clearTimeout(resizing)
    resizing = window.setTimeout(resize, 160)
  }).observe(host)
  function resize() {
    const size = measure()
    if (!size || (size.cols === term.cols && size.rows === term.rows)) return
    term.resize(size.cols, size.rows)
    void desk('remote:size', size.cols, size.rows).catch(() => {})
  }
  function setFont(next) {
    const size = Math.min(FONT.max, Math.max(FONT.min, Math.round(next)))
    if (size === fontSize || !term) return
    fontSize = size
    localStorage.setItem(FONT_KEY, String(size))
    term.options.fontSize = size
    haptic('tick')
    resize()
  }

  bindTouch(host, {
    scroll: (lines, x, y) => {
      if (!term) return
      if (term.buffer.active.type === 'alternate' || term.modes.mouseTrackingMode !== 'none') {
        const cell = `${Math.max(1, Math.ceil((x / host.clientWidth) * term.cols))};${Math.max(1, Math.ceil((y / host.clientHeight) * term.rows))}`
        const step = term.modes.mouseTrackingMode === 'none' ? (lines < 0 ? '\x1b[A' : '\x1b[B') : `\x1b[<${lines < 0 ? 64 : 65};${cell}M`
        void write(step.repeat(Math.min(6, Math.abs(lines))))
      } else term.scrollLines(lines)
    },
    lineHeight: () => (term?.element ? host.clientHeight / term.rows : 16),
    font: () => fontSize, setFont
  })

  async function write(data, to = id) {
    if (!to) return
    for (const part of splitForPty(data)) await desk('terminal:write', to, part)
  }

  return {
    get id() { return id },
    host, attach, write: (data) => write(data), setFont, fontSize: () => fontSize,
    detach() { turn += 1; id = ''; holding = false; if (link.state === 'ready') void desk('remote:unwatch').catch(() => {}) },
    lines: () => (term ? viewportLines(/** @type {any} */ (term.buffer.active), term.rows) : []),
    repaint() { if (term) term.options.theme = themeColorsOf('app') },
    /** 貼上一段話再按 Enter。CLI 開了貼上模式就照它的格式包，多行才不會被拆成好幾句 */
    async say(words) {
      // 結尾是 `@檔案` 時 CLI 的檔案清單還開著，Enter 會變成選檔案；補一格空白先收掉它
      const text = /(?:^|\s)@\S+$/.test(words) ? `${words} ` : words
      // 中間會等一下，這時換到別的終端機，Enter 不能按到那邊去
      const to = id
      if (!to) throw new Error('終端機還沒接上，再送一次。')
      const wrapped = term?.modes.bracketedPasteMode && !/^\/\S/.test(text)
      await write(wrapped ? `\x1b[200~${text.replace(/\x1b\[20[01]~/g, '')}\x1b[201~` : text.replace(/\r?\n/g, '\r'), to)
      await wait(wrapped ? 180 : 260)
      await write('\r', to)
    },
    dispose() { for (const off of offs) off(); term?.dispose() }
  }
}

/** 上下拖捲動（有慣性）、兩指縮放字級；左右拖留給側欄 */
function bindTouch(host, { scroll, lineHeight, font, setFont }) {
  let last = null
  let left = 0
  let speed = 0
  let glide = 0
  let pinch = null
  const span = (touches) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY)
  const move = (dy, x, y) => {
    left += dy
    const lines = Math.trunc(left / lineHeight())
    if (!lines) return
    left -= lines * lineHeight()
    scroll(-lines, x, y)
  }
  host.addEventListener('touchstart', (event) => {
    cancelAnimationFrame(glide)
    speed = 0
    left = 0
    const box = host.getBoundingClientRect()
    if (event.touches.length === 2) { pinch = { span: span(event.touches), font: font() }; last = null; return }
    const touch = event.touches[0]
    last = { x: touch.clientX, y: touch.clientY, at: event.timeStamp, box, lock: '' }
  }, { passive: true })
  host.addEventListener('touchmove', (event) => {
    if (pinch && event.touches.length === 2) { event.preventDefault(); setFont(pinch.font * (span(event.touches) / pinch.span)); return }
    if (!last) return
    const touch = event.touches[0]
    const dy = touch.clientY - last.y
    if (!last.lock) {
      const dx = Math.abs(touch.clientX - last.x)
      if (dx < 8 && Math.abs(dy) < 8) return
      last.lock = Math.abs(dy) >= dx ? 'y' : 'x'
    }
    if (last.lock === 'x') return
    event.preventDefault()
    speed = dy / Math.max(1, event.timeStamp - last.at)
    last.y = touch.clientY
    last.at = event.timeStamp
    move(dy, touch.clientX - last.box.left, touch.clientY - last.box.top)
  }, { passive: false })
  host.addEventListener('touchend', () => {
    pinch = null
    if (!last || last.lock !== 'y') return
    const spot = last
    last = null
    const run = () => {
      speed *= 0.94
      if (Math.abs(speed) < 0.04) return
      move(speed * 16, spot.x - spot.box.left, spot.y - spot.box.top)
      glide = requestAnimationFrame(run)
    }
    run()
  }, { passive: true })
}
