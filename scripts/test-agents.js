'use strict'

/**
 * 終端機裡的 AI CLI：現在在忙、在等人還是做完了，通知該不該跳，以及 Claude 多帳號切換。
 * 畫面規則用真的錄下來的畫面當底（scripts/fixtures/term-agent），外面隨便加東西都要看得出來。
 * 用法：node scripts/test-agents.js
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { fc, property, run } = require('./lib/property')
const { tempDir, removeTree } = require('./lib/test-temp')
const accounts = require('../src/main/usage/claude-accounts')
const hooks = require('../src/main/terminal/claude-hooks')
const { paceThinking } = require('../src/main/axon/pace')
const { dropOldShots } = require('../src/main/axon/old-shots')
const { createAimer, findTarget } = require('../src/main/axon/target')
const { createPrograms } = require('../src/main/terminal/program-status')

const renderer = (name) => import(pathToFileURL(path.join(__dirname, '../src/renderer/scripts', name)).href)
const load = Promise.all([renderer('term-agent.js'), renderer('term-alerts.js')])

// ===== 看畫面猜狀態 =====
const FIXTURES = path.join(__dirname, 'fixtures', 'term-agent')
/** 檔名就是答案：`<狀態>` 或 `agy-<狀態>`；startup 是剛開好的空輸入框 */
const SCREENS = fs.readdirSync(FIXTURES).map((name) => ({
  preset: name.startsWith('agy-') ? 'agy' : 'claude',
  expected: /working|waiting/.exec(name)?.[0] || 'idle',
  lines: fs.readFileSync(path.join(FIXTURES, name), 'utf8').split(/\r?\n/)
}))
const CHAT = fc.array(fc.oneof(fc.string(), fc.constantFrom('esc to interrupt', '* 項目…', '', '❯ 之前問過的', '> 引言', '✻ Baked for 7s')), { maxLength: 20 })
property('錄下來的畫面：上面捲過什麼、中間多幾行空白、大小寫怎麼變，都判斷得出來', [fc.constantFrom(...SCREENS), CHAT, fc.nat(5)], async (screen, above, blanks) => {
  const [{ detectScreen }] = await load
  // 夠遠的舊內容才不算「現在這一面」
  const gap = Array.from({ length: 14 }, (_, i) => `第 ${i} 行`)
  const lines = [...above, ...gap, ...screen.lines.flatMap((line) => [line, ...Array(blanks).fill('  ')])]
  assert.equal(detectScreen(lines, screen.preset), screen.expected)
})

property('一般指令的輸出：不會被當成 AI 在忙或在等人', fc.array(fc.oneof(fc.string(), fc.constantFrom('PS C:\\>', '$ ls', '* 記得看記錄檔…', 'esc to cancel', '✳ Baked for 14m', '⣽ 安裝中')), { maxLength: 30 }), async (lines) => {
  const [{ detectScreen }] = await load
  fc.pre(!lines.some((line) => /esc to interrupt/i.test(line)))
  assert.equal(detectScreen(lines, 'shell'), null)
})

const MAYBE = fc.constantFrom('working', 'waiting', 'idle', null)
property('狀態合併：程序結束了一定說結束；CLI 自己報的比猜畫面準；看得到在問或在跑就不會說閒著', [fc.constantFrom('running', 'idle', 'exited', 'stopped'), MAYBE, MAYBE, fc.boolean()], async (host, hook, screen, sure) => {
  const [{ mergeState }] = await load
  const shown = { working: 'running', waiting: 'waiting', idle: 'idle' }
  const state = mergeState({ host, hook, screen, sure })
  if (host === 'exited' || host === 'stopped') return void assert.equal(state, host)
  if (sure && hook) return void assert.equal(state, shown[hook])
  assert.ok([shown[hook], shown[screen], host].includes(state))
  if (!hook && !screen) assert.equal(state, host)
  if ((hook === 'idle' || !hook) && screen && screen !== 'idle') assert.equal(state, shown[screen])
})

