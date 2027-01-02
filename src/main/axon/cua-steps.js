'use strict'

/** 模型寫的一串步驟怎麼做：前景怎麼拆、每一步之後等多久，背景視窗與隱藏桌面怎麼照編號或畫面上的字一步一步送。 */

const { isDarwin, isWindows } = require('../platform')
const { fail } = require('../user-error')
const { MAX_STEPS, createAimer, runEach } = require('./target')

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 操作完要看畫面時：`minMs` 內不下定論（按下去要一下才有反應），最多等到 `maxMs`；載入好就提早回來 */
const PEEK = { minMs: 0, maxMs: 2000 }
const AFTER_ACT = { minMs: 450, maxMs: 2500 }
const AFTER_LOAD = { minMs: 900, maxMs: 5000 }
/** 打完字、捲動之後，或還沒看到要的東西再看一次 */
const AGAIN = { minMs: 200, maxMs: 2000 }
/** 背景視窗按下去之後，等它反應一下再讀 */
const BACKGROUND_SETTLE_MS = 250

const OPENS = /^(enter|return|f5)$/i
const opensPage = (act) => act?.op === 'key' && OPENS.test(String(act.combo || '').trim())
const settleAfter = (act) => (opensPage(act) ? AFTER_LOAD : ['type', 'move', 'scroll'].includes(act.op) ? AGAIN : AFTER_ACT)
const sameSpot = (a, b) => a?.op === 'click' && a.target === b.target && a.nth === b.nth && a.x === b.x && a.y === b.y

/** 打字前先點進去；剛剛才點過同一格就不用，連點兩下會選到字 */
function clickInto(act, before) {
  if (!act.target && !(Number.isFinite(act.x) && Number.isFinite(act.y))) return []
  if (sameSpot(before, act)) return []
  const { target, nth, x, y, step } = act
  return [{ op: 'click', target, nth, x, y, step, field: true }]
}

/**
 * 最後的 wait 多半是「等它載入」：換成邊等邊看，好了就走。
 * type 拆成先點進那一格、清空、打字、按 Enter，跟背景瀏覽器同一套寫法。
 */
function planForeground(actions) {
  // `step`＝模型寫的第幾步；拆開之後失敗了，才說得出是它的哪一步
  const steps = actions.map((act, i) => ({ ...act, step: i + 1 }))
  let waited = 0
  while (steps.at(-1)?.op === 'wait' && !steps.at(-1).target) waited += Number(steps.pop().ms) || 200
  const list = steps.flatMap(({ clear, submit, ...act }, i) => (act.op !== 'type' ? [act] : [
    ...clickInto(act, steps[i - 1]),
    ...(clear ? [{ op: 'key', combo: isDarwin ? 'Cmd+A' : 'Ctrl+A', step: act.step }] : []),
    { op: 'type', text: act.text, step: act.step },
    ...(submit ? [{ op: 'key', combo: 'Enter', step: act.step }] : [])
  ]))
  const base = opensPage(list.at(-1)) || waited ? AFTER_LOAD : AFTER_ACT
  // 只是再等一下：Windows 看得出網頁還在不在載入，好了就能走；其他平台只看畫面有沒有在動，要多給一點時間
  const justWait = isWindows && waited && !list.length
  return { list, waited, settle: { minMs: justWait ? 0 : base.minMs, maxMs: Math.max(base.maxMs, Math.min(waited, 8000)) } }
}

/** 模型常把 fg_act 的寫法（op、id）用在背景動作上；直接攤開會蓋掉指令自己的名稱與編號 */
function toWindowAct({ id, op, ...rest }) {
  const act = { ...rest, index: rest.index ?? id, action: rest.action ?? op }
  // 沒給位置的點擊，原生端會點在視窗正中央
  if (act.target) return act.action === 'click' ? { ...act, action: 'invoke' } : act
  if (!['click', 'rclick'].includes(act.action) || (Number.isFinite(act.x) && Number.isFinite(act.y))) return act
  if (act.action === 'click' && act.index) return { ...act, action: 'invoke' }
  throw fail('NO_TARGET', act.action === 'click' ? 'click 要給 x、y，或改用 invoke 指定元件編號' : 'rclick 要給 x、y')
}
/** 先全部檢查過再送，不會做到一半才發現後面的寫錯 */
const toWindowActs = (actions) => (Array.isArray(actions) ? actions.slice(0, MAX_STEPS) : []).map(toWindowAct)
const middleOf = ([left, top, right, bottom]) => ({ x: (left + right) / 2, y: (top + bottom) / 2 })
/** 背景視窗只有右鍵看位置，其他都看編號 */
const aimAt = (act, item) => ({ ...act, ...(act.action === 'rclick' ? middleOf(item.box) : { index: item.id }) })

/**
 * 背景視窗與隱藏桌面的一串動作。到第一個用字指定的為止照編號一次送，之後每一步都看過現在的畫面再做
 * @param {{ look: () => Promise<{ items: any[] }>, send: (act: any) => Promise<any>, sendAll: (acts: any[]) => Promise<any[]> }} deps
 */
async function runWindowSteps(actions, { look, send, sendAll }) {
  const acts = toWindowActs(actions)
  const at = acts.findIndex(({ target, action }) => target || action === 'wait')
  const lead = at < 0 ? acts : acts.slice(0, at)
  const rest = acts.slice(lead.length)
  const listed = async () => JSON.stringify((await look()).items.map(({ kind, name }) => [kind, name]))
  // 後面還有用編號的：換過畫面編號就不準了，要拿現在這份來比
  const known = rest.some(({ index }) => index) ? await listed() : ''
  const done = lead.length ? await sendAll(lead) : []
  const aim = createAimer({ look, steady: true })
  return runEach(rest, async (act) => {
    if (act.action === 'wait' && !act.target) { await pause(Math.min(5000, Number(act.ms) || 400)); return { ok: true } }
    if (act.target || act.index) await pause(BACKGROUND_SETTLE_MS)
    if (act.target) {
      const { item } = await aim(act)
      return item ? send(aimAt(act, item)) : { ok: true }
    }
    if (act.index && await listed() !== known) throw fail('NO_ELEMENT', `畫面換過了，編號 ${act.index} 不準了`)
    return send(act)
  }, done)
}

module.exports = { AFTER_LOAD, AGAIN, BACKGROUND_SETTLE_MS, PEEK, middleOf, planForeground, runWindowSteps, settleAfter }
