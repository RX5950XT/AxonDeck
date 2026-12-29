/** 助理面板：從任何 App 叫出來，蓋在上面講話。外殼是 `AssistSession.kt`，對話就是 Axon 的主對話。 */
import 'virtual:desk.css'
import './styles/base.css'
import './styles/parts.css'
import './styles/pages.css'
import './styles/assist.css'
import { createImages } from '@desk/axon-images.js'
import { askNodes, buildItem, replaceItem } from '@desk/axon-view.js'
import { normalizeTheme } from '@shared/app-themes.mjs'
import { bytesOf, desk, link, native, on, openBridge } from './bridge.js'
import { attempt, bindHaptics, button, el, icon, openViewer, toast } from './ui.js'
import { createVoice } from './voice.js'

const DAILY = 'daily'
/** 掛斷後等一下才收：緊接著可能有要給使用者看的原因 */
const LEAVE_MS = 350
const LOOKED_MS = 1400
const LINK_TEXT = { waiting: '電腦的 AxonDeck 沒有開著', off: '還沒跟電腦配對', refused: '要重新跟電腦配對' }

const card = el('section', 'assist-card')
const said = el('div', 'assist-said scroll')
const askBox = el('div', 'axon-ask')
const notice = el('div', 'assist-notice')
const working = el('p', 'axon-working', '想一想')
const typeRow = el('div', 'assist-type')
const input = el('textarea', 'composer-input')
/** 空的是「改用講的」，有字是「送出」 */
const go = button({ icon: 'mic', className: 'composer-send', run: () => { if (input.value.trim()) void sendTyped(); else talk() } })
/** 這一輪講的：使用者新的一句來了就換掉 @type {Map<string, { item: any, node: HTMLElement }>} */
let shown = new Map()
let asks = []
let open = false
let busy = false
let leaving = 0
let typing = false
let sending = false

const applyTheme = (theme) => { document.documentElement.dataset.theme = normalizeTheme(theme) }
const openApp = () => native('openApp', { kind: 'axon', spot: DAILY })
const leave = () => { clearTimeout(leaving); leaving = window.setTimeout(() => native('close'), LEAVE_MS) }

const voice = createVoice({
  threadId: () => DAILY,
  nameOf: () => 'Axon',
  look: true,
  onActive: (active) => { if (active) clearTimeout(leaving); else if (open && notice.hidden && !typing) leave(); paint() },
  onDenied: () => problem('要允許麥克風才能講話', '打開設定', () => native('permit')),
  onProblem: (text) => problem(text, '再試一次', begin)
})
const typeButton = () => button({ icon: 'keyboard', title: '改用打字', className: 'icon-btn', run: startTyping })
voice.node.prepend(typeButton())
input.rows = 1
input.placeholder = '問 Axon'
input.enterKeyHint = 'send'
input.setAttribute('aria-label', '訊息')
input.addEventListener('input', paint)
input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void sendTyped() } })
typeRow.append(button({ icon: 'bubbles', title: '在 AxonDeck 打開', className: 'icon-btn', run: openApp }), input, go)

function startTyping() {
  typing = true
  void voice.stop()
  problem('')
  input.focus()
}
function talk() {
  typing = false
  input.blur()
  paint()
  begin()
}
async function sendTyped() {
  const text = input.value.trim()
  if (!text || sending) return
  sending = true
  paint()
  try {
    await desk('remote:assistSend', text)
    if (input.value.trim() === text) input.value = ''
    // 鍵盤收起來，才看得到回答和底下的 App
    input.blur()
  } catch (error) { toast(error.message, true) }
  sending = false
  paint()
}

const ctx = {
  images: createImages(async (name) => { const row = await desk('axon:image', DAILY, name); return { ...row, bytes: bytesOf(row.bytes) } }),
  busy: () => busy,
  writing: (key) => busy && [...shown.keys()].at(-1) === key,
  onImage: openViewer,
  onFile: openApp,
  onCopy: (text) => native('copy', text),
  onAsk: () => {}
}

function problem(text, action = '', run = () => {}) {
  if (text) clearTimeout(leaving)
  notice.hidden = !text
  notice.replaceChildren(...(text ? [el('p', '', text), ...(action ? [button({ label: action, className: 'btn btn-small', run })] : []), ...(link.state === 'ready' ? [typeButton()] : [])] : []))
  paint()
}

