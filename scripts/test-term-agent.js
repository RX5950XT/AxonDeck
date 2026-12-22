'use strict'
/**
 * 終端機畫面判斷：Claude 的進行中／等人／回到輸入框，以及跟宿主狀態怎麼合併。
 * 用法：node scripts/test-term-agent.js
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const FIXTURES = path.join(__dirname, 'fixtures', 'term-agent')

function linesOf(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8').split(/\r?\n/)
}

async function main() {
  const agent = await import(pathToFileURL(path.join(__dirname, '../src/renderer/scripts/term-agent.js')).href)
  const status = await import(pathToFileURL(path.join(__dirname, '../src/renderer/scripts/ws-terminal-status.js')).href)
  const icons = await import(pathToFileURL(path.join(__dirname, '../src/renderer/scripts/ws-tool-icons.js')).href)
  const { detectScreen, mergeState, viewportLines } = agent
  let failed = 0
  const check = (name, fn) => {
    try {
      fn()
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${name}: ${error.message}`)
    }
  }

  check('剛啟動的空輸入框是 idle', () => {
    assert.equal(detectScreen(linesOf('startup.txt')), 'idle')
  })
  check('回合進行中是 working', () => {
    assert.equal(detectScreen(linesOf('working.txt')), 'working')
  })
  check('做完回到輸入框是 idle', () => {
    assert.equal(detectScreen(linesOf('idle.txt')), 'idle')
  })
  check('轉圈符號 · 與 * 也是 working（2.1.283 實測）', () => {
    assert.equal(detectScreen(linesOf('working-dot.txt')), 'working')
    assert.equal(detectScreen(linesOf('working-star.txt')), 'working')
    assert.equal(detectScreen(['✻ Sautéing…', '────────', '❯ ']), 'working')
  })
  check('剛送出的那句 ❯ 訊息不是輸入框', () => {
    assert.equal(detectScreen([
      '❯ Write a 700 word essay about mountains.',
      '────────────────',
      '────────────────',
      '  ⏸ manual mode on'
    ]), null)
  })
  check('項目符號 * 開頭的內文不是 working', () => {
    assert.equal(detectScreen(['* Remember to check the logs…']), null)
  })
  check('確認畫面是 waiting', () => {
    assert.equal(detectScreen(linesOf('waiting.txt')), 'waiting')
  })

  check('總結行 ✳ Baked for 加上 ❯ 是 idle', () => {
    assert.equal(detectScreen([
      '水循環講完了',
      '✳ Baked for 14m',
      '────────────────',
      '❯ '
    ]), 'idle')
  })
  check('只有轉圈符號、沒有現在分詞，不是 working', () => {
    assert.equal(detectScreen(['✳ Baked for 14m']), null)
  })
  check('一般 shell 畫面是 null', () => {
    assert.equal(detectScreen([
      'PS C:\\Users\\me>',
      'dir',
      'hello',
      'PS C:\\Users\\me>'
    ]), null)
  })
  check('esc to interrupt 在視窗上面不誤判', () => {
    const above = ['前面的對話提到 esc to interrupt 這幾個字']
    const filler = Array.from({ length: 8 }, (_, i) => `填充 ${i}`)
    assert.equal(detectScreen([...above, ...filler, '────────', '❯ ']), 'idle')
  })
  check('大小寫不分', () => {
    assert.equal(detectScreen(['ESC TO INTERRUPT']), 'working')
    assert.equal(detectScreen([
      'Do You Want To Proceed?',
      'Esc To Cancel'
    ]), 'waiting')
  })
  check('只有 esc to cancel、沒有確認句，不是 waiting', () => {
    assert.equal(detectScreen(['請看說明：esc to cancel']), null)
  })

  check('程序結束以宿主為準', () => {
    assert.equal(mergeState({ host: 'exited', hook: 'working', screen: 'waiting' }), 'exited')
    assert.equal(mergeState({ host: 'stopped', hook: 'idle', screen: 'working' }), 'stopped')
  })
  check('hook 優先，working 顯示成 running', () => {
    assert.equal(mergeState({ host: 'running', hook: 'working', screen: 'idle' }), 'running')
    assert.equal(mergeState({ host: 'running', hook: 'waiting', screen: 'working' }), 'waiting')
  })
  check('hook 說閒置、畫面看得到在轉圈或在問：以畫面為準（排隊的訊息、Esc 關掉別的東西）', () => {
    assert.equal(mergeState({ host: 'idle', hook: 'idle', screen: 'working' }), 'running')
    assert.equal(mergeState({ host: 'idle', hook: 'idle', screen: 'waiting' }), 'waiting')
    assert.equal(mergeState({ host: 'idle', hook: 'idle', screen: null }), 'idle')
  })
  check('沒有 hook 才看畫面', () => {
    assert.equal(mergeState({ host: 'idle', hook: null, screen: 'working' }), 'running')
    assert.equal(mergeState({ host: 'running', hook: null, screen: 'waiting' }), 'waiting')
    assert.equal(mergeState({ host: 'running', hook: null, screen: 'idle' }), 'idle')
  })
  check('兩邊都沒有就用宿主', () => {
    assert.equal(mergeState({ host: 'running', hook: null, screen: null }), 'running')
    assert.equal(mergeState({ host: 'idle', hook: null, screen: null }), 'idle')
  })

  check('viewport 從 baseY 取、折行接回去', () => {
    const buffer = {
      baseY: 2,
      getLine(y) {
        const rows = {
          2: { isWrapped: false, translateToString: () => 'esc to' },
          3: { isWrapped: true, translateToString: () => ' interrupt' }
        }
        return rows[y]
      }
    }
    assert.deepEqual(viewportLines(buffer, 2), ['esc to interrupt'])
  })

  check('等人的文字與圖示', () => {
    assert.equal(status.terminalStatusLabel({ state: 'waiting' }), '等你回答')
    assert.equal(status.terminalStatusLabel({ state: 'running' }), '運行中')
    assert.equal(icons.stateIconName({ state: 'waiting' }), 'state-waiting')
  })

  check('agy：轉圈／問權限／回到 > 輸入框；別的終端機不套 agy 的規則', () => {
    assert.equal(detectScreen(linesOf('agy-working.txt'), 'agy'), 'working')
    assert.equal(detectScreen(linesOf('agy-waiting.txt'), 'agy'), 'waiting')
    assert.equal(detectScreen(linesOf('agy-idle.txt'), 'agy'), 'idle')
    assert.equal(detectScreen(linesOf('agy-working.txt'), 'shell'), null)
  })

  check('Claude 停下來但背景工作還在：子代理算運行中，指令先壓著，開發伺服器只壓一次', () => {
    const hooks = require('../src/main/terminal/claude-hooks')
    const stop = (current, ...tasks) => hooks.reduceAgent(current, { event: 'Stop', sessionId: 's', tasks }).next
    const working = { sessionId: 's', state: 'working' }
    assert.equal(stop(working, 'subagent:a').state, 'working')
    const held = stop(working, 'shell:b')
    assert.deepEqual([held.state, held.holding], ['idle', true])
    const again = hooks.reduceAgent(held, { event: 'UserPromptSubmit', sessionId: 's' }).next
    assert.equal(again.holding, false)
    assert.equal(stop(again, 'shell:b').holding, false)
    assert.equal(stop(again).holding, false)
  })

  const { createTermAlerts } = await import(pathToFileURL(path.join(__dirname, '../src/renderer/scripts/term-alerts.js')).href)
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const sent = []
  let state = 'idle'
  const alerts = createTermAlerts({ stateOf: () => state, isWatching: () => false, send: (_id, kind) => sent.push(kind), delay: 10 })
  const go = (next) => { const prev = state; state = next; alerts.changed('t', prev, next) }
  const turn = async (next = 'idle') => { go('running'); go(next); await wait(30) }
  await turn()
  check('沒送出過東西，自己跑一下又停：不通知', () => assert.deepEqual(sent, []))
  alerts.input('t', '\r')
  alerts.hold('t', true)
  await turn()
  check('還有背景工作：先不通知', () => assert.deepEqual(sent, []))
  alerts.hold('t', false)
  await turn()
  await turn()
  check('真的做完只通知一次，之後自己醒來不再叫', () => assert.deepEqual(sent, ['done']))
  alerts.input('t', '\r')
  go('running'); go('idle'); go('running')
  await wait(30)
  check('閃一下閒置又繼續跑：不通知', () => assert.deepEqual(sent, ['done']))
  go('waiting'); await wait(30); await turn('waiting')
  check('同一個問題只講一次', () => assert.deepEqual(sent, ['done', 'waiting']))
  alerts.input('t', '1')
  await turn('waiting')
  await turn()
  check('回答後又問會再講，做完也會講', () => assert.deepEqual(sent, ['done', 'waiting', 'waiting', 'done']))
  alerts.input('t', '\r')
  go('running'); alerts.input('t', '\x1b'); go('idle')
  await wait(30)
  check('自己按 Esc 喊停：不通知', () => assert.equal(sent.length, 4))

  const { createPrograms, REPLY } = require('../src/main/terminal/program-status')
  const osc = (body) => `\x1b]7501;${body}\x07`
  check('OSC 7501：Codex／agy／OpenCode 報的狀態，切成兩半也接得起來', () => {
    const p = createPrograms()
    assert.deepEqual(p.feed('a', 'hello \x1b[31mred'), { changed: false, reply: '' })
    assert.equal(p.of('a'), null)
    const whole = 'x\x1b]7501;state=working:app=codex\x1b\\y'
    for (let cut = 1; cut < whole.length; cut += 1) {
      const q = createPrograms()
      q.feed('a', whole.slice(0, cut))
      q.feed('a', whole.slice(cut))
      assert.equal(q.of('a')?.state, 'working', `切在 ${cut}`)
    }
    p.feed('a', osc('state=blocked:kind=permission:app=antigravity:msg=eA=='))
    assert.deepEqual(p.of('a'), { state: 'waiting', kind: 'permission', failed: false })
    p.feed('a', osc('state=nonsense'))
    assert.equal(p.of('a').state, 'waiting')
    p.feed('a', osc('state=error'))
    assert.deepEqual(p.of('a'), { state: 'idle', kind: '', failed: true })
    p.feed('a', osc('state=idle') + osc('state=working:id=ses/1'))
    assert.equal(p.of('a').state, 'working')
    p.feed('a', osc('state=clear:id=ses'))
    assert.equal(p.of('a').state, 'idle')
    p.feed('a', osc('state=clear'))
    assert.equal(p.of('a'), null)
    assert.equal(p.feed('a', osc('?')).reply, REPLY)
    assert.equal(p.feed('a', REPLY).reply, '')
  })
  const { claudeInfo } = require('../src/main/terminal/agent-status')
  const claude = (status, waitingFor = '', hook) => {
    const { state, kind, background } = claudeInfo({ status, waitingFor }, hook)
    return [state, kind, background]
  }
  check('Claude 自己寫的狀態檔', () => {
    assert.deepEqual(claude('busy'), ['working', '', false])
    assert.deepEqual(claude('waiting', 'permission prompt'), ['waiting', 'permission', false])
    assert.deepEqual(claude('waiting', 'input needed'), ['waiting', 'question', false])
    assert.deepEqual(claude('waiting', 'dialog open'), ['idle', '', false])
    assert.deepEqual(claude('shell'), ['idle', '', true])
    assert.deepEqual(claude('idle'), ['idle', '', false])
  })
  check('CLI 自己報的不讓畫面蓋過；宿主結束仍最優先', () => {
    assert.equal(mergeState({ host: 'running', hook: 'idle', screen: 'waiting', sure: true }), 'idle')
    assert.equal(mergeState({ host: 'exited', hook: 'working', sure: true }), 'exited')
  })
  const { identifySessions } = require('../src/main/terminal/agent-processes')
  const bareOf = async (rows) => {
    const bare = []
    await identifySessions([{ id: 't', pid: 10 }], [{ id: 't', preset: 'codex', cwd: '/x' }], [], async () => rows, (id) => bare.push(id))
    return bare
  }
  const row = (ProcessId, ParentProcessId, Name) => ({ ProcessId, ParentProcessId, Name, CommandLine: Name })
  const bare = [await bareOf([row(10, 1, 'zsh')]), await bareOf([row(10, 1, 'zsh'), row(11, 10, 'codex')]), await bareOf([])]
  check('沒有離開碼的 shell：底下沒程序才算 AI 關了，讀不到程序表不算', () => assert.deepEqual(bare, [['t'], [], []]))
  check('AI 的文字與圖示', () => {
    const label = status.terminalStatusLabel
    assert.equal(label({ state: 'idle', isAi: true }), '待命中')
    assert.equal(label({ state: 'idle', isAi: true, background: true }), '背景工作中')
    assert.equal(label({ state: 'idle', isAi: true, failed: true }), '出錯了')
    assert.equal(label({ state: 'waiting', kind: 'permission' }), '等你允許')
    assert.equal(label({ state: 'idle' }), '暫無輸出')
    assert.equal(icons.stateIconName({ state: 'idle', background: true }), 'state-background')
  })

  console.log(`\n${failed ? failed + ' failed' : 'all passed'}`)
  process.exitCode = failed ? 1 : 0
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
