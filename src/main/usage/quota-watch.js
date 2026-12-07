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

  /** 打開預熱、到了時間點還沒輪過的窗口 */
  function dueTargets(state, marks, nowMs) {
    const slot = warmup.dueSlot(nowMs)
    if (slot === null) return []
    const enabled = state.settings?.warmup || {}
    return warmup.WARM_TARGETS.filter((t) => enabled[t.setting] === true && marks.warm[t.key] !== warmup.slotKey(slot))
      .map((target) => ({ target, slot }))
  }

  /** 每個時間點只輪一次，不管窗口在不在跑都記上 */
  async function warmDue(state, marks, nowMs) {
    for (const { target, slot } of dueTargets(state, marks, nowMs)) {
      const idle = warmup.windowIdle(state.accounts.find((a) => a.provider === target.provider), target.windowId, nowMs)
      if (idle === null) continue // 這輪讀不到額度：下一個 tick 再試，還在寬限時間內
      marks.warm[target.key] = warmup.slotKey(slot)
      if (!idle) continue
      try {
        await (target.pool ? warmup.warmAgy(target.pool) : warmup.warm(target.key, warmDeps))
        console.log(`[quota-watch] warmed ${target.key}`)
      } catch (error) {
        console.warn(`[quota-watch] warm ${target.key} failed: ${error?.code || error?.message || 'WARM_FAILED'}`)
      }
    }
  }

  async function tick() {
    const nowMs = now()
    let state = await usage.load()
    const marks = await readMarks()
    const before = JSON.stringify(marks)
    // 到了還沒輪過的預熱時間點：要剛讀的額度才判斷得了窗口在不在跑
    const wantsWarm = dueTargets(state, marks, nowMs).length > 0
    if (wantsWarm || !(nowMs - (state.lastSyncedAt || 0) < SYNC_EVERY_MS)) state = await usage.sync()
    if (state.settings?.alerts?.resetReminder !== false) {
      const due = dueReminders(state.accounts, marks.alerts, nowMs)
      marks.alerts = due.marks
      for (const alert of due.alerts) notify(alert.title, alert.body)
    }
    await warmDue(state, marks, nowMs)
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
