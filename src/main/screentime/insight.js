'use strict'

/**
 * 使用時長頁的資料：任意一段日期的總計、每段時間各分類多久、星期×小時、最常使用、一年的每日總量。
 * 一次查完整頁要的，renderer 切圖不用再跑回來。應用與網站的表不同，差別收在 `SOURCES`。
 *
 * Axon 查「今天用了多久」走 `stats.js` 的 queryStats，兩邊互不影響。
 */

const { pad, friendlyName } = require('./util')

const LIST_LIMIT = 80
const LANES = 10
const DAY_MS = 86400_000
const YEAR_DAYS = 371

const SOURCES = Object.freeze({
  app: {
    hours: 'HoursLogModels l JOIN AppModels x ON x.ID = l.AppModelID', hourCol: 'l.DataTime', hourSum: 'l.Time',
    days: 'DailyLogModels l JOIN AppModels x ON x.ID = l.AppModelID', dayCol: 'l.Date', daySum: 'l.Time',
    names: "x.Name AS name, x.Alias AS alias, x.Description AS description, '' AS domain", categories: 'CategoryModels'
  },
  web: {
    hours: 'WebBrowseLogModels l JOIN WebSiteModels x ON x.ID = l.SiteId', hourCol: 'l.LogTime', hourSum: 'l.Duration',
    days: 'WebBrowseLogModels l JOIN WebSiteModels x ON x.ID = l.SiteId', dayCol: 'l.LogTime', daySum: 'l.Duration',
    names: "x.Title AS name, x.Alias AS alias, '' AS description, x.Domain AS domain", categories: 'WebSiteCategoryModels'
  }
})

/** @param {string} day `YYYY-MM-DD` */
function parseDay(day) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** @param {Date} date */
function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function addDays(day, count) {
  const date = parseDay(day)
  return dayKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() + count))
}

function countDays(from, to) {
  return Math.round((parseDay(to).getTime() - parseDay(from).getTime()) / DAY_MS) + 1
}

/** 一格多寬：一天看小時、兩個月內看天、半年內看週，再長看月 */
function bucketOf(days) {
  if (days === 1) return 'hour'
  if (days <= 62) return 'day'
  return days <= 184 ? 'week' : 'month'
}

/** 這一天屬於哪一格（格子的第一天） */
function slotOf(day, bucket) {
  if (bucket === 'month') return `${day.slice(0, 7)}-01`
  if (bucket === 'week') return addDays(day, -((parseDay(day).getDay() + 6) % 7))
  return day
}

function slotKeys(from, to, bucket) {
  if (bucket === 'hour') return Array.from({ length: 24 }, (_, i) => `${from} ${pad(i)}`)
  const keys = []
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const key = slotOf(day, bucket)
    if (keys[keys.length - 1] !== key) keys.push(key)
  }
  return keys
}

/** 每格各分類幾秒：`[{ key, mix: [[分類 id, 秒], …] }]` */
function buildSeries(rows, keys, bucket) {
  const slots = new Map(keys.map((key) => [key, new Map()]))
  for (const row of rows) {
    const mix = slots.get(bucket === 'hour' ? row.t : slotOf(row.t, bucket))
    mix?.set(row.cat, (mix.get(row.cat) || 0) + row.time)
  }
  return keys.map((key) => ({ key, mix: [...slots.get(key)] }))
}

/** 星期日 0 點起 168 格 */
function weekHours(rows) {
  const hours = new Array(168).fill(0)
  for (const row of rows) hours[parseDay(row.t.slice(0, 10)).getDay() * 24 + Number(row.t.slice(11, 13))] += row.time
  return hours
}

/** 用最久的幾個，各在 24 小時裡用了多久 */
function buildLanes(db, src, span, list) {
  const ids = list.slice(0, LANES).map((row) => row.id)
  if (!ids.length) return []
  const rows = db.prepare(`
    SELECT x.ID AS id, CAST(substr(${src.hourCol}, 12, 2) AS INTEGER) AS hour, SUM(${src.hourSum}) AS time
    FROM ${src.hours}
    WHERE ${src.hourCol} >= ? AND ${src.hourCol} <= ? AND x.ID IN (${ids.map(() => '?').join(',')})
    GROUP BY 1, 2
  `).all(...span, ...ids)
  return ids.map((id) => {
    const hours = new Array(24).fill(0)
    for (const row of rows) if (row.id === id) hours[row.hour] = row.time
    return { id, hours }
  })
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ kind: 'app'|'web', from: string, to: string }} q 日期 `YYYY-MM-DD`，含頭尾；呼叫端已驗過
 */