// ===== 程式自己報的狀態（OSC 7501） =====
const REPORT = fc.record({ state: fc.constantFrom('idle', 'working', 'done', 'blocked', 'error', 'clear', '亂報'), id: fc.constantFrom('', 'a', 'a/1', 'b') })
const PIECE = fc.oneof(
  fc.string().filter((s) => !/[\x07\x1b]/.test(s)),
  fc.constant('\x1b[31m'),
  REPORT.map(({ state, id }) => `\x1b]7501;state=${state}${id ? `:id=${id}` : ''}\x07`)
)
property('狀態訊號：輸出不管被切成幾段送來，結果都跟一次收到一樣', [fc.array(PIECE, { maxLength: 12 }), fc.array(fc.nat(400), { maxLength: 10 })], (pieces, cuts) => {
  const text = pieces.join('')
  const whole = createPrograms()
  whole.feed('t', text)
  const split = createPrograms()
  const at = [0, ...cuts.map((c) => c % (text.length + 1)).sort((a, b) => a - b), text.length]
  for (let i = 1; i < at.length; i += 1) split.feed('t', text.slice(at[i - 1], at[i]))
  assert.deepEqual(split.of('t'), whole.of('t'))
  const state = whole.of('t')
  if (state) assert.ok(['working', 'waiting', 'idle'].includes(state.state))
}, { runs: 1000 })

property('Claude 送來的事件：亂序也不會壞；別的對話的事件不理；結束之後就沒有狀態', fc.array(fc.record({
  event: fc.constantFrom('SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd', '沒聽過'),
  sessionId: fc.constantFrom('s1', 's2'),
  tasks: fc.array(fc.constantFrom('shell:b', 'subagent:a'), { maxLength: 2 })
}), { maxLength: 20 }), (events) => {
  let current = null
  for (const event of events) {
    const { next, changed } = hooks.reduceAgent(current, event)
    if (next) assert.ok(['working', 'waiting', 'idle'].includes(next.state), next.state)
    if (!changed) assert.equal(next?.state, current?.state)
    if (current && event.sessionId !== current.sessionId && event.event !== 'SessionStart') assert.deepEqual(next, current)
    if (current && event.sessionId === current.sessionId && event.event === 'SessionEnd') assert.equal(next, null)
    current = next
  }
  if (current) assert.notEqual(hooks.applyInput(current, '\x1b').next.state, 'working')
}, { runs: 500 })

// ===== 通知 =====
const MOVE = fc.constantFrom('run', 'idle', 'ask', 'enter', 'esc', 'hold', 'release', 'wait', 'wait')
property('通知：沒送出過就不叫「做完了」，送一次最多叫一次；同一個問題只講一次；自己喊停不叫', fc.array(MOVE, { maxLength: 25 }), async (moves) => {
  const [, { createTermAlerts }] = await load
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  // 自己的時鐘：說「等」才到點，不用真的等
  const timers = new Map()
  let serial = 0
  globalThis.setTimeout = (fn) => { timers.set(serial += 1, fn); return serial }
  globalThis.clearTimeout = (id) => { timers.delete(id) }
  try {
    const sent = { done: 0, waiting: 0 }
    let state = 'idle'
    let asked = 0
    let replied = 0
    let holding = false
    const alerts = createTermAlerts({ stateOf: () => state, isWatching: () => false, send: (_, kind) => { assert.ok(kind !== 'done' || !holding); sent[kind] += 1 } })
    const go = (next) => { const prev = state; state = next; alerts.changed('t', prev, next) }
    let owed = false
    for (const move of moves) {
      const before = sent.done
      if (move === 'run') go('running')
      else if (move === 'idle') go('idle')
      else if (move === 'ask') { go('waiting'); asked += 1 }
      else if (move === 'enter') { alerts.input('t', '\r'); replied += 1; owed = true }
      else if (move === 'esc') { alerts.input('t', '\x1b'); owed = false }
      else if (move === 'wait') { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()) }
      else { holding = move === 'hold'; alerts.hold('t', holding) }
      if (sent.done > before) { assert.ok(owed && state === 'idle'); owed = false }
    }
    assert.ok(sent.waiting <= Math.min(asked, replied + 1))
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
  }
}, { runs: 1000 })

