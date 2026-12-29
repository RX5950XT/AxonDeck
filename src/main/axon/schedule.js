'use strict'

/**
 * 排程：到時間提醒使用者，或讓 Axon 自己做一件事。時間都是這台電腦的當地時間。
 * 先存好「下一次」才動手，程式中途被關掉也不會重做；AxonDeck 沒開而錯過的，開起來補一次。
 */

const crypto = require('crypto')
const { fail } = require('../user-error')

const DAY = 24 * 60 * 60 * 1000
const MINUTE = 60 * 1000
const MAX_ROWS = 50
const MAX_TEXT = 2000
/** 一直自己做事會一直花錢，間隔不能太短 */
const MIN_TASK_MINUTES = 15
/** 計時器最多睡這麼久就看一次：電腦睡著時它不會走 */
const NAP_MS = 10 * MINUTE
/** 晚這麼久以上才算「錯過」 */
const LATE_MS = 2 * MINUTE
const REPEATS = ['once', 'minutes', 'daily', 'weekly', 'monthly', 'yearly']
const WEEK = ['一', '二', '三', '四', '五', '六', '日']
const AT_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/
const FIELDS = ['kind', 'text', 'at', 'in_minutes', 'repeat', 'every', 'days', 'until']

/** `YYYY-MM-DD HH:mm` → [年, 月(0 起), 日, 時, 分]；沒有這一天就回 null */
function parseAt(raw) {
  const [year, month, ...rest] = (String(raw || '').match(AT_RE) || []).slice(1).map(Number)
  if (!year) return null
  const parts = [year, month - 1, ...rest]
  const date = new Date(...parts)
  return date.getMonth() === parts[1] && date.getDate() === parts[2] && date.getHours() === parts[3] ? parts : null
}

/** 毫秒 → `YYYY-MM-DD HH:mm`（當地時間） */
function formatAt(time) {
  const date = new Date(time)
  const two = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
}

const weekdayOf = (date) => date.getDay() || 7

/** 一次一個候選時間，由早到晚；從 `after` 附近開始，不必從頭數 */
function* candidates({ at, repeat, every, days }, after) {
  const [year, month, day, hour, minute] = parseAt(at)
  const start = new Date(year, month, day, hour, minute)
  const passed = Math.max(0, after - start.getTime())
  if (repeat === 'once') { yield start.getTime(); return }
  if (repeat === 'minutes') {
    const step = every * MINUTE
    yield start.getTime() + (after < start.getTime() ? 0 : (Math.floor(passed / step) + 1) * step)
    return
  }
  if (repeat === 'daily' || repeat === 'weekly') {
    const picked = days.length ? days : [weekdayOf(start)]
    for (let i = Math.max(0, Math.floor(passed / DAY) - 1); ; i += 1) {
      const date = new Date(year, month, day + i, hour, minute)
      const hit = repeat === 'daily'
        ? i % every === 0
        : Math.floor((i + weekdayOf(start) - 1) / 7) % every === 0 && picked.includes(weekdayOf(date))
      if (hit) yield date.getTime()
    }
  }
  const step = repeat === 'yearly' ? every * 12 : every
  for (let i = Math.max(0, Math.floor(passed / (31 * DAY) / step) - 1); ; i += 1) {
    // 31 號遇到小月就用那個月的最後一天
    const last = new Date(year, month + i * step + 1, 0).getDate()
    yield new Date(year, month + i * step, Math.min(day, last), hour, minute).getTime()
  }
}

/** `after` 之後的下一次（毫秒）；沒有了回 0 */
function nextTime(row, after) {
  for (const time of candidates(row, after)) {
    if (row.until && time >= new Date(`${row.until}T00:00`).getTime() + DAY) return 0
    if (time > after) return time
  }
  return 0
}

