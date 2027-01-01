'use strict'

/**
 * 用量統計：在假家目錄裡亂演各家 CLI 怎麼寫、複製、搬移、壓縮、刪除自己的紀錄，
 * 中間隨便同步幾次，最後每一筆都要「剛好算一次」。金額與時間軸也驗加總對得起來。
 * 用法：node scripts/test-usage.js（要先有 axondeck-probe：npm run build:probe）
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { fc, property, run } = require('./lib/property')
const { tempDir, removeTree } = require('./lib/test-temp')
const pricing = require('../src/main/codeusage/pricing')
const codeusage = require('../src/main/codeusage')
const { readOpencode } = require('../src/main/codeusage/db-sources')
const noProbe = require('../src/main/native-probe').resolveProbeExe() ? '' : '沒有 axondeck-probe'

const HOUR = 3600_000
const near = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] || 0), 0)

// ===== 各家 CLI 的寫檔方式 =====
const TOKENS = fc.nat({ max: 1_000_000 })
const USAGE = fc.record({ input: TOKENS, output: fc.integer({ min: 1, max: 1_000_000 }), cacheRead: TOKENS, cacheWrite: TOKENS })
const KEYS = ['input', 'output', 'cacheRead', 'cacheWrite']
const json = (value) => `${JSON.stringify(value)}\n`

/** 假家目錄＋一本自己記的帳：`count()` 記下「這筆真的用掉了」 */
function makeWorld() {
  const root = tempDir('usage-')
  const home = path.join(root, 'home')
  const totals = { claude: [], codex: [], grok: [] }
  // OpenCode 直接看系統的家目錄：不換掉就會讀到這台真的資料庫（又慢又不該碰）
  process.env.HOME = process.env.USERPROFILE = home
  let serial = 0
  let now = Date.now() - 60 * 24 * HOUR
  return {
    root,
    home,
    totals,
    count: (provider, usage) => totals[provider].push(usage),
    id: () => `id-${(serial += 1)}`,
    tick: () => (now += 3 * 60_000),
    uuid: (ms) => `${ms.toString(16).padStart(12, '0').replace(/^(.{8})/, '$1-')}-7000-8000-${String(serial += 1).padStart(12, '0')}`,
    write(file, text) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, text)
    },
    async sync() {
      // 每次都當成剛開 App：只有落盤的東西留得下來
      delete require.cache[require.resolve('../src/main/codeusage')]
      const fresh = require('../src/main/codeusage')
      fresh.configure({ userDataPath: root, homeDir: home })
      await fresh.sync()
      return JSON.parse(fs.readFileSync(path.join(root, 'code-usage.json'), 'utf8')).buckets
    }
  }
}

const claudeLine = (world, usage) => json({
  type: 'assistant', timestamp: new Date(world.tick()).toISOString(),
  message: {
    id: world.id(), model: 'claude-opus-5',
    usage: { input_tokens: usage.input, output_tokens: usage.output, cache_read_input_tokens: usage.cacheRead, cache_creation_input_tokens: usage.cacheWrite }
  }
})
const codexTurn = (world) => json({ type: 'turn_context', payload: { turn_id: world.uuid(world.tick()), model: 'gpt-5.6-sol' } })
/** Codex 的 input 含快取；同時寫這一輪（last）跟累計（total） */
const codexTokens = (world, usage, total) => json({
  type: 'event_msg', timestamp: new Date(world.tick()).toISOString(),
  payload: {
    type: 'token_count',
    info: {
      last_token_usage: { input_tokens: usage.input + usage.cacheRead, cached_input_tokens: usage.cacheRead, cache_write_input_tokens: usage.cacheWrite, output_tokens: usage.output },
      total_token_usage: { total_tokens: total }
    }
  }
})
const grokUpdate = (world, update) => json({ timestamp: Math.floor(world.tick() / 1000), params: { update } })
/** Grok 整輪總量寫一次，再照模型拆一次 */
const grokTurn = (world, usage) => {
  const part = { inputTokens: usage.input + usage.cacheRead, cachedReadTokens: usage.cacheRead, cacheCreationTokens: usage.cacheWrite, outputTokens: usage.output }
  return grokUpdate(world, { sessionUpdate: 'turn_completed', prompt_id: world.id(), usage: { ...part, modelCalls: 1, modelUsage: { 'grok-4.7-build': part } } })
}