function queryInsight(db, { kind, from, to }) {
  const src = SOURCES[kind] || SOURCES.app
  const days = countDays(from, to)
  const bucket = bucketOf(days)
  const span = [`${from} 00:00:00`, `${to} 23:59:59`]
  const inSpan = (col) => `${col} >= ? AND ${col} <= ? AND x.ID != 0`
  const cat = 'COALESCE(x.CategoryID, 0)'

  const byDay = db.prepare(`
    SELECT substr(${src.dayCol}, 1, 10) AS t, ${cat} AS cat, SUM(${src.daySum}) AS time
    FROM ${src.days} WHERE ${inSpan(src.dayCol)} GROUP BY 1, 2
  `).all(...span)
  const byHour = db.prepare(`
    SELECT substr(${src.hourCol}, 1, 13) AS t, ${cat} AS cat, SUM(${src.hourSum}) AS time
    FROM ${src.hours} WHERE ${inSpan(src.hourCol)} GROUP BY 1, 2
  `).all(...span)
  const list = db.prepare(`
    SELECT x.ID AS id, ${src.names}, ${cat} AS cat, SUM(${src.daySum}) AS time
    FROM ${src.days} WHERE ${inSpan(src.dayCol)} GROUP BY x.ID ORDER BY time DESC LIMIT ${LIST_LIMIT}
  `).all(...span)
  // 有上限的清單不能拿來算總數
  const count = db.prepare(`
    SELECT COUNT(DISTINCT x.ID) AS n FROM ${src.days} WHERE ${inSpan(src.dayCol)}
  `).get(...span).n
  const before = db.prepare(`
    SELECT COALESCE(SUM(${src.daySum}), 0) AS time FROM ${src.days} WHERE ${inSpan(src.dayCol)}
  `).get(`${addDays(from, -days)} 00:00:00`, `${addDays(from, -1)} 23:59:59`).time
  const today = dayKey(new Date())
  const year = db.prepare(`
    SELECT substr(${src.dayCol}, 1, 10) AS t, SUM(${src.daySum}) AS time
    FROM ${src.days} WHERE ${inSpan(src.dayCol)} GROUP BY 1 ORDER BY 1
  `).all(`${addDays(today, -YEAR_DAYS)} 00:00:00`, `${today} 23:59:59`)

  const totals = new Map()
  for (const row of byDay) totals.set(row.cat, (totals.get(row.cat) || 0) + row.time)
  const names = new Map(db.prepare(`SELECT ID AS id, Name AS name FROM ${src.categories}`).all().map((row) => [row.id, row.name]))
  return {
    kind, from, to, days, bucket, before, count,
    total: [...totals.values()].reduce((sum, time) => sum + time, 0),
    activeDays: new Set(byDay.map((row) => row.t)).size,
    categories: [...totals].map(([id, time]) => ({ id, name: names.get(id) || '未分類', time })).sort((a, b) => b.time - a.time),
    series: buildSeries(bucket === 'hour' ? byHour : byDay, slotKeys(from, to, bucket), bucket),
    hours: weekHours(byHour),
    lanes: buildLanes(db, src, span, list),
    list: list.map((row) => ({ id: row.id, cat: row.cat, time: row.time, name: friendlyName(row), detail: row.domain || row.name || '' })),
    year: year.map((row) => [row.t, row.time])
  }
}

/** 日期格式對、真的有這一天、前後順序對、不超過十年 */
function cleanRange(q) {
  const real = (day) => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && dayKey(parseDay(day)) === day
  if (!real(q?.from) || !real(q?.to) || q.from > q.to || countDays(q.from, q.to) > 3700) return null
  return { from: q.from, to: q.to }
}

module.exports = { queryInsight, cleanRange }