// ===== Claude 多帳號（假家目錄、假登入，不碰真的 ~/.claude） =====
const WHO = fc.constantFrom('a', 'b', 'c')
const ACTION = fc.oneof(
  fc.record({ do: fc.constantFrom('login', 'rotate'), who: WHO }),
  fc.record({ do: fc.constantFrom('list', 'switch', 'switch', 'remove', 'add'), who: WHO })
)
property('Claude 帳號：怎麼登入、續期、切換、移除，都不會弄丟最新的登入，也不動別的設定、不把金鑰交出去', fc.array(ACTION, { minLength: 1, maxLength: 12 }), async (actions) => {
  const home = tempDir('accounts-')
  const creds = path.join(home, '.claude', '.credentials.json')
  const config = path.join(home, '.claude.json')
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
  const cli = process.platform === 'win32' ? 'claude.exe' : 'claude'
  for (const dir of ['.claude', '.local/bin']) fs.mkdirSync(path.join(home, dir), { recursive: true })
  fs.writeFileSync(path.join(home, '.local', 'bin', cli), '')
  fs.writeFileSync(creds, JSON.stringify({ mcpOAuth: { keep: 'me' } }))
  fs.writeFileSync(config, JSON.stringify({ projects: { keep: true } }))

  let generation = 0
  /** 每個人手上最新的那一代；`known`＝App 看過的人 */
  const latest = {}
  const known = new Set()
  let active = ''
  const grant = (who) => {
    latest[who] = `secret-${who}-${(generation += 1)}`
    return { claudeAiOauth: { accessToken: latest[who], refreshToken: `${latest[who]}-r`, expiresAt: Date.now() + 9e6, subscriptionType: 'max' } }
  }
  const identity = (who) => ({ oauthAccount: { accountUuid: who, emailAddress: `${who}@example.com` } })
  const signIn = (who) => {
    fs.writeFileSync(creds, JSON.stringify({ ...read(creds), ...grant(who) }))
    fs.writeFileSync(config, JSON.stringify({ ...read(config), ...identity(who) }))
    active = who
  }
  const saved = {}
  accounts.resetForTests()
  accounts.configure({ getStore: async () => ({ get: (k, d) => saved[k] ?? d, set: (k, v) => { saved[k] = structuredClone(v) } }) })
  const at = { homeDir: home, env: {} }
  const see = () => { if (active) known.add(active) }

  for (const { do: what, who } of actions) {
    // 使用者在外面換人登入之前，App 都會先看過一眼（額度頁會定時同步）
    if (what === 'login') { await accounts.list(at); see(); signIn(who) }
    else if (what === 'rotate') { if (active) signIn(active) }
    else if (what === 'switch') {
      see()
      if (!known.has(who)) { await assert.rejects(accounts.switchTo(who, at), { code: 'NO_ACCOUNT' }); continue }
      await accounts.switchTo(who, at)
      active = who
    } else if (what === 'remove') {
      if (who === active) { await assert.rejects(accounts.remove(who, at), { code: 'ACTIVE_ACCOUNT' }); continue }
      await accounts.remove(who, at)
      known.delete(who)
    } else if (what === 'add' && who !== active) {
      accounts.configure({
        spawnImpl: (_exe, _args, { env }) => {
          const child = new EventEmitter()
          assert.notEqual(path.resolve(env.CLAUDE_CONFIG_DIR), path.join(home, '.claude'))
          setImmediate(() => {
            fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, '.credentials.json'), JSON.stringify(grant(who)))
            fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify(identity(who)))
            child.emit('exit', 0)
          })
          return child
        }
      })
      await accounts.beginLogin(at)
      known.add(who)
    }
    const list = await accounts.list(at)
    see()
    assert.deepEqual(list.map((row) => row.id).sort(), [...known].sort())
    assert.deepEqual(list.filter((row) => row.active).map((row) => row.id), active ? [active] : [])
    assert.ok(!JSON.stringify(list).includes('secret-'))
    for (const row of saved.accounts || []) assert.equal(row.oauth.accessToken, latest[row.id], '存的不是最新那一代')
    if (active) assert.equal(read(creds).claudeAiOauth.accessToken, latest[active])
    assert.deepEqual([read(creds).mcpOAuth, read(config).projects], [{ keep: 'me' }, { keep: true }])
    assert.deepEqual(fs.readdirSync(path.join(home, '.claude')), ['.credentials.json'])
  }
  removeTree(home)
}, { runs: 60, skip: process.platform === 'darwin' ? '會動到這台的鑰匙圈' : '' })

