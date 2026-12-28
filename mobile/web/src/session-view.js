/** 一個工作階段：對話與終端機兩種看法、輸入框、它在等你時的回答鈕。 */
import { desk, link, native, on } from './bridge.js'
import { commandsOf, modelCommand, modelsOf, opensMenu } from './commands.js'
import { createComposer } from './composer.js'
import { agentName, onDesk, projectOf, statusOf, terminalOf, titleOf } from './desk.js'
import { detectScreen } from '@desk/term-agent.js'
import { createScreen } from './term-screen.js'
import { upload } from './transfer.js'
import { createTurns } from './turns-view.js'
import { askConfirm, askInput, attempt, button, choose, el, icon, skeleton, toast } from './ui.js'

const KEYS = [
  ['Esc', '\x1b'], ['Tab', '\t'], ['⇧Tab', '\x1b[Z'], ['^C', '\x03'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['Enter', '\r'], ['空白', ' '], ['刪除', '\x7f'], ['^R', '\x12'], ['^O', '\x0f'], ['^B', '\x02']
]
const OPTION = /^\s*[│┃|]?\s*(?:[❯›>●]\s*)?(\d{1,2})[.)]\s+(.+?)\s*[│┃|]?\s*$/
const BUSY_LINE = /^\s*[·*✢✳✶✻✽•⏺\u2801-\u28ff]\s+(\S.*(?:…|\.\.\.).*)$/u
/** 沒有編號的選單：游標指著其中一行，其他選項縮排一樣 */
const POINTER = /^(\s*)[❯›]\s+(\S.*)$/
const MENU_HINT = /enter to (?:confirm|select)|esc to cancel|↑\/↓/i
const FRAME = /^[\s─━═│┃╭╮╰╯┌┐└┘|_-]*$/
const RULE = /[─━═]{3,}/

/** 選項上面那段題目：最多九行，遇到框線就停（再上去是別的東西） @param {string[]} rows 框線是空字串 */
function leadOf(rows, first) {
  const above = rows.slice(Math.max(0, first - 9), first)
  const own = above.slice(above.lastIndexOf('') + 1)
  return (own.length ? own : above).join('\n').trim()
}

/** 畫面上它在問什麼、有哪些選項 @param {string[]} lines */
export function readQuestion(lines) {
  const rows = lines.map((line) => line.replace(/^\s*[│┃]\s?|\s*[│┃]\s*$/g, '')).filter((line) => !FRAME.test(line) || RULE.test(line)).map((line) => (FRAME.test(line) ? '' : line)).slice(-26)
  const options = []
  let first = -1
  rows.forEach((line, index) => {
    const [, number, label] = OPTION.exec(line) || []
    if (!number) return
    if (Number(number) === 1) { options.length = 0; first = index }
    if (Number(number) === options.length + 1) options.push({ key: number, label })
  })
  const about = options.length ? leadOf(rows, first) : rows.filter(Boolean).slice(-14).join('\n').trim()
  if (options.length > 1) return { about, options }
  return pointed(rows) || { about, options: [] }
}

/** @param {string[]} rows @returns {{ about: string, options: Array<{ key: string, label: string }> } | null} */
function pointed(rows) {
  const at = rows.findLastIndex((line) => POINTER.test(line))
  if (at < 0 || !rows.some((line) => MENU_HINT.test(line))) return null
  const indent = POINTER.exec(rows[at])[1].length + 2
  const peer = (line) => line !== undefined && line.search(/\S/) === indent && !MENU_HINT.test(line)
  let first = at
  let last = at
  while (peer(rows[first - 1])) first -= 1
  while (peer(rows[last + 1])) last += 1
  if (first === last) return null
  const move = (steps) => (steps < 0 ? '\x1b[A' : '\x1b[B').repeat(Math.abs(steps))
  return {
    about: leadOf(rows, first),
    options: rows.slice(first, last + 1).map((line, index) => ({ key: `${move(first + index - at)}\r`, label: line.replace(/^\s*[❯›]?\s+/, '') }))
  }
}