function paint() {
  const ask = asks[0]
  askBox.hidden = !ask
  if (askBox.dataset.askId !== (ask?.id || '')) {
    askBox.dataset.askId = ask?.id || ''
    askBox.replaceChildren(...(ask ? askNodes(ask, (value) => { asks = asks.filter((row) => row !== ask); paint(); void attempt(desk('axon:answer', ask.id, value)) }) : []))
  }
  said.hidden = !said.childElementCount
  typeRow.hidden = !typing || !notice.hidden
  working.hidden = typeRow.hidden || Boolean(ask) || !(busy || sending)
  const filled = Boolean(input.value.trim())
  if (go.dataset.filled !== String(filled)) {
    go.dataset.filled = String(filled)
    go.replaceChildren(icon(filled ? 'send' : 'mic'))
    go.setAttribute('aria-label', filled ? '送出' : '改用講的')
  }
  go.disabled = sending
}

function clear() {
  shown = new Map()
  said.replaceChildren()
}

/** 助手的完整回答出來後，語音自己唸的重點就不用再列一次 */
function trim() {
  const rows = [...shown.values()]
  if (!rows.some(({ item }) => item.type === 'text' && !item.voice && item.text)) return
  for (const { item, node } of rows) if (item.type === 'text') node.hidden = Boolean(item.voice)
}

function merge(items, spoken) {
  for (const incoming of items) {
    if (!['user', 'text', 'error'].includes(incoming.type || shown.get(incoming.key)?.item.type) || incoming.relayed) continue
    const row = shown.get(incoming.key)
    if (!row && incoming.type === 'user') clear()
    const item = { ...row?.item, ...incoming, voice: Boolean(spoken || incoming.voice || row?.item.voice) }
    const node = row ? replaceItem(row.node, item, ctx) : buildItem(item, ctx)
    if (!row) said.append(node)
    shown.set(item.key, { item, node })
  }
  trim()
  paint()
  said.scrollTop = said.scrollHeight
}

on('axon:event', (event) => {
  if (!open || event.id !== DAILY) return
  if (event.type === 'items') { if (!event.voice) busy = true; merge(event.items, event.voice) }
  if (event.type === 'ask') { asks = [...asks.filter((row) => row.id !== event.ask.id), event.ask]; paint() }
  if (event.type === 'answered') { asks = asks.filter((row) => row.id !== event.askId); paint() }
  if (event.type === 'settled') {
    busy = false
    asks = []
    const last = [...shown.values()].at(-1)
    if (last) merge([{ key: last.item.key }], false)
    native('settled')
    paint()
  }
})

/** 連上了才撥；剛亮螢幕、剛換網路時會先斷一下 */
function begin() {
  if (!open) return
  if (link.state === 'ready') { problem(''); if (!typing) void voice.start(); return }
  const text = LINK_TEXT[link.state]
  if (!text) { problem(link.state === 'offline' ? '連不上，正在重試' : '正在連電腦'); return }
  if (link.state === 'waiting') problem(text, '再試一次', () => native('retry'))
  else problem(text, '打開 AxonDeck', openApp)
}

on('native:state', () => {
  if (link.welcome?.theme) applyTheme(link.welcome.theme)
  if (voice.active()) return
  begin()
})
on('native:assist', (next) => {
  open = next
  clearTimeout(leaving)
  document.body.classList.toggle('is-open', open)
  if (open) { begin(); return }
  void voice.stop()
  clear()
  asks = []
  busy = false
  typing = false
  input.value = ''
  problem('')
})
on('native:looked', () => {
  document.body.classList.add('is-looking')
  setTimeout(() => document.body.classList.remove('is-looking'), LOOKED_MS)
})
on('native:insets', ({ top, bottom }) => {
  document.documentElement.style.setProperty('--safe-top', `${top}px`)
  document.documentElement.style.setProperty('--safe-bottom', `${bottom}px`)
})
// 跟一般助理一樣，點旁邊就收起來
document.body.addEventListener('click', (event) => { if (event.target === document.body) native('close') })

applyTheme(localStorage.getItem('axon.theme') || 'dark')
bindHaptics()
notice.hidden = true
notice.setAttribute('role', 'status')
card.append(said, askBox, working, notice, voice.node, typeRow)
document.body.append(card)
paint()
openBridge()