const session = (world, provider, file) => ({ provider, file, text: '', last: '', pending: '', total: 0, closed: false, name: path.basename(file) })
function append(world, s, text) {
  world.write(s.file, text)
  s.text += text
}
function open(world, provider, usage) {
  const name = world.uuid(world.tick())
  const file = {
    claude: path.join(world.home, '.claude', 'projects', 'p', `${name}.jsonl`),
    codex: path.join(world.home, '.codex', 'sessions', '2026', `rollout-${name}.jsonl`),
    grok: path.join(world.home, '.grok', 'sessions', 'cwd', name, 'updates.jsonl')
  }[provider]
  const s = session(world, provider, file)
  if (provider === 'codex') append(world, s, json({ type: 'session_meta', payload: { id: name } }) + codexTurn(world))
  say(world, s, usage)
  return s
}
function say(world, s, usage, half = false) {
  if (s.provider === 'codex') s.total += usage.input + usage.cacheRead + usage.output
  const line = s.provider === 'claude' ? claudeLine(world, usage) : s.provider === 'codex' ? codexTokens(world, usage, s.total) : grokTurn(world, usage)
  world.count(s.provider, usage)
  s.last = line
  // 寫到一半就被同步看到：剩下的下一次動這個檔之前才補上
  const cut = half ? Math.floor(line.length / 2) : line.length
  append(world, s, line.slice(0, cut))
  s.pending = line.slice(cut)
}
/** 接續舊對話：舊紀錄整段抄進新檔，再講一句新的 */
function fork(world, parent, usage) {
  if (parent.provider === 'grok') return open(world, 'grok', usage)
  const child = session(world, parent.provider, path.join(path.dirname(parent.file), `${parent.provider === 'codex' ? 'rollout-' : ''}${world.uuid(world.tick())}.jsonl`))
  if (parent.provider === 'codex') {
    const own = json({ type: 'session_meta', payload: { id: world.uuid(world.tick()), forked_from_id: 'parent' } })
    append(world, child, own + parent.text.replace(/^.*"session_meta".*\n/gm, '') + codexTurn(world))
    child.total = parent.total
  } else append(world, child, parent.text)
  say(world, child, usage)
  return child
}
/** Grok 一輪裡開子代理：這一輪結束前跑完的已經含在母的數字裡，沒跑完的要另外算 */
function delegate(world, s, usage, finished) {
  const child = world.uuid(world.tick())
  const childUsage = { ...usage, output: 7 }
  const dir = path.join(path.dirname(path.dirname(s.file)), child)
  world.write(path.join(dir, 'prompt_context.json'), JSON.stringify({ audience: 'subagent' }))
  world.write(path.join(dir, 'updates.jsonl'), grokTurn(world, childUsage))
  append(world, s, grokUpdate(world, { sessionUpdate: 'subagent_spawned', child_session_id: child }))
  if (finished) append(world, s, grokUpdate(world, { sessionUpdate: 'subagent_finished', child_session_id: child }))
  else world.count('grok', childUsage)
  say(world, s, usage)
}
function put(world, s, how) {
  if (s.provider !== 'codex') return
  const target = path.join(world.home, '.codex', 'archived_sessions', s.name)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (how === 'zst') fs.writeFileSync(`${target}.zst`, zlib.zstdCompressSync(Buffer.from(s.text)))
  else fs.copyFileSync(s.file, target)
  fs.unlinkSync(s.file)
  s.file = how === 'zst' ? `${target}.zst` : target
  s.closed = true
}