export function createSessionView({ page, onTitle, onOpenTerminal }) {
  const node = el('div', 'session')
  const stage = el('div', 'session-stage')
  const scroller = el('div', 'session-scroll')
  const ask = el('div', 'session-ask')
  const strip = el('div', 'session-strip')
  const keys = el('div', 'session-keys')
  const taken = el('div', 'session-taken')
  /** @type {{ terminal?: string, project?: string, agent?: string, session?: string, title?: string } | null} */
  let spot = null
  let mode = 'chat'
  let tag = 0
  let askShown = ''
  let context = null
  let contextTimer = 0
  let paths = null

  const screen = createScreen({ onChange: refresh, onTaken: () => { taken.hidden = false } })
  const modelButton = button({ icon: 'sliders', title: '換模型', className: 'icon-btn', run: () => void pickModel() })
  const composer = createComposer({
    placeholder: '交代它做事…', send, stop: () => void press('\x1b'),
    paths: () => (paths ||= desk('workspace:listFiles', projectId()).then((row) => row.paths).catch((error) => { paths = null; throw error })),
    commands: () => commandsOf(agent()), tools: [modelButton]
  })
  stage.append(scroller, screen.host, taken)
  node.append(stage, ask, strip, keys, composer.node)
  const turns = createTurns(scroller, { earlier })

  let before = null
  const row = () => (spot?.terminal ? terminalOf(spot.terminal) : null)
  // 剛開好的還沒進清單，先看開的時候說的是哪一種
  const agent = () => row()?.preset || spot?.agent || 'shell'
  const projectId = () => row()?.projectId || spot?.project || ''

  taken.hidden = true
  taken.append(el('span', '', '電腦正在用這個終端機'), button({ label: '改回手機寬度', className: 'btn btn-small', run: () => { taken.hidden = true; void attempt(screen.attach(spot.terminal, true)) } }))
  for (const [label, data] of KEYS) keys.append(button({ label, className: 'key', run: () => void press(data) }))

  /** 沒編號的選單要先移過去再按 Enter；擠在同一下有的 CLI 會漏掉 */
  async function pick(key) {
    const steps = key.endsWith('\r') ? key.slice(0, -1) : ''
    if (steps) { await press(steps); await new Promise((resolve) => setTimeout(resolve, 150)) }
    await press(steps ? '\r' : key)
  }
  const press = (data) => attempt(screen.write(data))

  /* ── 開、關 ── */

  function open(next, wanted) {
    if (spot?.terminal) screen.detach()
    spot = next
    paths = null
    context = null
    askShown = ''
    before = null
    taken.hidden = true
    composer.use(next.terminal || next.session)
    turns.clear()
    turns.list.append(skeleton(4))
    // 純終端機沒有對話可看
    setMode(agent() === 'shell' ? 'term' : wanted || 'chat')
    refresh()
    void loadContext()
  }

  function setMode(next) {
    mode = next
    node.dataset.mode = next
    native('watching', page.hidden ? '' : spot.terminal || '')
    if (next === 'chat') follow()
    if (!spot.terminal || link.state !== 'ready') return
    // 沒在跑的先不叫醒它，要看終端機或送訊息才開
    if (next === 'term' || awake(row())) void attempt(screen.attach(spot.terminal, next === 'term'))
    onTitle()
  }

  const awake = (live) => Boolean(live) && !['stopped', 'exited'].includes(live.state)

  function follow() {
    if (link.state !== 'ready') return
    tag += 1
    void attempt(desk('remote:follow', { ...(spot.terminal ? { terminal: spot.terminal } : { project: spot.project, agent: spot.agent, session: spot.session }), tag: String(tag) }))
  }
  function leave() {
    if (!spot) return
    if (spot.terminal) screen.detach()
    if (link.state === 'ready') void desk('remote:unfollow').catch(() => {})
    native('watching', '')
    spot = null
  }

  async function earlier() {
    if (!before) return
    const mine = tag
    const older = await desk('remote:earlier', before)
    if (mine !== tag) return
    before = older.before
    turns.prepend(older.turns, before)
  }

  on('remote:turns', (payload) => {
    if (!spot || payload.tag !== String(tag)) return
    if (payload.reset) { before = payload.before; turns.list.replaceChildren() }
    turns.update(payload)
    if (payload.reset || payload.turns.some((turn) => turn.kind === 'text')) void loadContext()
  })
  on('native:state', ({ state }) => { if (state !== 'ready' || !spot) return; if (mode === 'chat') follow(); else if (!screen.id) setMode(mode) })
  on('remote:unsent', ({ id, text }) => { if (spot?.terminal === id && text) { composer.putBack(text); turns.unsay(text); toast('第一句沒有送出去，放回輸入框了。', true) } })
  onDesk(() => { if (spot) { refresh(); onTitle() } })

  /* ── 狀態與回答 ── */

  function refresh() {
    if (!spot) return
    const live = row()
    const status = live ? statusOf(live) : null
    // 剛開好、剛被叫醒的，等它進了清單才接上畫面
    if (mode === 'chat' && awake(live) && screen.id !== live.id && link.state === 'ready' && !page.hidden) void attempt(screen.attach(live.id, false))
    // CLI 自己沒報狀態時（剛開、還沒開始對話）看畫面：可能正停在「信任這個資料夾嗎」
    const asking = status?.key === 'waiting' || (live && !live.agent?.state && !['stopped', 'exited'].includes(live.state) && detectScreen(screen.lines(), live.preset) === 'waiting')
    const working = status?.key === 'running' && !asking
    composer.setBusy(working)
    modelButton.hidden = agent() === 'shell'
    composer.setPlaceholder(!live || status.key === 'stopped' ? '接著說，會自動開起來' : agent() === 'shell' ? '輸入指令' : working ? '插話，或等它做完' : '交代它做事…')
    strip.hidden = mode !== 'chat' || !working
    if (!strip.hidden) {
      const line = screen.lines().map((text) => BUSY_LINE.exec(text)?.[1]).filter(Boolean).at(-1)
      const text = line ? line.replace(/\s*\(?esc to interrupt\)?/i, '').trim() : '正在做'
      if (!strip.childElementCount) strip.append(el('span', 'pulse'), el('span', 'strip-text'), button({ label: '停下來', className: 'btn btn-small', run: () => void press('\x1b') }))
      strip.querySelector('.strip-text').textContent = text
    }
    drawAsk(mode === 'chat' && asking)
  }

  function drawAsk(on) {
    ask.hidden = !on
    if (!on) { askShown = ''; return }
    const { about, options } = readQuestion(screen.lines())
    const now = JSON.stringify([about, options])
    if (now === askShown) return
    askShown = now
    const actions = el('div', 'ask-options')
    for (const option of options) actions.append(button({ label: option.label, className: 'btn', run: (event) => { if (event.detail < 2) void pick(option.key) } }))
    const arrows = el('div', 'ask-keys')
    for (const [label, data] of [['↑', '\x1b[A'], ['↓', '\x1b[B'], ['空白', ' '], ['Enter', '\r'], ['Esc', '\x1b']]) arrows.append(button({ label, className: 'key', run: () => void press(data) }))
    arrows.append(button({ label: '看畫面', className: 'key', run: () => setMode('term') }))
    ask.replaceChildren(el('p', 'ask-title', '它在等你決定'), ...(about ? [el('pre', '', about)] : []), actions, arrows)
  }

  async function loadContext() {
    clearTimeout(contextTimer)
    const id = spot?.terminal
    if (!id || agent() === 'shell') return
    contextTimer = window.setTimeout(async () => {
      const usage = await desk('terminal:context', id).catch(() => null)
      if (spot?.terminal !== id || !usage?.used) return
      context = usage
      onTitle()
    }, 700)
  }

  /* ── 送出 ── */

  async function send({ text, files }) {
    const saved = []
    const mine = spot
    for (const row of files) {
      toast(`正在傳「${row.name}」`)
      saved.push(await upload(row.file))
    }
    if (spot !== mine) throw new Error('檔案還沒傳完就換了對話，沒有送出。訊息還在原本那個對話的輸入框。')
    const whole = [text, ...saved.map((file) => (/\s/.test(file) ? `"${file}"` : file))].filter(Boolean).join('\n')
    const live = row()
    if (!live) { await resume(whole); return }
    if (live.state === 'exited' && live.preset !== 'shell' && (live.agentSessionId || live.claudeSessionId)) {
      spot = { ...spot, project: live.projectId, agent: live.preset, session: live.agentSessionId || live.claudeSessionId }
      await resume(whole)
      return
    }
    if (live.state === 'stopped') {
      await desk('remote:start', { terminal: live.id, text: whole })
      turns.say(whole)
      void attempt(screen.attach(live.id, mode === 'term'))
      return
    }
    await screen.say(whole)
    if (mode === 'term') return
    if (opensMenu(agent(), whole)) setMode('term')
    else if (whole.startsWith('/')) toast(`已送出 ${whole.split(/\s/)[0]}`)
    else turns.say(whole)
  }

  /** 舊對話：在電腦上開一顆新終端機接著講 */
  async function resume(text) {
    const made = await desk('remote:start', { projectId: spot.project, preset: spot.agent, resume: spot.session, text })
    onOpenTerminal(made)
    turns.say(text)
  }

  async function pickModel() {
    const models = await modelsOf(agent())
    const command = modelCommand(agent())
    if (!models) { await attempt(send({ text: command, files: [] })); return }
    const use = (name) => void attempt(send({ text: `${command} ${name}`, files: [] }))
    choose('換模型', [
      ...models.map((model) => ({ label: model.label, note: model.note, run: () => use(model.id) })),
      { label: '自己打模型名稱', icon: 'pencil', run: async () => { const name = await askInput('模型名稱', { placeholder: agent() === 'grok' ? 'grok-4.5' : 'claude-opus-5-6' }); if (name) use(name) } },
      { label: '在終端機裡選', icon: 'terminal', run: () => void attempt(send({ text: command, files: [] })) }
    ])
  }

  /* ── 選單 ── */

  function menu() {
    const live = row()
    choose(live ? titleOf(live) : spot.title || '舊對話', [
      agent() !== 'shell' && { label: mode === 'chat' ? '看終端機' : '看對話', icon: mode === 'chat' ? 'terminal' : 'bubbles', run: () => setMode(mode === 'chat' ? 'term' : 'chat') },
      live && { label: '改名字', icon: 'pencil', run: async () => { const name = await askInput('工作階段的名字', { value: titleOf(live) }); if (name) await attempt(desk('terminal:rename', live.id, name)) } },
      mode === 'term' && { label: '字放大', icon: 'plus', run: () => screen.setFont(screen.fontSize() + 1) },
      mode === 'term' && { label: '字縮小', icon: 'git-unstage', run: () => screen.setFont(screen.fontSize() - 1) },
      live && !['stopped', 'exited'].includes(live.state) && { label: '結束它', note: '停掉程式，對話紀錄還在', icon: 'stop', danger: true, run: async () => { if (await askConfirm('結束這個工作階段？', { desc: '正在做的事會停下來。', confirmText: '結束', danger: true })) await attempt(desk('terminal:kill', live.id)) } },
      live && { label: '關掉並移除', note: '電腦上的分頁也會消失，舊對話仍可接續', icon: 'trash', danger: true, run: async () => { if (await askConfirm('移除這個工作階段？', { confirmText: '移除', danger: true })) await attempt(desk('terminal:delete', live.id)) } }
    ].filter(Boolean))
  }

  return {
    node, open, leave, setMode, menu, repaint: () => screen.repaint(),
    get mode() { return mode },
    get spot() { return spot },
    attach: (files) => composer.attach(files),
    putBack: (text) => composer.putBack(text),
    say: (text) => { if (mode === 'chat') turns.say(text) },
    canChat: () => agent() !== 'shell',
    /** 頁首要的字 */
    title() {
      const live = row()
      const project = projectOf(projectId())?.name || ''
      const room = context?.max ? `記憶 ${Math.round((context.used / context.max) * 100)}%` : ''
      return { title: live ? titleOf(live) : spot?.title || '', note: [project, agentName(agent()), live ? statusOf(live).text : '舊對話', room].filter(Boolean).join(' · '), icon: agent() }
    },
    /** 換到別頁：寬度還給電腦，回來再接上 */
    pause() { if (spot?.terminal) screen.detach(); native('watching', '') },
    wake() { if (spot) setMode(mode) }
  }
}