/** 「12月26日週六 09:00」；不是今年就連年份一起說 */
const clock = (time) => new Date(time).toLocaleString('zh-TW', {
  ...(new Date(time).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false
})

/** 用白話說什麼時候：「每週一、三 09:00」 */
function describe({ at, repeat, every, days, until }) {
  const [year, month, day, hour, minute] = parseAt(at)
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  const gap = every > 1 ? every : ''
  const picked = days.length ? days : [weekdayOf(new Date(year, month, day))]
  const when = {
    once: () => clock(new Date(year, month, day, hour, minute)),
    minutes: () => (every % 60 ? `每 ${every} 分鐘` : `每 ${every / 60} 小時`),
    daily: () => `每${gap ? ` ${gap} ` : ''}天 ${time}`,
    weekly: () => `每${gap ? ` ${gap} 週的` : ''}週${picked.map((one) => WEEK[one - 1]).join('、')} ${time}`,
    monthly: () => `每${gap ? ` ${gap} 個` : ''}月 ${day} 日 ${time}`,
    yearly: () => `每${gap ? ` ${gap} ` : ''}年 ${month + 1} 月 ${day} 日 ${time}`
  }[repeat]()
  return until ? `${when}，到 ${until} 為止` : when
}

/** 模型給的欄位逐一檢查，說得出哪裡不對，它才改得對 */
function checkRow(raw, now) {
  const text = String(raw.text || '').trim()
  const repeat = raw.repeat || 'once'
  const every = Number(raw.every ?? 1)
  const days = [...new Set(Array.isArray(raw.days) ? raw.days.map(Number) : [])].sort()
  if (!['remind', 'task'].includes(raw.kind)) throw fail('BAD_SCHEDULE', 'kind 要是 remind（提醒）或 task（做事）')
  if (!text || text.length > MAX_TEXT) throw fail('BAD_SCHEDULE', `text 要寫，而且不超過 ${MAX_TEXT} 字`)
  // 「十分鐘後」由這裡算：模型想完再送來，它自己算的時間常常已經過了
  const soon = raw.in_minutes === undefined ? 0 : Number(raw.in_minutes)
  if (!Number.isFinite(soon) || soon < 0 || soon > 60 * 24 * 366 || (raw.in_minutes !== undefined && !soon)) throw fail('BAD_SCHEDULE', 'in_minutes 要是大於 0 的分鐘數，最多一年')
  const first = soon ? now + soon * MINUTE : 0
  const at = first ? formatAt(first) : raw.at
  if (!parseAt(at)) throw fail('BAD_SCHEDULE', 'at 要寫成 YYYY-MM-DD HH:mm，而且是真的有的日期')
  if (!REPEATS.includes(repeat)) throw fail('BAD_SCHEDULE', `repeat 只能是 ${REPEATS.join('、')}`)
  if (!Number.isInteger(every) || every < 1 || every > 1000) throw fail('BAD_SCHEDULE', 'every 要是 1 到 1000 的整數')
  if (repeat === 'minutes' && raw.kind === 'task' && every < MIN_TASK_MINUTES) throw fail('BAD_SCHEDULE', `自動做事最快每 ${MIN_TASK_MINUTES} 分鐘一次（每次都要花錢）`)
  if (days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) throw fail('BAD_SCHEDULE', 'days 是星期幾：1 到 7（7 是星期日）')
  if (raw.until && !parseAt(`${raw.until} 00:00`)) throw fail('BAD_SCHEDULE', 'until 要寫成 YYYY-MM-DD')
  const row = { kind: raw.kind, text, at, repeat, every, days: repeat === 'weekly' ? days : [], until: raw.until || '' }
  const next = first || nextTime(row, now)
  if (!next) throw fail('BAD_SCHEDULE', `這個時間已經過了，現在是 ${clock(now)}`)
  return { ...row, next }
}

const brief = (row) => `${row.id}：${describe(row)}，${row.kind === 'remind' ? '提醒' : '自動做'}「${row.text}」。下一次 ${clock(row.next)}`

/**
 * @param {{
 *   read: () => Promise<any[]>, write: (fn: (rows: any[]) => any[]) => Promise<any>,
 *   fire: (row: any, late: number) => void, onChange: () => void, now?: () => number
 * }} deps late＝原定時間（毫秒），準時就是 0
 */
function createSchedule({ read, write, fire, onChange, now = Date.now }) {
  let timer = null

  async function arm() {
    const rows = await read()
    clearTimeout(timer)
    timer = null
    if (!rows.length) return
    const wait = Math.min(...rows.map((row) => row.next)) - now()
    timer = setTimeout(() => { check().catch((error) => console.error('[axon] schedule:', error?.code || error)) }, Math.min(Math.max(wait, 0), NAP_MS))
    timer.unref?.()
  }

  const save = async (fn) => {
    await write(fn)
    await arm()
    onChange()
  }

  /** 到時間的都做，然後重新計時 */
  async function check() {
    const at = now()
    if (!(await read()).some((row) => row.next <= at)) { await arm(); return }
    let due = []
    // 在同一次寫入裡挑出來並排好下一次，兩個計時同時到也不會做兩遍
    await write((rows) => {
      due = rows.filter((row) => row.next <= at)
      return rows.map((row) => (row.next <= at ? { ...row, next: nextTime(row, at) } : row)).filter((row) => row.next)
    })
    await arm()
    if (due.length) onChange()
    for (const row of due) {
      const late = at - row.next > LATE_MS
      // 每幾分鐘一次的錯過就算了，下一次很快就到
      if (!late || row.repeat !== 'minutes') fire(row, late ? row.next : 0)
    }
  }

  async function find(id) {
    const row = (await read()).find((one) => one.id === id)
    if (!row) throw fail('NO_SCHEDULE', `沒有編號「${id}」的排程，先用 action=list 看有哪些`)
    return row
  }

  const cancel = async (id) => {
    const row = await find(id)
    await save((rows) => rows.filter((one) => one.id !== id))
    return row
  }

  /** 工具 `schedule` 的四個動作，回一段給模型看的話 */
  const ACTIONS = {
    add: async (threadId, args) => {
      if ((await read()).length >= MAX_ROWS) throw fail('TOO_MANY', `最多 ${MAX_ROWS} 個排程，先取消用不到的`)
      const row = { id: crypto.randomUUID().slice(0, 6), threadId, ...checkRow(args, now()) }
      await save((rows) => [...rows, row])
      return `排好了。${brief(row)}${args.in_minutes ? `（就是從現在起 ${args.in_minutes} 分鐘後，準到秒，不用再改）` : ''}`
    },
    list: async () => (await read()).map(brief).join('\n') || '現在沒有排程',
    change: async (_threadId, args) => {
      const old = await find(args.id)
      const given = Object.fromEntries(FIELDS.filter((name) => args[name] !== undefined).map((name) => [name, args[name]]))
      const row = { ...old, ...checkRow({ ...old, ...given }, now()) }
      await save((rows) => rows.map((one) => (one.id === row.id ? row : one)))
      return `改好了。${brief(row)}`
    },
    cancel: async (_threadId, args) => `取消了：${brief(await cancel(args.id))}`
  }

  async function apply(threadId, args) {
    if (!Object.hasOwn(ACTIONS, args.action)) throw fail('BAD_SCHEDULE', 'action 要是 add、list、change 或 cancel')
    return ACTIONS[args.action](threadId, args)
  }

  /** 畫面上的清單：快到的排前面 */
  const list = async () => (await read()).map((row) => ({ id: row.id, threadId: row.threadId, kind: row.kind, text: row.text, when: describe(row), next: clock(row.next), at: row.next })).sort((a, b) => a.at - b.at)

  return { apply, cancel, check, list, stop: () => clearTimeout(timer) }
}

module.exports = { createSchedule, describe, nextTime, checkRow, clock }
