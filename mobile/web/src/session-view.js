/** 一個工作階段：對話與終端機兩種看法、輸入框、它在等你時的回答鈕。 */
import { desk, link, native, on } from './bridge.js'
import { brainName, brainParts, pickBrain } from './brain-sheet.js'
import { asksBrain, brainOf, commandsOf, needsTwice, opensMenu } from './commands.js'
import { createComposer } from './composer.js'
import { agentName, onDesk, projectOf, statusOf, terminalOf, titleOf } from './desk.js'
import { detectScreen } from '@desk/term-agent.js'
import { createKeys } from './term-keys.js'
import { createScreen } from './term-screen.js'
import { upload } from './transfer.js'
import { createTurns } from './turns-view.js'
import { askConfirm, askInput, attempt, button, choose, el, icon, skeleton, toast } from './ui.js'

const OPTION = /^\s*[│┃|]?\s*(?:[❯›>●]\s*)?(\d{1,2})[.)]\s+(.+?)\s*[│┃|]?\s*$/
const BUSY_LINE = /^\s*[·*✢✳✶✻✽•⏺\u2801-\u28ff]\s+(\S.*(?:…|\.\.\.).*)$/u
/** 沒有編號的選單：游標指著其中一行，其他選項縮排一樣 */
const POINTER = /^(\s*)[❯›]\s+(\S.*)$/
const MENU_HINT = /enter to (?:confirm|select)|esc to cancel|↑\/↓/i
const FRAME = /^[\s─━═│┃╭╮╰╯┌┐└┘|_-]*$/
const RULE = /[─━═]{3,}/
/** 換模型後這麼久之內，畫面上跳出來的確認也算在問你 */
const CHANGE_ASK_MS = 20 * 1000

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
  const taken = el('div', 'session-taken')
  /** @type {{ terminal?: string, project?: string, agent?: string, session?: string, title?: string } | null} */
  let spot = null
  let mode = 'chat'
  let tag = 0
  let askShown = ''
  let context = null
  let contextTimer = 0
  let paths = null
  /** 沒在跑的對話先選好的模型 @type {{ model: string, effort: string, ultra?: boolean, fast?: boolean } | null} */
  let next = null
  /** 這家可以選的模型 @type {{ agent: string, rows: import('./brain-sheet.js').Model[] }} */
  let brain = { agent: '', rows: [] }
  /** 剛換過模型：這段時間它可能跳出來問要不要換 */
  let changedAt = 0

  const screen = createScreen({ onChange: refresh, onTaken: () => { taken.hidden = false } })
  const modelButton = button({ title: '換模型與思考強度', className: 'brain-btn', run: () => void changeBrain() })
  const composer = createComposer({
    placeholder: '交代它做事…', send, stop: () => void press('\x1b'),
    paths: () => (paths ||= desk('workspace:listFiles', projectId()).then((row) => row.paths).catch((error) => { paths = null; throw error })),
    commands: () => commandsOf(agent()), tools: [modelButton]
  })
  stage.append(scroller, screen.host, taken)
  node.append(stage, ask, strip, createKeys((data) => press(data)), composer.node)
  const turns = createTurns(scroller, { earlier })

  let before = null
  const row = () => (spot?.terminal ? terminalOf(spot.terminal) : null)
  // 剛開好的還沒進清單，先看開的時候說的是哪一種
  const agent = () => row()?.preset || spot?.agent || 'shell'
  const projectId = () => row()?.projectId || spot?.project || ''

  taken.hidden = true
  taken.append(el('span', '', '電腦正在用這個終端機'), button({ label: '改回手機寬度', className: 'btn btn-small', run: () => { taken.hidden = true; void attempt(screen.attach(spot.terminal, true)) } }))

  /** 沒編號的選單要先移過去再按 Enter；擠在同一下有的 CLI 會漏掉 */
  async function pick(key) {
    const steps = key.endsWith('\r') ? key.slice(0, -1) : ''
    if (steps) { await press(steps); await new Promise((resolve) => setTimeout(resolve, 150)) }
    await press(steps ? '\r' : key)
  }
  const press = (data) => attempt(screen.write(data))

  /* ── 開、關 ── */

  function open(target, wanted) {
    if (spot?.terminal) screen.detach()
    spot = target
    next = null
    paths = null
    context = null
    askShown = ''
    before = null
    taken.hidden = true
    composer.use(target.terminal || target.session)
    turns.clear()
    turns.list.append(skeleton(4))
    // 純終端機沒有對話可看
    setMode(agent() === 'shell' ? 'term' : wanted || 'chat')
    refresh()
    paintBrain()
    void loadModels()
    loadContext(0)
  }

  function setMode(kind) {
    mode = kind
    node.dataset.mode = kind
    native('watching', page.hidden ? '' : spot.terminal || '')
    if (kind === 'chat') follow()
    if (!spot.terminal || link.state !== 'ready') return
    // 沒在跑的先不叫醒它，要看終端機或送訊息才開
    if (kind === 'term' || awake(row())) void attempt(screen.attach(spot.terminal, kind === 'term'))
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
    if (payload.reset || payload.turns.some((turn) => turn.kind === 'text')) loadContext()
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
    const unsure = live && awake(live) && (!live.agent?.state || Date.now() - changedAt < CHANGE_ASK_MS)
    const asking = status?.key === 'waiting' || (unsure && detectScreen(screen.lines(), live.preset) === 'waiting')
    const working = status?.key === 'running' && !asking
    composer.setBusy(working)
    modelButton.hidden = agent() === 'shell'
    composer.setPlaceholder(!live || status.key === 'stopped' ? '接著說，會自動開起來' : agent() === 'shell' ? '輸入指令' : working ? '插話，或等它做完' : '交代它做事…')
    strip.hidden = mode !== 'chat' || !working
    if (!strip.hidden) {
      const line = screen.lines().map((text) => BUSY_LINE.exec(text)?.[1]).filter(Boolean).at(-1)
      const text = line ? line.replace(/\s*\(?esc to interrupt\)?/i, '').trim() : '正在做'
      if (!strip.childElementCount) strip.append(el('span', 'pulse'), el('span', 'strip-text'))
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

  /** 現在的模型、強度與上下文；一輪做完會連著來好幾次，等一下再讀 */
  function loadContext(wait = 700) {
    clearTimeout(contextTimer)
    const mine = spot
    if (!mine || agent() === 'shell') return
    contextTimer = window.setTimeout(async () => {
      if (link.state !== 'ready') return
      const usage = await desk('remote:brain', mine.terminal ? { terminal: mine.terminal } : { project: mine.project, agent: mine.agent, session: mine.session }).catch(() => null)
      if (spot !== mine || !usage) return
      context = usage
      paintBrain()
    }, wait)
  }
  async function loadModels() {
    const kind = agent()
    if (kind === 'shell' || (brain.agent === kind && brain.rows.length)) return
    const rows = await brainOf(kind) || []
    if (agent() !== kind) return
    brain = { agent: kind, rows }
    paintBrain()
  }
  /** 停在選單時打字會變成亂選（最前面常常是「不要」） */
  const inMenu = () => statusOf(row())?.key === 'waiting' || detectScreen(screen.lines(), agent()) === 'waiting'
  const models = () => (brain.agent === agent() ? brain.rows : [])

  /** 輸入框下面那顆：模型代號 · 思考強度 */
  function paintBrain() {
    const { id, effort } = brainParts(models(), next || context || { model: '' })
    modelButton.replaceChildren(el('span', 'brain-id', id || '選模型'), ...(effort ? [el('span', 'brain-effort', effort)] : []))
  }

  /* ── 送出 ── */

  async function send({ text, files }) {
    if (!files.length && asksBrain(agent(), text)) { void changeBrain(); return }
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
      await desk('remote:start', { terminal: live.id, text: whole, ...next })
      next = null
      turns.say(whole)
      void attempt(screen.attach(live.id, mode === 'term'))
      return
    }
    await screen.say(whole)
    if (needsTwice(agent(), whole)) { await new Promise((resolve) => setTimeout(resolve, 400)); await press('\r') }
    if (mode === 'term') return
    if (opensMenu(agent(), whole)) setMode('term')
    else if (whole.startsWith('/')) toast(`已送出 ${whole.split(/\s/)[0]}`)
    else turns.say(whole)
  }

  /** 舊對話：在電腦上開一顆新終端機接著講 */
  async function resume(text) {
    const made = await desk('remote:start', { projectId: spot.project, preset: spot.agent, resume: spot.session, text, ...next })
    next = null
    onOpenTerminal(made)
    turns.say(text)
  }

  /** 沒變的不送：每送一次它就多印一行，換模型還可能跳確認。Codex 是一行指令一起換，要兩個都帶 */
  function changesOf({ model, effort, ultra, fast }, now, row) {
    const same = [row?.value, row?.match].includes(now.model) || model === now.model
    const flips = { ...(ultra !== undefined && ultra !== Boolean(now.ultra) ? { ultra } : {}), ...(fast !== undefined && fast !== Boolean(now.fast) ? { fast } : {}) }
    if (same && effort === (row?.variants ? '' : now.effort)) return flips
    return { ...(same && agent() !== 'codex' ? {} : { model }), ...(effort ? { effort } : {}), ...flips }
  }

  /** 換模型與思考強度。沒在跑的先記著，下一句開起來時帶上；跑著的由電腦替你打指令，不用進終端機 */
  async function changeBrain() {
    const mine = spot
    await loadModels()
    if (spot !== mine) return
    if (!models().length) { toast('讀不到模型清單，等一下再試。', true); return }
    const running = awake(row())
    if (running && inMenu()) { toast('它在等你回答，先回答再換。', true); return }
    const now = { model: '', effort: '', ultra: false, ...(next || context) }
    const known = models().some((item) => [item.value, item.match, item.label, ...Object.values(item.variants || {})].includes(now.model))
    pickBrain({
      title: '模型與思考強度', models: models(), ...(known ? now : { ...now, model: '' }), auto: known ? '' : '維持現在',
      done: async (picked) => {
        if (spot !== mine) return
        if (!running) { next = picked.model ? picked : null; paintBrain(); if (next) toast(`下一句開始用 ${brainName(models(), picked)}`); return }
        if (!picked.model) return
        const { ultra, fast } = picked
        const row = models().find((item) => item.value === picked.model || Object.values(item.variants || {}).includes(picked.model))
        const wanted = changesOf(picked, now, row)
        if (!Object.keys(wanted).length) return
        if (inMenu()) { toast('它在等你回答，先回答再換。', true); return }
        changedAt = Date.now()
        if (!await attempt(desk('remote:setBrain', spot.terminal, wanted))) return
        const level = Object.entries(row?.variants || {}).find(([, value]) => value === picked.model)?.[0]
        context = { used: 0, max: null, ...context, model: picked.model, effort: level ?? picked.effort, ultra: Boolean(ultra), fast: Boolean(fast) }
        paintBrain()
        refresh()
      }
    })
  }
  /* ── 選單 ── */

  /** 一萬以上用「萬」，手機上比一長串 0 好讀 */
  const big = (count) => (count >= 10000 ? `${Number((count / 10000).toFixed(1))} 萬` : String(count))
  function roomCard() {
    if (!context?.used) return null
    const { used, max } = context
    const percent = max ? Math.min(100, Math.round((used / max) * 100)) : 0
    const box = el('div', 'room')
    const head = el('div', 'room-head')
    head.append(el('span', '', '上下文佔用'), el('strong', '', max ? `${percent}%` : big(used)))
    box.append(head)
    if (max) {
      const bar = el('div', 'room-bar')
      bar.style.setProperty('--fill', `${percent}%`)
      box.append(bar, el('p', '', `用了 ${big(used)}，最多 ${big(max)}`))
    }
    return box
  }

  function menu() {
    const live = row()
    const panel = choose(live ? titleOf(live) : spot.title || '舊對話', [
      live && { label: '改名字', icon: 'pencil', run: async () => { const name = await askInput('工作階段的名字', { value: titleOf(live) }); if (name) await attempt(desk('terminal:rename', live.id, name)) } },
      mode === 'term' && { label: '字放大', icon: 'plus', run: () => screen.setFont(screen.fontSize() + 1) },
      mode === 'term' && { label: '字縮小', icon: 'git-unstage', run: () => screen.setFont(screen.fontSize() - 1) },
      live && { label: '關掉', note: agent() === 'shell' ? '電腦上的分頁也會關' : '電腦上的分頁也會關；對話留在專案裡，隨時能接著說', icon: 'close', danger: true, run: async () => { if (await askConfirm('關掉這個工作階段？', { desc: awake(live) ? '正在做的事會停下來。' : '', confirmText: '關掉', danger: true })) await attempt(desk('terminal:delete', live.id)) } }
    ])
    const room = roomCard()
    if (room) panel.node.querySelector('.sheet-body').prepend(room)
    if (!room && !live) panel.node.querySelector('.sheet-body').append(el('p', 'sheet-desc', '接著說一句，它就會在電腦上開起來。'))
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
      return { title: live ? titleOf(live) : spot?.title || '', note: [project, agentName(agent()), live ? statusOf(live).text : '舊對話'].filter(Boolean).join(' · '), icon: agent() }
    },
    /** 換到別頁：寬度還給電腦，回來再接上 */
    pause() { if (spot?.terminal) screen.detach(); native('watching', '') },
    wake() { if (spot) setMode(mode) }
  }
}
