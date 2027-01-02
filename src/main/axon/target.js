'use strict'

/**
 * 用畫面上的字指定要按哪裡：還沒出現的畫面也能先寫，一次送完好幾頁，不用每換一頁就回來問模型拿新編號。
 * 背景網頁、背景視窗、隱藏桌面、前景共用；手機那邊是自己的 `StepRunner.kt`。
 */

const { fail } = require('../user-error')

/** 一次最多幾步；工具的說明與各引擎都照這個，不然多的會默默不見 */
const MAX_STEPS = 24
const FIELD_KINDS = new Set(['edit', 'document', 'combo', 'spinner'])
/** 找之前已經等畫面靜下來了，再多等這麼久還沒有就是沒有 */
const APPEAR_MS = 2500
/** 專門等某個東西出現時（op 是 wait）願意等比較久 */
const WAIT_MS = 10_000
/** 同一個字連按兩次，畫面卻沒換：最多等這麼久就先停 */
const STUCK_MS = 2000
const POLL_MS = 150

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const plain = (text) => String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
const isField = ({ field, kind }) => field ?? FIELD_KINDS.has(kind)
const typesInto = ({ op, action, field }) => Boolean(field) || ['type', 'set_value'].includes(op || action)
const isWait = ({ op, action }) => (op || action) === 'wait'

/** 換頁了沒：只看有哪些東西。焦點、位置按一下就會變，不算換過 */
const viewOf = ({ items, words, url }) => JSON.stringify([url, words, items.map(({ kind, tag, name, on }) => [kind || tag, name, on])])

/** 找不到、分不出是哪一個、編號過期：停在這一步把畫面交回去，不算整串失敗 */
const isLost = (error) => error?.code === 'NO_TEXT' || error?.code === 'NO_ELEMENT'
const stoppedAt = (step, error) => `停在第 ${step} 步：${error.userMessage}。${step > 1 ? '它前面的都做完了，不要重做；' : ''}看現在的畫面接著做`

/** 名字整個一樣的優先，再來是包含這些字的；要按的時候按鈕優先，「搜尋」常常又是欄位又是按鈕 */
function matches(items, act) {
  const need = plain(act.target)
  if (!need) return []
  const typing = typesInto(act)
  const pool = typing ? items.filter(isField) : items
  const same = pool.filter((item) => plain(item.name) === need)
  const alike = same.length ? same : pool.filter((item) => plain(item.name).includes(need))
  const buttons = typing ? [] : alike.filter((item) => !isField(item))
  return buttons.length ? buttons : alike
}

/**
 * 看得到的優先，捲出去的（`away`）其次。好幾個都符合就不猜，按錯比多問一次糟
 * @template {{ name: string, kind?: string, field?: boolean, away?: boolean }} T
 * @param {T[]} items @param {{ target: string, nth?: number, op?: string, action?: string, field?: boolean }} act
 * @returns {T | null}
 */
function findTarget(items, act) {
  const near = matches(items.filter((item) => !item.away), act)
  if (act.nth) return near[act.nth - 1] || matches(items, act)[act.nth - 1] || null
  const hits = near.length ? near : matches(items, act)
  if (hits.length < 2) return hits[0] || null
  const names = [...new Set(hits.map((item) => String(item.name).slice(0, 30)))].slice(0, 5).map((name) => `「${name}」`).join('、')
  throw fail('NO_TEXT', `「${act.target}」符合的有 ${hits.length} 個（${names}），用編號，或加 nth 說是第幾個`)
}

/**
 * 一直看到要的東西出現為止。一串動作用同一個，才知道上一次按的是什麼
 * @param {{ look: () => Promise<{ items: any[], words?: string }>, steady?: boolean }} deps
 *   `words`＝畫面上的字（只有網頁讀得到，給 wait 用）；`steady`＝連看兩次都一樣才算，畫面還在排版時不會按歪
 * @returns {(act: any) => Promise<{ item: any, seen: any }>} 等字出現（wait）時 `item` 是 null
 */
function createAimer({ look, steady = false }) {
  let last = { key: '', view: '' }
  return async (act) => {
    const started = Date.now()
    const key = isWait(act) || typesInto(act) ? '' : JSON.stringify([plain(act.target), act.nth || 1])
    // 每一頁都有「下一步」：畫面還沒換就再按，會按到同一頁兩次
    const repeated = key && key === last.key
    let before = ''
    for (;;) {
      const seen = await look()
      const view = viewOf(seen)
      if (isWait(act)) {
        const need = plain(act.target)
        if (need && (plain(seen.words).includes(need) || seen.items.some((item) => plain(item.name).includes(need)))) return { item: null, seen }
      } else if (!repeated || view !== last.view) {
        const item = findTarget(seen.items, act)
        const mark = item ? JSON.stringify(item) : ''
        if (item && (!steady || mark === before)) {
          last = { key, view }
          return { item, seen }
        }
        before = mark
      }
      const waited = Date.now() - started
      if (repeated && view === last.view && waited >= STUCK_MS) throw fail('NO_TEXT', `上一次按「${act.target}」之後畫面沒有變，先不再按；真的要連按同一個就用編號`)
      if (waited >= (isWait(act) ? WAIT_MS : APPEAR_MS)) {
        throw fail('NO_TEXT', isWait(act) ? `等不到「${act.target}」` : `畫面上找不到可以${typesInto(act) ? '輸入' : '按'}的「${act.target}」`)
      }
      await pause(POLL_MS)
    }
  }
}

/**
 * 一步一步送；中途失敗要講前面做到哪，不然模型整串重來，字會打兩次
 * @param {any[]} acts @param {(act: any) => Promise<any>} send @param {any[]} [done] 前面已經做完的
 * @returns {Promise<{ results: any[], stopped?: string }>}
 */
async function runEach(acts, send, done = []) {
  const results = [...done]
  for (const act of acts) {
    try {
      results.push(await send(act))
    } catch (error) {
      if (isLost(error)) return { stopped: stoppedAt(results.length + 1, error), results }
      const why = error?.userMessage || error?.message || String(error)
      throw results.length ? fail(error?.code || 'CUA_ERR', `第 ${results.length + 1} 步失敗（前面 ${results.length} 步已經做了，不要重做）：${why}`) : error
    }
  }
  return { results }
}

module.exports = { MAX_STEPS, createAimer, findTarget, isLost, runEach, stoppedAt }