const { parseCredential, readAntigravityCredentialDarwin } = require('../src/main/usage/antigravity')
property('Antigravity 登入：鑰匙圈用哪種包法存，讀出來都是同一把；內容壞掉就當沒登入', [fc.string({ minLength: 1 }).filter((s) => s.trim() === s), fc.string()], (token, junk) => {
  const plain = JSON.stringify({ token: { access_token: token, refresh_token: 'r', expiry: '2099-01-01T00:00:00Z' } })
  const ask = (secret) => readAntigravityCredentialDarwin((service, account) => (service === 'gemini' && account === 'antigravity' ? secret : ''))
  for (const secret of [plain, `go-keyring-base64:${Buffer.from(plain).toString('base64')}`, `go-keyring-encoded:${Buffer.from(plain).toString('hex')}`]) {
    assert.equal(parseCredential(ask(secret)).accessToken, token)
  }
  for (const bad of ['', junk, `go-keyring-base64:${junk}`]) {
    let read = null
    try { read = parseCredential(ask(bad)) } catch (error) { assert.ok(error.code) }
    assert.ok(!read?.accessToken)
  }
})

// ===== Axon 的思考強度 =====
const STRENGTH = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
const CALL = fc.record({
  toolName: fc.constantFrom('computer', 'phone_control', 'web', 'read', 'powershell', 'mcp__x__y'),
  action: fc.constantFrom('web_open', 'web_act', 'fg_act', 'web_extract', 'web_close', 'observe', 'act', 'status'),
  id: fc.nat(2), look: fc.nat(2), isError: fc.boolean()
})
property('Axon 的思考強度：沒在操作電腦或手機就一定是使用者設的；操作時只有失敗、沒反應或繞圈才會想得比設定多', [fc.constantFrom(...STRENGTH), fc.array(fc.array(CALL, { maxLength: 3 }), { maxLength: 15 })], (chosen, turns) => {
  const handlers = {}
  let now = ''
  paceThinking({ on: (name, run) => { handlers[name] = run }, setThinkingLevel: (level) => { now = level } }, chosen)
  handlers.before_agent_start()
  assert.equal(now, chosen)
  for (const calls of turns) {
    const warned = calls.map(({ toolName, action, id, look, isError }) => Boolean(handlers.tool_result({
      toolName, isError, input: { action, actions: [{ op: 'click', id }] }, content: [{ type: 'text', text: `畫面 ${look}` }]
    })) || isError)
    handlers.turn_end()
    if (!calls.some(({ toolName }) => ['computer', 'phone_control'].includes(toolName))) assert.equal(now, chosen)
    if (!warned.includes(true)) assert.ok(STRENGTH.indexOf(now) <= STRENGTH.indexOf(chosen))
  }
})