const DO = fc.constantFrom('say', 'say', 'open', 'repeat', 'half', 'fork', 'fork', 'delegate', 'delegate-done', 'archive', 'zst', 'delete', 'sync', 'sync', 'rescan')
property('用量：不管紀錄怎麼接續、重寫、搬走、壓縮、刪掉，中間同步幾次，每一筆都剛好算一次', [
  fc.array(fc.record({ do: DO, pick: fc.nat(), provider: fc.constantFrom('claude', 'codex', 'grok'), usage: USAGE }), { minLength: 3, maxLength: 20 })
], async (steps) => {
  const world = makeWorld()
  const sessions = ['claude', 'codex', 'grok'].map((provider) => open(world, provider, { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }))
  const settle = (s) => { if (s.pending) append(world, s, s.pending); s.pending = '' }
  for (const { do: what, pick, provider, usage } of steps) {
    const mine = sessions.filter((s) => s.provider === provider && !s.closed)
    const s = mine[pick % (mine.length || 1)]
    if (what === 'sync') await world.sync()
    else if (what === 'rescan') {
      const file = path.join(world.root, 'code-usage.json')
      if (fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), rulesVersion: 0 }))
      await world.sync()
    } else if (what === 'open' || !s) sessions.push(open(world, provider, usage))
    else {
      settle(s)
      if (what === 'say' || what === 'half') say(world, s, usage, what === 'half')
      else if (what === 'repeat') append(world, s, s.last)
      else if (what === 'fork') sessions.push(fork(world, s, usage))
      else if (what.startsWith('delegate')) provider === 'grok' ? delegate(world, s, usage, what === 'delegate-done') : say(world, s, usage)
      else if (what === 'delete' && provider !== 'grok') {
        // 工具只刪很久以前的檔，那時早就同步過了
        await world.sync()
        fs.unlinkSync(s.file)
        s.closed = true
      } else put(world, s, what)
    }
  }
  sessions.filter((s) => !s.closed).forEach(settle)
  await world.sync()
  const buckets = await world.sync()
  for (const [provider, used] of Object.entries(world.totals)) {
    const rows = buckets.filter((row) => row.provider === provider)
    assert.deepEqual(KEYS.map((key) => sum(rows, key)), KEYS.map((key) => sum(used, key)), provider)
    assert.equal(sum(rows, 'requests'), used.length)
    assert.ok(rows.every((row) => row.model !== 'unknown'), `${provider} 有用量掉了模型名`)
  }
  removeTree(world.root)
}, { runs: 40, skip: noProbe })

property('OpenCode：還在跑的那則之前都算、之後先不算；放了一天沒寫完的不會卡住後面', [
  fc.array(fc.record({ state: fc.constantFrom('done', 'done', 'running', 'abandoned'), usage: USAGE }), { maxLength: 12 })
], (rows) => {
  const { DatabaseSync } = require('node:sqlite')
  const file = path.join(tempDir('opencode-'), 'opencode.db')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE message (id TEXT, time_created INTEGER, data TEXT)')
  // 放棄的都是很久以前的，排在前面
  const ordered = [...rows.filter((r) => r.state === 'abandoned'), ...rows.filter((r) => r.state !== 'abandoned')]
  const now = Date.now()
  ordered.forEach(({ state, usage }, i) => {
    const ts = (state === 'abandoned' ? now - 72 * HOUR : now - HOUR) + i
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run(`m${i}`, ts, JSON.stringify({
      role: 'assistant', modelID: 'model-x', cost: 1, time: state === 'done' ? { completed: ts } : {},
      tokens: { input: usage.input, output: usage.output, cache: { read: usage.cacheRead, write: usage.cacheWrite } }
    }))
  })
  db.close()
  const stop = ordered.findIndex((r) => r.state === 'running')
  const expected = (stop < 0 ? ordered : ordered.slice(0, stop)).map((r) => r.usage)
  assert.deepEqual(readOpencode(0, file).map((e) => Object.fromEntries(KEYS.map((k) => [k, e[k]]))), expected.map((u) => ({ ...u })))
}, { runs: 50 })

