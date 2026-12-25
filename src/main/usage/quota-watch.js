'use strict'

/**
 * 背景看額度：額度條沒開著也照樣每 `SYNC_EVERY_MS` 同步一次，再決定要不要提醒（quota-alerts.js）
 * 或預熱 5 小時窗口（warmup.js）。講過、送過的記號存在 userData，重開 App 不重複。
 */

const fsp = require('fs').promises
const path = require('path')
const { dueReminders } = require('./quota-alerts')
const warmup = require('./warmup')

const TICK_MS = 5 * 60_000
const SYNC_EVERY_MS = 30 * 60_000

/**
 * @param {{ usage: { load: Function, sync: Function }, notify: (title: string, body: string) => void,
 *   file: string, warmDeps: object, now?: () => number }} deps
 */
function createQuotaWatch({ usage, notify, file, warmDeps, now = Date.now }) {
  let timer = null
  let running = null

  async function readMarks() {
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'))
      return { alerts: raw?.alerts && typeof raw.alerts === 'object' ? raw.alerts : {}, warm: raw?.warm && typeof raw.warm === 'object' ? raw.warm : {} }
    } catch {
      return { alerts: {}, warm: {} }
    }
  }

  async function writeMarks(marks) {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    await fsp.writeFile(tmp, JSON.stringify(marks), 'utf8')
    await fsp.rename(tmp, file)
  }

  /** 打開預熱、5 小時窗口沒在跑、也不在冷卻中的窗口 */
  function dueTargets(state, marks, nowMs) {
    const enabled = state.settings?.warmup || {}
    return warmup.WARM_TARGETS.flatMap((target) => {
      const account = state.accounts.find((a) => a.provider === target.provider)
      // Claude 換帳號就是另一個窗口，記號分開記
      const markKey = account?.accountKey ? `${target.key}|${account.accountKey}` : target.key
      const due = enabled[target.setting] === true && warmup.needsWarm(account, target.windowId, nowMs) &&
        !warmup.coolingDown(marks.warm[markKey], nowMs)
      return due ? [{ target, markKey }] : []
    })
  }

  /** 送出去並回傳新的一份記號（冷卻完的順手丟掉） */
  async function warmDue(state, marks, nowMs) {
    const warm = Object.fromEntries(Object.entries(marks.warm).filter(([, mark]) => warmup.coolingDown(mark, nowMs)))
    for (const { target, markKey } of dueTargets(state, marks, nowMs)) {
      let ok = false
      try {
        await (target.pool ? warmup.warmAgy(target.pool) : warmup.warm(target.key, warmDeps))
        ok = true
        console.log(`[quota-watch] warmed ${target.key}`)
      } catch (error) {
        console.warn(`[quota-watch] warm ${target.key} failed: ${error?.code || error?.message || 'WARM_FAILED'}`)
      }
      warm[markKey] = { at: now(), ok }
    }
    return warm
  }

  async function tick() {
    const nowMs = now()
    let state = await usage.load()
    const marks = await readMarks()
    const before = JSON.stringify(marks)
    // 看起來該預熱了：先讀一次最新額度確認（使用者可能剛好自己開始用了）
    const wantsWarm = dueTargets(state, marks, nowMs).length > 0
    if (wantsWarm || !(nowMs - (state.lastSyncedAt || 0) < SYNC_EVERY_MS)) state = await usage.sync()
    if (state.settings?.alerts?.resetReminder !== false) {
      const due = dueReminders(state.accounts, marks.alerts, nowMs)
      marks.alerts = due.marks
      for (const alert of due.alerts) notify(alert.title, alert.body)
    }
    marks.warm = await warmDue(state, marks, now())
    if (JSON.stringify(marks) !== before) await writeMarks(marks)
  }

  function runTick() {
    if (running) return running
    running = tick().catch((error) => console.warn(`[quota-watch] tick failed: ${error?.code || 'UNKNOWN'}`))
      .finally(() => { running = null })
    return running
  }

  return {
    start() {
      if (timer) return
      timer = setInterval(runTick, TICK_MS)
      timer.unref?.()
      setTimeout(runTick, 60_000).unref?.()
    },
    stop() {
      clearInterval(timer)
      timer = null
      return running || Promise.resolve()
    },
    runTick
  }
}

module.exports = { createQuotaWatch }