// ===== Axon 操作電腦 =====
const SHOT = fc.record({ tool: fc.constantFrom('computer', 'phone_control', 'screen'), action: fc.constantFrom('fg_act', 'act', 'look', 'web_extract'), image: fc.boolean() })
property('Axon 的舊截圖：最近四張一定在、別的工具的圖不動；多做一步時，前面送過的多半原樣不變（快取才用得到）', [fc.array(SHOT, { maxLength: 30 })], (rows) => {
  const messages = rows.flatMap(({ tool, action, image }, i) => [
    { role: 'assistant', content: [{ type: 'toolCall', id: `c${i}`, name: tool, arguments: { action } }] },
    { role: 'toolResult', toolCallId: `c${i}`, toolName: tool, content: [{ type: 'text', text: `${i}` }, ...(image ? [{ type: 'image', data: `${i}` }] : [])] }
  ])
  const before = JSON.stringify(messages)
  const isShot = ({ tool, action, image }) => image && ((tool === 'computer' && action === 'fg_act') || (tool === 'phone_control' && action === 'act'))
  const shots = rows.map((row, i) => (isShot(row) ? i : -1)).filter((i) => i >= 0)
  const sent = dropOldShots(messages)
  const kept = rows.map((_row, i) => i).filter((i) => sent[i * 2 + 1].content.some((part) => part.type === 'image'))
  assert.equal(JSON.stringify(messages), before)
  const left = kept.filter((i) => shots.includes(i))
  assert.deepEqual(left, shots.slice(shots.length - left.length))
  assert.ok(left.length >= Math.min(4, shots.length) && left.length < 8)
  assert.deepEqual(kept.filter((i) => !shots.includes(i)), rows.map((row, i) => (row.image && !isShot(row) ? i : -1)).filter((i) => i >= 0))
  let changed = 0
  for (let n = 2; n <= messages.length; n += 2) {
    const last = dropOldShots(messages.slice(0, n - 2))
    if (JSON.stringify(dropOldShots(messages.slice(0, n)).slice(0, n - 2)) !== JSON.stringify(last)) changed += 1
  }
  assert.ok(changed <= shots.length / 4)
})

const WORD = fc.constantFrom('下一步', '下 一步', '上一步', '搜尋', '搜尋紀錄', 'Ｎext', 'next', '')
const ITEMS = fc.array(fc.record({ name: WORD, kind: fc.constantFrom('button', 'edit', 'link'), away: fc.boolean() }), { maxLength: 6 })
property('Axon 用字找按鈕：找到的一定含那些字、要打字的一定是欄位；有好幾個又沒說第幾個就不猜', [ITEMS, WORD, fc.boolean(), fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined })], (items, target, typing, nth) => {
  const flat = (text) => text.normalize('NFKC').toLowerCase().replace(/\s/g, '')
  const fits = items.filter((item) => flat(target) && flat(item.name).includes(flat(target)) && (!typing || item.kind === 'edit'))
  let found
  try { found = findTarget(items, { op: typing ? 'type' : 'click', target, nth }) } catch (error) {
    assert.equal(error.code, 'NO_TEXT')
    assert.ok(!nth && fits.length > 1)
    return
  }
  if (found) assert.ok(fits.includes(found))
  else assert.ok(nth || !fits.length)
})

property('Axon 連按「下一步」：換頁再慢也不會在同一頁按兩次', [fc.integer({ min: 0, max: 5 })], async (slow) => {
  let page = 0
  let looks = 0
  const aim = createAimer({ look: async () => { looks += 1; if (looks > slow) page = 1; return { items: [{ id: 1, kind: 'button', name: '下一步' }, { id: 2, kind: 'link', name: `第 ${page} 頁` }] } } })
  page = 0
  looks = -1
  const first = await aim({ op: 'click', target: '下一步' })
  const second = await aim({ op: 'click', target: '下一步' })
  assert.notEqual(first.seen.items[1].name, second.seen.items[1].name)
}, { runs: 6 })

run()