// ===== 模型名與金額 =====
const BASE = fc.constantFrom('claude-opus-4-6', 'claude-haiku-4-5', 'claude-3-7-sonnet', 'gpt-5.6-sol', 'grok-4.7', 'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'kimi-k3', 'o1')
const MODEL = fc.tuple(BASE, fc.constantFrom('', '-high', '-low', '-thinking', '-latest', '-preview', '-build')).map((p) => p.join(''))
const PROTO = fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty')
const ANY_ID = fc.oneof(MODEL, PROTO, fc.string())
const norm = pricing.normalizeModel

property('模型名：大小寫、供應商前綴、日期後綴都不影響；整理兩次跟一次一樣；查不到單價就是 null', [MODEL, ANY_ID], (model, id) => {
  const name = norm(model)
  assert.deepEqual([norm(model.toUpperCase()), norm(`openrouter/x/${model}`), norm(`${model}-20260101`)], [name, name, name])
  assert.equal(typeof norm(id), 'string')
  assert.equal(norm(norm(id)), norm(id))
  const price = pricing.priceFor(norm(id))
  assert.ok(price === null || (Number.isFinite(price.input) && Number.isFinite(price.output)))
}, { runs: 1000 })

const NUM = fc.double({ min: 0, max: 1000, noNaN: true })
const BASE_PRICE = fc.record({ input: NUM, output: NUM, cacheRead: NUM, cacheWrite: NUM, cacheWrite1h: NUM }, { requiredKeys: ['input', 'output'] })
const PRICE = fc.tuple(BASE_PRICE, fc.option(BASE_PRICE, { nil: undefined })).map(([p, longContext]) => (longContext ? { ...p, longContext } : p))
property('花費：拆帳加起來等於總額，兩筆分開算等於合起來算，沒有單價就說不知道（不是免費）', [USAGE, USAGE, TOKENS, PRICE, fc.boolean()], (a, b, cacheWrite1h, price, longContext) => {
  const one = { ...a, cacheWrite1h, longContext }
  const cost = pricing.costOf(one, price)
  const parts = pricing.costParts(one, price)
  assert.ok(Number.isFinite(cost) && cost >= 0)
  assert.ok(near(cost, parts.input + parts.output + parts.cacheRead + parts.cacheWrite))
  const both = { ...Object.fromEntries(KEYS.map((k) => [k, a[k] + b[k]])), cacheWrite1h, longContext }
  assert.ok(near(pricing.costOf(both, price), cost + pricing.costOf({ ...b, longContext }, price)))
  assert.equal(pricing.costOf(one, null), null)
})

property('自訂單價是任意東西：只留合法數字，最多 200 筆', fc.oneof(
  fc.anything(),
  fc.dictionary(ANY_ID, fc.oneof(BASE_PRICE, fc.anything()), { maxKeys: 30 }).map((o) => JSON.parse(JSON.stringify(o)))
), (raw) => {
  const out = pricing.sanitizeCustomPrices(raw)
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.ok(Object.keys(out).length <= 200)
  for (const [key, price] of Object.entries(out)) {
    assert.equal(norm(key), key)
    assert.ok(Object.values(price).every((n) => Number.isFinite(n) && n >= 0))
  }
}, { runs: 500 })

// ===== 桶子與時間軸 =====
const EVENT = fc.record({ ago: fc.nat({ max: 24 * 20 }), model: MODEL, usage: USAGE, costUsd: fc.option(fc.double({ min: 0.01, max: 9, noNaN: true })) })
property('時間軸：存檔再讀回來不變，每一格加起來等於全部用量，時間連續不漏格', [fc.array(EVENT, { minLength: 1, maxLength: 30 }), fc.constantFrom('hour', 'h6', 'day', 'week')], (events, step) => {
  const now = Date.now()
  const from = now - 24 * 21 * HOUR
  const buckets = new Map()
  for (const { ago, model, usage, costUsd } of events) codeusage.addEvent(buckets, 'claude', { ...usage, ts: now - ago * HOUR, model, requests: 1, costUsd })
  const loaded = codeusage.loadBuckets(JSON.parse(JSON.stringify([...buckets.values()])))
  assert.deepEqual([...loaded], [...buckets])
  const rows = [...loaded.values()].map((row) => codeusage.withCost(row, {}))
  const series = codeusage.fillSeries(rows, from, now, step)
  assert.ok(series.every((cell, i) => i === 0 || cell.ts > series[i - 1].ts))
  // 格數有上限：太舊的那段本來就不畫
  const drawn = rows.filter((row) => row.ts >= series[0].ts)
  for (const key of ['requests', ...KEYS]) assert.equal(sum(series, key), sum(drawn, key), key)
  assert.ok(near(sum(series, 'costUsd'), sum(drawn, 'costUsd')))
}, { runs: 200 })

const DAY = fc.oneof(fc.date({ min: new Date(2026, 0, 1), max: new Date(2026, 11, 30), noInvalidDate: true }).map((d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')), fc.constant('2026-02-30'), fc.string(), fc.anything())
property('自訂日期：亂填一律退回 7 天；填對就從當天零點開始，到迄日那天結束', [DAY, DAY], (from, to) => {
  const range = codeusage.resolveRange({ range: 'custom', from, to })
  assert.ok(range.from < range.to && range.to <= Date.now())
  if (range.rangeKey !== 'custom') return void assert.equal(range.rangeKey, '7d')
  const start = new Date(range.from)
  assert.deepEqual([start.getHours(), start.getMinutes(), start.getDate()], [0, 0, Number(from.slice(8))])
  assert.ok(from <= to)
}, { runs: 500 })

run()
