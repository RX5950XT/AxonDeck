#!/usr/bin/env node
/**
 * AxonDeck — 五家 CLI token 用量統計的純邏輯回歸（node 直跑，不需 electron）
 *
 * fixture 都照本機真實記錄的形狀寫。三個最容易算錯的地方各有一條：
 *   - Claude 串流會把同一則 assistant 訊息寫好幾行 → 要靠 message.id 去重
 *   - Codex 的 token_count 同時有累計（total）與單輪（last）→ 只能加 last
 *   - 三家的 input 有沒有含 cache 不一樣 → Claude 沒含、Codex 與 Grok 有含
 */

'use strict'

const path = require('path')
const { tempDir, removeTree } = require('./lib/test-temp')
const fs = require('fs')

const ROOT = path.join(__dirname, '..')
const pricing = require(path.join(ROOT, 'src/main/codeusage/pricing.js'))
const scan = require(path.join(ROOT, 'src/main/codeusage/scan.js'))
const codeusage = require(path.join(ROOT, 'src/main/codeusage/index.js'))

/**
 * 用量解析只有 Rust 版（native/axondeck-probe/src/usage.rs）：一行寫進暫存檔，叫 `axondeck-probe usage-scan` 解，
 * 跨行狀態原地更新——跟以前 JS 的 `parse*Line(line, state)` 同一個用法。
 */
const PROBE = require(path.join(ROOT, 'src/main/native-probe.js')).resolveProbeExe()
if (!PROBE) {
  console.log('FAIL 找不到 axondeck-probe：先跑 npm run build:probe（Mac／Linux 用 build:probe:mac）')
  process.exit(1)
}
const parseDir = tempDir('usage-parse-')
const nativeParse = (parser) => (line, state) => {
  const file = path.join(parseDir, 'line.jsonl')
  fs.writeFileSync(file, `${line}\n`)
  const res = require('child_process').spawnSync(PROBE, ['usage-scan', parser], {
    input: JSON.stringify([{ file, offset: 0, state }]), encoding: 'utf8', windowsHide: true
  })
  if (res.status !== 0) throw new Error(`usage-scan ${parser} exit ${res.status}: ${res.stderr}`)
  const [out] = JSON.parse(res.stdout)
  Object.assign(state, out.state)
  return out.events
}
const parsers = {
  newState: () => ({ seen: [], model: '', replay: false, isFork: false, sessionStartMs: 0, lastTotalTokens: 0, subagents: [], countChildren: [] }),
  parseClaudeLine: nativeParse('claude'),
  parseCodexLine: nativeParse('codex'),
  parseGrokLine: nativeParse('grok')
}

let passed = 0
let failed = 0
function ok(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const HOUR = 3600_000

// ===== 模型正規化與單價 =====
console.log('\n[A] 模型正規化與單價')
{
  ok('供應商前綴剝掉', pricing.normalizeModel('anthropic/claude-opus-5') === 'claude-opus-5')
  ok('日期後綴剝掉', pricing.normalizeModel('claude-sonnet-5-20260101') === 'claude-sonnet-5')
  ok('大小寫收斂', pricing.normalizeModel('Claude-Opus-5') === 'claude-opus-5')
  ok('-latest 剝掉', pricing.normalizeModel('gpt-5.6-sol-latest') === 'gpt-5.6-sol')
  ok('別名合併（Grok 端點名）', pricing.normalizeModel('grok-4.6-build') === 'grok-4.6')
  ok('多層前綴只取最後一段', pricing.normalizeModel('openrouter/anthropic/claude-opus-5') === 'claude-opus-5')
  ok('Gemini 4 檔位收回本體（xhigh／tiered-high／sonar）', ['gemini-4-neon-xhigh', 'gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen-sonar']
    .map(pricing.normalizeModel).join() === 'gemini-4-neon,gemini-4-hydrogen,gemini-4-hydrogen')
  ok('Flash-Lite 仍是另一顆', pricing.normalizeModel('gemini-3.5-flash-lite') === 'gemini-3.5-flash-lite')
  // Claude Code 實際寫 `claude-haiku-4-5-20251001`，公開報價寫 `claude-haiku-4.5`
  ok('大版本-小版本收斂成小數點', pricing.normalizeModel('claude-haiku-4-5-20251001') === 'claude-haiku-4.5')
  ok('收斂後對得到內建單價', pricing.priceFor(pricing.normalizeModel('claude-haiku-4-5'))?.input === 1)
  ok('單一版號不受影響', pricing.normalizeModel('claude-opus-5') === 'claude-opus-5')
  // AGY 型錄的 Gemini 是同一顆模型的不同思考檔位，價錢一樣要合起來
  ok('Gemini 思考檔位合併', pricing.normalizeModel('gemini-3.7-flash-high') === 'gemini-3.7-flash')
  ok('Gemini extra-low 也合併', pricing.normalizeModel('gemini-3.7-flash-extra-low') === 'gemini-3.7-flash')
  ok('非 Gemini 不套檔位規則', pricing.normalizeModel('some-model-high') === 'some-model-high')
  ok('AGY 的 Claude 5.5 檔位合併回本體', pricing.normalizeModel('claude-opus-5-5-high') === 'claude-opus-5.5')
  // Flash-Lite 是另一顆模型（價格只有 Flash 的三分之一），剝掉 lite 會算成貴的那顆
  ok('Flash-Lite 不可以被當成檔位剝掉',
    pricing.normalizeModel('gemini-3.1-flash-lite') === 'gemini-3.1-flash-lite')
  ok('Flash-Lite 有自己的單價',
    pricing.priceFor('gemini-3.1-flash-lite')?.input === 0.25)
  ok('thinking 檔位合併回本體',
    pricing.normalizeModel('claude-opus-4-6-thinking') === 'claude-opus-4.6')
  ok('thinking 合併後對得到單價',
    pricing.priceFor(pricing.normalizeModel('claude-opus-4-6-thinking'))?.output === 25)
  ok('空值回 unknown', pricing.normalizeModel('') === 'unknown')
  ok('非字串回 unknown', pricing.normalizeModel(null) === 'unknown')

  // 不是模型名的 id（實測有代理往 Claude Code 的記錄寫 `model: "m"`）
  ok('一個字元的假 id 認得出來', pricing.isJunkModel('m'))
  ok('兩個字元的假 id 也認得出來', pricing.isJunkModel('x1'))
  ok('unknown 不算假 id（真的有用量，丟掉等於少算）', !pricing.isJunkModel('unknown'))
  ok('真的模型名不會被誤判', !pricing.isJunkModel('claude-opus-5') && !pricing.isJunkModel('glm-5.3'))
  // 同一顆模型從三個來源進來要合成同一個 key
  const same = new Set([
    pricing.normalizeModel('claude-opus-5'),
    pricing.normalizeModel('anthropic/claude-opus-5'),
    pricing.normalizeModel('Claude-Opus-5-20260214')
  ])
  ok('跨來源同一顆模型合併成一個 key', same.size === 1, [...same].join(','))

  const opus = pricing.priceFor('claude-opus-5')
  ok('內建單價讀得到', opus?.input === 5 && opus?.output === 25)
  ok('沒查證過的模型回 null（不是 0）', pricing.priceFor('never-priced-model') === null)
  ok('不認得的模型回 null', pricing.priceFor('made-up-model') === null)
  // Antigravity 的 agent 檔位就是 Gemini 3.1 Pro，價錢要跟它一樣
  const agent = pricing.priceFor('gemini-pro-agent')
  const pro31 = pricing.priceFor('gemini-3.1-pro')
  ok('gemini-pro-agent 套 3.1 Pro 的價',
    agent?.input === pro31.input && agent?.output === pro31.output)

  // 1M input + 1M output = 5 + 25
  const cost = pricing.costOf({ input: 1e6, output: 1e6 }, opus)
  ok('金額換算正確', Math.abs(cost - 30) < 1e-9, String(cost))
  // cacheWrite 預設 input×1.25、cacheRead 預設 input×0.1
  const cached = pricing.costOf({ input: 0, output: 0, cacheWrite: 1e6, cacheRead: 1e6 }, opus)
  ok('快取單價有預設倍率', Math.abs(cached - (6.25 + 0.5)) < 1e-9, String(cached))
  // 1 小時快取寫入是 input × 2（＝5 分鐘價的 1.6 倍），用 5m 價算會低估三成多
  const long = pricing.costOf({ input: 0, output: 0, cacheWrite1h: 1e6 }, opus)
  ok('1 小時快取寫入照 input × 2 計價', Math.abs(long - 10) < 1e-9, String(long))
  const guessed = pricing.costOf({ cacheWrite1h: 1e6 }, { input: 4, output: 8, cacheWrite: 5 })
  ok('沒填 1h 價時用 5m × 1.6 推', Math.abs(guessed - 8) < 1e-9, String(guessed))
  ok('沒有單價時回 null 不回 0', pricing.costOf({ input: 1e6, output: 1e6 }, null) === null)

  const custom = pricing.sanitizeCustomPrices({
    'GPT-5.6-Sol': { input: 1.25, output: 10 },
    bad: { input: 'x', output: 1 },
    negative: { input: -1, output: 1 },
    nope: null
  })
  ok('自訂單價會正規化 key', Boolean(custom['gpt-5.6-sol']))
  ok('壞掉的自訂單價丟掉', Object.keys(custom).length === 1, Object.keys(custom).join(','))
  ok('舊版手填單價不蓋內建', pricing.priceFor('gpt-5.6-sol', custom).input === 5)

  // 新增主流模型單價與收斂規則
  ok('kimi-k2.6:cloud 收斂成 kimi-k2.6', pricing.normalizeModel('kimi-k2.6:cloud') === 'kimi-k2.6')
  ok('claude-3-7-sonnet 收斂成 claude-3.7-sonnet', pricing.normalizeModel('claude-3-7-sonnet') === 'claude-3.7-sonnet')
  ok('gpt-5.4 內建單價正確', pricing.priceFor('gpt-5.4')?.input === 2.5 && pricing.priceFor('gpt-5.4')?.output === 15)
  ok('claude-3.7-sonnet 內建單價正確', pricing.priceFor('claude-3.7-sonnet')?.input === 3)
  ok('deepseek-v4-pro 內建單價正確', pricing.priceFor('deepseek-v4-pro')?.input === 0.66)
  ok('kimi-k2.6 內建單價正確', pricing.priceFor('kimi-k2.6')?.input === 0.95)
  const g38 = pricing.priceFor('gemini-3.8-flash')
  ok('gemini-3.8-flash 內建單價（introductory）', g38?.input === 0.75 && g38?.output === 3.75 && g38?.cacheRead === 0.075)
  ok('gemini-3.8-flash 顯式快取不收寫入費', g38?.cacheWrite === 0 && g38?.cacheWrite1h === 0)
  ok('gemini-3.8-flash-high 合併到同一顆', pricing.normalizeModel('gemini-3.8-flash-high') === 'gemini-3.8-flash')
  const k3 = pricing.priceFor('kimi-k3')
  ok('kimi-k3 內建單價', k3?.input === 3 && k3?.output === 15 && k3?.cacheRead === 0.3)
  ok('kimi-k3 快取寫入是官方 5m=$3／1h=$6，不是 Anthropic 的 1.25 倍',
    k3?.cacheWrite === 3 && k3?.cacheWrite1h === 6)
  ok('kimi-k3:cloud 收斂成 kimi-k3', pricing.normalizeModel('kimi-k3:cloud') === 'kimi-k3')
  const opusTurn = { input: 2, output: 167, cacheRead: 68308, cacheWrite: 0, cacheWrite1h: 1019 }
  const opusParts = pricing.costParts(opusTurn, opus)
  ok('典型 Opus 回合有花費拆帳', Boolean(opusParts))
  ok('典型 Opus 回合快取讀遠大於輸入（不是把 cache 算成 input）',
    opusParts && opusParts.cacheRead > opusParts.input * 50,
    opusParts ? JSON.stringify(opusParts) : 'no parts')
  const opusSum = opusParts
    ? opusParts.input + opusParts.output + opusParts.cacheRead + opusParts.cacheWrite
    : 0
  ok('花費拆帳加總等於 costOf',
    Boolean(opusParts) && Math.abs(opusSum - pricing.costOf(opusTurn, opus)) < 1e-9,
    String(opusSum))
  ok('沒有單價時拆帳也是 null', pricing.costParts(opusTurn, null) === null)

  // 桶子存的是正規化後的名字，規則改過的話舊桶子掛在舊 key 上、增量掃描碰不到，
  // 所以要靠版本戳自己整份重讀一次（使用者不必去按「全部重讀」）
  ok('沒有版本戳（舊檔）要整份重讀', pricing.needsFullRescan(undefined) === true)
  ok('版本對得上就走增量', pricing.needsFullRescan(pricing.RULES_VERSION) === false)
  ok('版本落後要整份重讀', pricing.needsFullRescan(pricing.RULES_VERSION - 1) === true)
}

// ===== 性質測試：亂數產生的模型名、用量、單價下規則都要成立 =====
console.log('\n[A2] 單價與正規化的性質')
{
  const fc = require('fast-check')
  const property = (name, prop, runs = 300) => {
    try {
      fc.assert(prop, { numRuns: runs })
      ok(name, true)
    } catch (error) {
      ok(name, false, String(error.message).split('\n').slice(0, 6).join(' | '))
    }
  }

  const BASE = fc.constantFrom('claude-opus-4-6', 'claude-haiku-4-5', 'claude-sonnet-5', 'claude-3-7-sonnet', 'gpt-5.6-sol',
    'grok-4.7', 'gemini-3.8-flash', 'gemini-4-pro', 'gemini-3.1-flash-lite', 'kimi-k3', 'deepseek-v4-pro', 'o1')
  const SUFFIX = fc.constantFrom('', '-high', '-low', '-medium', '-xhigh', '-thinking', '-latest', '-preview', '-build', '-tiered-high', '-sonar')
  const MODEL = fc.tuple(BASE, SUFFIX).map(([b, s]) => b + s)
  const norm = pricing.normalizeModel
  property('模型名：大小寫、供應商前綴、日期後綴都不影響結果', fc.property(MODEL, (id) => {
    const n = norm(id)
    return norm(id.toUpperCase()) === n && norm(`openrouter/anthropic/${id}`) === n && norm(`${id}-20260101`) === n
  }))
  // 碰得到 Object 原型的名字（`constructor`、`__proto__`）曾經回傳函式／物件，價錢算成 NaN
  const PROTO_KEY = fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf')
  const ANY_ID = fc.oneof(MODEL, PROTO_KEY, fc.string())
  property('模型名：結果一定是字串，正規化兩次跟一次一樣', fc.property(ANY_ID, (id) => typeof norm(id) === 'string' && norm(norm(id)) === norm(id)))
  property('模型名：查不到單價就是 null，不會拿到原型上的東西', fc.property(ANY_ID, (id) => {
    const price = pricing.priceFor(norm(id))
    return price === null || (Number.isFinite(price.input) && Number.isFinite(price.output))
  }))

  const PRICE_NUM = fc.double({ min: 0, max: 1000, noNaN: true })
  const BASE_PRICE = fc.record({ input: PRICE_NUM, output: PRICE_NUM, cacheRead: PRICE_NUM, cacheWrite: PRICE_NUM, cacheWrite1h: PRICE_NUM },
    { requiredKeys: ['input', 'output'] })
  const PRICE = fc.tuple(BASE_PRICE, fc.option(BASE_PRICE, { nil: undefined }))
    .map(([p, longContext]) => (longContext ? { ...p, longContext } : p))
  const TOKENS = fc.nat({ max: 5_000_000 })
  const USAGE = fc.record({ input: TOKENS, output: TOKENS, cacheRead: TOKENS, cacheWrite: TOKENS, cacheWrite1h: TOKENS })
  const near = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
  property('花費：不會是負數或 NaN，拆帳加總等於總額', fc.property(USAGE, PRICE, fc.boolean(), (u, price, longContext) => {
    const usage = { ...u, longContext }
    const cost = pricing.costOf(usage, price)
    const p = pricing.costParts(usage, price)
    return Number.isFinite(cost) && cost >= 0 && near(cost, p.input + p.output + p.cacheRead + p.cacheWrite)
  }))
  property('花費：兩筆分開算加起來等於合起來算（多用不會變便宜）', fc.property(USAGE, USAGE, PRICE, fc.boolean(), (a, b, price, longContext) => {
    const sum = Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + b[k]]))
    const whole = pricing.costOf({ ...sum, longContext }, price)
    return near(whole, pricing.costOf({ ...a, longContext }, price) + pricing.costOf({ ...b, longContext }, price))
  }))
  property('花費：沒有單價一律 null（不當成免費）', fc.property(USAGE, (u) => pricing.costOf(u, null) === null && pricing.costParts(u, null) === null), 50)

  property('自訂單價（IPC 傳進來的任意值）：不丟錯、只留合法數字、最多 200 筆、key 已正規化', fc.property(fc.oneof(
    fc.anything(),
    // IPC 收到的是 JSON 形狀：`__proto__` 會是真的自有 key，要用 JSON.parse 造
    fc.dictionary(fc.oneof(PROTO_KEY, MODEL, fc.string()), fc.oneof(BASE_PRICE, fc.anything()), { maxKeys: 30 }).map((o) => JSON.parse(JSON.stringify(o)))
  ), (raw) => {
    const out = pricing.sanitizeCustomPrices(raw)
    const entries = Object.entries(out)
    return Object.getPrototypeOf(out) === Object.prototype && entries.length <= 200 && entries.every(([key, price]) => norm(key) === key
      && Object.values(price).every((n) => Number.isFinite(n) && n >= 0 && n <= 10000))
  }), 500)
}

// ===== Claude =====
console.log('\n[B] Claude Code 解析')
{
  const line = (id, out) => JSON.stringify({
    type: 'assistant',
    timestamp: '2026-08-30T07:00:00.000Z',
    message: {
      id,
      model: 'claude-opus-5',
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 56183,
        cache_read_input_tokens: 17212,
        output_tokens: out,
        output_tokens_details: { thinking_tokens: 206 }
      }
    }
  })

  const state = parsers.newState()
  const first = parsers.parseClaudeLine(line('msg_1', 349), state)
  ok('解析出一筆', first.length === 1)
  ok('input 不扣 cache（Claude 的 input 本來就不含）', first[0].input === 2)
  ok('cacheWrite 讀得到', first[0].cacheWrite === 56183)
  ok('沒有細目時整包當 5 分鐘快取', first[0].cacheWrite1h === 0)
  ok('cacheRead 讀得到', first[0].cacheRead === 17212)

  // 新版帶 `cache_creation` 細目：1h 寫入的單價是 5m 的 1.6 倍，混在一起算會低估
  const split = parsers.parseClaudeLine(JSON.stringify({
    type: 'assistant',
    timestamp: '2026-08-30T07:00:00.000Z',
    message: {
      id: 'msg_split',
      model: 'claude-opus-5',
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 0,
        output_tokens: 10,
        cache_creation: { ephemeral_1h_input_tokens: 700, ephemeral_5m_input_tokens: 300 }
      }
    }
  }), state)
  ok('1 小時快取寫入分開記', split[0].cacheWrite1h === 700)
  ok('5 分鐘快取寫入是總量扣掉 1 小時的', split[0].cacheWrite === 300)
  ok('output 讀得到', first[0].output === 349)
  ok('時間戳轉毫秒', first[0].ts === Date.parse('2026-08-30T07:00:00.000Z'))

  // 串流會把同一則訊息重寫好幾次
  const again = parsers.parseClaudeLine(line('msg_1', 349), state)
  ok('同一個 message.id 只算一次', again.length === 0)
  const other = parsers.parseClaudeLine(line('msg_2', 100), state)
  ok('不同 message.id 照算', other.length === 1)

  ok('非 assistant 行跳過', parsers.parseClaudeLine(JSON.stringify({ type: 'user', message: { usage: {} } }), state).length === 0)
  ok('壞 JSON 不炸', parsers.parseClaudeLine('{ broken', state).length === 0)
  ok('沒有 usage 的行跳過', parsers.parseClaudeLine(JSON.stringify({ type: 'assistant', message: {} }), state).length === 0)
  // 本機錯誤／中斷時 Claude Code 會補一則假訊息，實測資料裡真的有
  ok('<synthetic> 假訊息不算', parsers.parseClaudeLine(JSON.stringify({
    type: 'assistant',
    timestamp: '2026-08-30T07:00:00.000Z',
    message: { id: 'syn', model: '<synthetic>', usage: { input_tokens: 1, output_tokens: 1 } }
  }), state).length === 0)
}

// ===== Codex =====
console.log('\n[C] Codex 解析')
{
  const state = parsers.newState()
  parsers.parseCodexLine(JSON.stringify({
    type: 'turn_context',
    payload: { turn_id: 't1', model: 'gpt-5.6-sol' }
  }), state)
  ok('turn_context 記下模型', state.model === 'gpt-5.6-sol')

  const tokenLine = (last, total) => JSON.stringify({
    timestamp: '2026-08-30T07:05:51.298Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: total, last_token_usage: last }
    }
  })

  const usage1 = { input_tokens: 28843, cached_input_tokens: 9984, cache_write_input_tokens: 0, output_tokens: 1095, reasoning_output_tokens: 516 }
  const usage2 = { input_tokens: 40541, cached_input_tokens: 28416, cache_write_input_tokens: 0, output_tokens: 1099, reasoning_output_tokens: 516 }
  const cumulative = { input_tokens: 69384, cached_input_tokens: 38400, cache_write_input_tokens: 0, output_tokens: 2194, reasoning_output_tokens: 1032 }

  const a = parsers.parseCodexLine(tokenLine(usage1, usage1), state)
  const b = parsers.parseCodexLine(tokenLine(usage2, cumulative), state)
  ok('兩輪各解析出一筆', a.length === 1 && b.length === 1)
  ok('用的是 last 不是 total（第二輪 output 是 1099 不是 2194）', b[0].output === 1099)
  ok('input 扣掉 cached（28843 - 9984）', a[0].input === 28843 - 9984)
  ok('cacheRead 記 cached_input_tokens', a[0].input + a[0].cacheRead === 28843)
  ok('模型沿用 turn_context', a[0].model === 'gpt-5.6-sol')
  ok('reasoning 讀得到', a[0].reasoning === 516)

  // 兩輪相加要等於「這個 session 真正用掉的量」，而不是累計值再相加
  ok('兩輪 output 相加等於累計值', a[0].output + b[0].output === cumulative.output_tokens)

  ok('沒有 last_token_usage 就跳過',
    parsers.parseCodexLine(tokenLine(null, cumulative), state).length === 0)
  ok('全 0 的那一輪跳過',
    parsers.parseCodexLine(tokenLine({ input_tokens: 0, output_tokens: 0 }, cumulative), state).length === 0)

  // 防每輪前後重複 emit token_count 快照以及 heartbeat 空轉
  ok('相同 total_tokens 的重複 emit 快照被過濾',
    parsers.parseCodexLine(tokenLine(usage2, cumulative), state).length === 0)
  ok('心跳空轉（total_tokens 未增加）被過濾',
    parsers.parseCodexLine(tokenLine(usage1, cumulative), state).length === 0)
  const usage3 = { input_tokens: 1000, output_tokens: 100 }
  const cumulative3 = { total_tokens: 99999, input_tokens: 70384, output_tokens: 2294 }
  const c = parsers.parseCodexLine(tokenLine(usage3, cumulative3), state)
  ok('total_tokens 推進的新輪次正常計入', c.length === 1)

  // UUIDv7 毫秒解析

  // 子代理／fork 的 rollout：開頭是母 thread 整份歷史的重播（母檔已經算過），
  // 收下來就是憑空多一份用量，而且重播段落沒有 turn_context → 全記成 unknown
  const forked = parsers.newState()
  parsers.parseCodexLine(JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-07-26T07:48:40.222Z',
    payload: { id: 'child', forked_from_id: 'parent', thread_source: 'subagent' }
  }), forked)
  ok('fork 的 session_meta 標成重播', forked.replay === true)
  ok('重播段落的 token_count 不計',
    parsers.parseCodexLine(tokenLine(usage1, usage1), forked).length === 0)
  parsers.parseCodexLine(JSON.stringify({
    type: 'turn_context',
    payload: { turn_id: 't1', model: 'gpt-5.6-sol' }
  }), forked)
  ok('第一個 turn_context 之後重播結束', forked.replay === false)
  const real = parsers.parseCodexLine(tokenLine(usage2, usage2), forked)
  ok('新的一輪照常計入', real.length === 1 && real[0].model === 'gpt-5.6-sol')

  // 真實 UUIDv7 子代理／fork 重播場景：
  // 母 thread 歷史輪次（舊時間戳）在 fork 檔案開頭重播，即便每一輪都帶 turn_context 也不會誤切為 false
  const childSessionId = '019f6eb5-1b12-7063-9b39-5dac35754713' // 2026-07-17 06:13:10
  const parentTurnId = '019f4aa8-49a8-7d83-bc8b-332826c35883'   // 2026-07-10 14:15:00（母 thread 舊輪次）
  const liveChildTurnId = '019f6edd-03d9-7262-bee6-4b3f1977ca3b' // 2026-07-17 06:56:46（子代理真輪次）

  const v7Fork = parsers.newState()
  parsers.parseCodexLine(JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-07-17T06:13:10.898Z',
    payload: { id: childSessionId, forked_from_id: '019f4aa2-f6de-7ac0-859a-8b108ee6da1b' }
  }), v7Fork)
  ok('UUIDv7 fork 初始標記為重播', v7Fork.replay === true && v7Fork.sessionStartMs > 0)

  // 母 thread 歷史重播帶有 turn_context，其 turn_id 是舊時間戳
  parsers.parseCodexLine(JSON.stringify({
    type: 'turn_context',
    payload: { turn_id: parentTurnId, model: 'gpt-5.6-sol' }
  }), v7Fork)
  ok('母 thread 歷史重播的 turn_context 維持 replay = true', v7Fork.replay === true)
  ok('母 thread 重播段落 token_count 不計入',
    parsers.parseCodexLine(tokenLine(usage1, usage1), v7Fork).length === 0)

  // 子代理真實新輪次開始
  parsers.parseCodexLine(JSON.stringify({
    type: 'turn_context',
    payload: { turn_id: liveChildTurnId, model: 'gpt-5.6-sol' }
  }), v7Fork)
  ok('子代理真實新輪次的 turn_context 結束重播', v7Fork.replay === false)
  const childEvent = parsers.parseCodexLine(tokenLine(usage2, usage2), v7Fork)
  ok('子代理真實新輪次 token_count 正常計入', childEvent.length === 1 && childEvent[0].model === 'gpt-5.6-sol')

  const plain = parsers.newState()
  parsers.parseCodexLine(JSON.stringify({
    type: 'session_meta', timestamp: '2026-07-26T07:48:40.222Z', payload: { id: 'solo' }
  }), plain)
  parsers.parseCodexLine(JSON.stringify({
    type: 'turn_context', payload: { model: 'gpt-5.5' }
  }), plain)
  ok('沒有 fork 標記的 session 不受影響',
    plain.replay === false && parsers.parseCodexLine(tokenLine(usage1, usage1), plain).length === 1)
}

// ===== Grok =====
console.log('\n[D] Grok Build 解析')
{
  const state = parsers.newState()
  const turn = (promptId, model) => JSON.stringify({
    timestamp: 1785834935,
    method: '_x.ai/session/update',
    params: {
      update: {
        sessionUpdate: 'turn_completed',
        prompt_id: promptId,
        usage: {
          inputTokens: 103020,
          outputTokens: 1234,
          cachedReadTokens: 72192,
          cacheCreationTokens: 0,
          reasoningTokens: 738,
          modelCalls: 3,
          costUsdTicks: 957176000,
          modelUsage: {
            [model]: {
              inputTokens: 103020,
              outputTokens: 1234,
              cachedReadTokens: 72192,
              cacheCreationTokens: 0,
              reasoningTokens: 738,
              modelCalls: 3,
              costUsdTicks: 957176000
            }
          }
        }
      }
    }
  })

  const events = parsers.parseGrokLine(turn('p1', 'grok-4.5-build'), state)
  ok('解析出一筆', events.length === 1)
  ok('模型取自 modelUsage', events[0].model === 'grok-4.5-build')
  ok('input 扣掉 cachedRead', events[0].input === 103020 - 72192)
  ok('requests 用 modelCalls', events[0].requests === 3)
  // 官方 CLI 文件的 4.6 範例也使用 1 USD = 1e10 ticks。
  ok('花費由來源提供（4.5 是 1e10 ticks = 1 USD）', Math.abs(events[0].costUsd - 0.0957176) < 1e-9, String(events[0].costUsd))
  const events46 = parsers.parseGrokLine(turn('p3', 'grok-4.6-build'), parsers.newState())
  ok('4.6 也使用官方 1e10 ticks', Math.abs(events46[0].costUsd - 0.0957176) < 1e-9, String(events46[0].costUsd))
  ok('秒級時間戳轉毫秒', events[0].ts === 1785834935 * 1000)

  ok('同一個 prompt_id 只算一次', parsers.parseGrokLine(turn('p1', 'grok-4.5-build'), state).length === 0)
  ok('不同 prompt_id 照算', parsers.parseGrokLine(turn('p2', 'grok-4.5-build'), state).length === 1)
  ok('非 turn_completed 跳過',
    parsers.parseGrokLine(JSON.stringify({ params: { update: { sessionUpdate: 'tool_call' } } }), state).length === 0)

  // 沒有 modelUsage 時退回整輪
  const noDetail = parsers.parseGrokLine(JSON.stringify({
    timestamp: 1785834935,
    params: { update: { sessionUpdate: 'turn_completed', prompt_id: 'p3', usage: { inputTokens: 10, outputTokens: 5 } } }
  }), state)
  ok('沒有逐模型細目時仍算得出來', noDetail.length === 1 && noDetail[0].model === 'unknown')

  // 取消或中斷的 turn（全 0 token 且無呼叫）不產生任何事件
  const cancelled = parsers.parseGrokLine(JSON.stringify({
    timestamp: 1785834940,
    params: {
      update: {
        sessionUpdate: 'turn_completed',
        prompt_id: 'p_cancel',
        stop_reason: 'cancelled',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, modelCalls: 0 }
      }
    }
  }), state)
  ok('Grok 取消事件（全 0 token）不產生假 unknown 事件', cancelled.length === 0)

  // 子代理：那一輪結束前跑完的已含在母的 usage（不另算）；沒跑完、或那一輪沒用量的要另算
  const sub = parsers.newState()
  const g = (update) => parsers.parseGrokLine(JSON.stringify({ timestamp: 1785834950, params: { update } }), sub)
  // parent_prompt_id 跟 turn_completed 的 prompt_id 不是同一套（實測），故意給對不上的值
  const spawn = (child) => g({ sessionUpdate: 'subagent_spawned', child_session_id: child, parent_prompt_id: 'other-id-scheme' })
  const finish = (child) => g({ sessionUpdate: 'subagent_finished', child_session_id: child })
  const done = (prompt, tokens) => g({ sessionUpdate: 'turn_completed', prompt_id: prompt, usage: { inputTokens: tokens, outputTokens: 0 } })
  spawn('c_in'); spawn('c_bg')
  finish('c_in')
  done('q1', 100)
  ok('一輪內跑完的子代理不另算、背景沒跑完的另算', sub.countChildren.join() === 'c_bg', sub.countChildren.join())
  spawn('c_next')
  ok('下一輪的子代理還沒定案', sub.subagents.length === 1 && sub.subagents[0][0] === 'c_next')
  finish('c_next'); done('q2', 0)
  ok('那一輪沒記到用量時子代理另算', sub.countChildren.includes('c_next'))
}

// ===== 桶子與統計 =====
console.log('\n[E] 桶子與統計')
{
  const base = Math.floor(Date.now() / HOUR) * HOUR
  const price = pricing.priceFor(pricing.normalizeModel('anthropic/claude-haiku-5-5'))
  ok('Haiku 5.5 一般與長上下文五種單價完整',
    price.input === 0.1 && price.output === 0.5 && price.cacheRead === 0.01 &&
    price.cacheWrite === 0.125 && price.cacheWrite1h === 0.2 &&
    price.longContext.input === 0.5 && price.longContext.output === 2.5 &&
    price.longContext.cacheRead === 0.05 && price.longContext.cacheWrite === 0.625 &&
    price.longContext.cacheWrite1h === 1)
  const cases = [
    { input: 10_000, cacheRead: 80_000, cacheWrite: 5_000, cacheWrite1h: 5_000, output: 200_000, long: false, cost: 0.103425 },
    { input: 10_001, cacheRead: 80_000, cacheWrite: 5_000, cacheWrite1h: 5_000, output: 100, long: true, cost: 0.0173755 },
    { input: 1, cacheRead: 100_000, long: true, cost: 0.0050005 },
    { cacheWrite: 100_001, long: true, cost: 0.062500625 },
    { cacheWrite1h: 100_001, long: true, cost: 0.100001 }
  ]
  for (const [i, usage] of cases.entries()) {
    const buckets = new Map()
    codeusage.addEvent(buckets, 'claude', { ...usage, ts: base, model: 'claude-haiku-5-5', requests: 1 })
    const row = [...buckets.values()][0]
    ok(`Haiku 級距 ${i}：含快取、不含輸出、10 萬邊界`, row.longContext === usage.long)
    ok(`Haiku 級距 ${i}：金額與官方單價一致`, Math.abs(codeusage.withCost(row, {}).costUsd - usage.cost) < 1e-12)
  }
  const buckets = new Map()
  for (const usage of [cases[0], cases[0], cases[1]]) {
    codeusage.addEvent(buckets, 'claude', { ...usage, ts: base, model: 'claude-haiku-5.5', requests: 1 })
  }
  const loaded = codeusage.loadBuckets(JSON.parse(JSON.stringify([...buckets.values()])))
  const rows = [...loaded.values()]
  ok('同小時兩級價格落盤讀回不互相覆蓋', rows.length === 2 && rows.reduce((sum, row) => sum + row.requests, 0) === 3)
  ok('多筆短請求加總超過 10 萬仍用短價',
    Math.abs(rows.reduce((sum, row) => sum + codeusage.withCost(row, {}).costUsd, 0) - 0.2242255) < 1e-12)
  const long = rows.find((row) => row.longContext)
  ok('來源自帶金額仍優先', codeusage.withCost({ ...long, reportedCost: 0.3 }, {}).costUsd === 0.3)
  ok('舊桶版本會重掃分級', pricing.needsFullRescan(10))
}
{
  const buckets = new Map()
  const base = Math.floor(Date.now() / HOUR) * HOUR
  codeusage.addEvent(buckets, 'claude', {
    ts: base + 60_000, model: 'anthropic/claude-opus-5', input: 100, output: 50, reasoning: 10, cacheRead: 5, cacheWrite: 3, requests: 1, costUsd: null
  })
  codeusage.addEvent(buckets, 'claude', {
    ts: base + 120_000, model: 'claude-opus-5', input: 200, output: 60, reasoning: 0, cacheRead: 0, cacheWrite: 0, requests: 1, costUsd: null
  })
  ok('同一小時同一模型合成一桶', buckets.size === 1, String(buckets.size))
  const bucket = [...buckets.values()][0]
  ok('桶子累加 input', bucket.input === 300)
  ok('桶子累加 requests', bucket.requests === 2)
  ok('桶子的時間對齊小時', bucket.ts === base)
  ok('不同來源的 id 正規化後合併', bucket.model === 'claude-opus-5')

  codeusage.addEvent(buckets, 'grok', {
    ts: base + 60_000, model: 'grok-4.6', input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, requests: 1, costUsd: 0.5
  })
  ok('不同供應商分開一桶', buckets.size === 2)
  const grok = [...buckets.values()].find((item) => item.provider === 'grok')
  ok('來源自帶花費有記下來', grok.reportedCost === 0.5)

  codeusage.addEvent(buckets, 'claude', { ts: 0, model: 'x', input: 1 })
  ok('沒有時間戳的事件丟掉', buckets.size === 2)

  codeusage.addEvent(buckets, 'claude', { ts: base + 60_000, model: 'm', input: 2, output: 2, requests: 1 })
  ok('不是模型名的 id 不進桶子', buckets.size === 2, String(buckets.size))
  codeusage.addEvent(buckets, 'claude', { ts: base + 60_000, model: '', input: 2, output: 2, requests: 1 })
  ok('讀不到模型（unknown）照樣要記，不能一起丟掉',
    [...buckets.values()].some((item) => item.model === 'unknown'))

  // 0 token 且無花費的事件不建桶
  const zeroMap = new Map()
  codeusage.addEvent(zeroMap, 'grok', { ts: base, model: 'unknown', input: 0, output: 0, requests: 1 })
  ok('addEvent 全 0 token 且無花費不建桶', zeroMap.size === 0)

  // 舊檔裡已經記進去的假 id，讀檔時就要濾掉（不必等使用者去按重掃）
  const junkFile = codeusage.loadBuckets([
    { ts: base, provider: 'claude', model: 'm', input: 2, output: 2, requests: 1, reportedCost: null },
    { ts: base, provider: 'claude', model: 'claude-opus-5', input: 10, output: 1, requests: 1, reportedCost: null }
  ])
  ok('舊檔裡的假 id 讀檔時濾掉', junkFile.size === 1 && junkFile.has(`${base}|claude|claude-opus-5`),
    String(junkFile.size))

  // 0 token 幽靈桶子（取消請求留下來的）讀檔時直接濾掉
  const phantomFile = codeusage.loadBuckets([
    { ts: base, provider: 'grok', model: 'unknown', input: 0, output: 0, requests: 1, reportedCost: null },
    { ts: base, provider: 'claude', model: 'claude-opus-5', input: 10, output: 1, requests: 1, reportedCost: null }
  ])
  ok('0 token 幽靈桶子讀檔時濾掉', phantomFile.size === 1 && phantomFile.has(`${base}|claude|claude-opus-5`))

  // withCost：有來源花費用來源的，沒有就用單價表，都沒有就 null
  const reported = codeusage.withCost({ ...grok }, {})
  ok('有來源花費就直接用', reported.costUsd === 0.5 && reported.costSource === 'reported')
  const estimated = codeusage.withCost({ ...bucket, reportedCost: null }, {})
  ok('沒有來源花費就用單價表推', estimated.costSource === 'estimated' && estimated.costUsd > 0)
  const none = codeusage.withCost({ model: 'never-priced-model', input: 100, output: 10, reportedCost: null }, {})
  ok('連單價都沒有就是 null（不可以填 0）', none.costUsd === null && none.costSource === 'none')

  // 落盤再讀回來：`reportedCost: null` 不可以被讀成 0。
  // `Number(null)` 是 0，用 `Number.isFinite(Number(x))` 當守衛會讓每一桶都變成
  // 「來源說花了 0 元」→ 整頁花費恆為 0，而且連「未設單價」的警語都不會出現。
  const roundTrip = codeusage.loadBuckets([
    { ts: base, provider: 'claude', model: 'claude-opus-5', input: 1_000_000, output: 0, requests: 1, reportedCost: null },
    { ts: base, provider: 'grok', model: 'grok-4.6', input: 10, output: 5, requests: 1, reportedCost: 0.5 }
  ])
  const rtClaude = roundTrip.get(`${base}|claude|claude-opus-5`)
  const rtGrok = roundTrip.get(`${base}|grok|grok-4.6`)
  ok('讀回來的 null 花費還是 null', rtClaude.reportedCost === null, String(rtClaude.reportedCost))
  ok('讀回來的真花費保留', rtGrok.reportedCost === 0.5)
  const rtCost = codeusage.withCost(rtClaude, {})
  ok('讀回來的桶子照樣用單價表算錢', rtCost.costSource === 'estimated' && rtCost.costUsd === 5, String(rtCost.costUsd))

  // 補零：SQL 只回有資料的桶，直接畫會把三小時的量攤成整條軸
  const series = codeusage.fillSeries(
    [{ ts: base, requests: 3, input: 10, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 1 }],
    base - 5 * HOUR,
    base,
    'hour'
  )
  ok('序列補到六格', series.length === 6, String(series.length))
  ok('沒資料的格是 0', series[0].requests === 0)
  ok('有資料的格在最後', series[series.length - 1].requests === 3)
  ok('序列時間遞增', series.every((item, i) => i === 0 || item.ts > series[i - 1].ts))

  // 每一格都要帶 token 明細：只回一個總數的話，「幾十億 token」看不出是真的在打模型
  // 還是在讀快取（價差 10 倍）。1h 快取寫入要併進 cacheWrite，不然那一段會憑空消失
  const detailed = codeusage.fillSeries(
    [{ ts: base, requests: 2, input: 10, output: 4, cacheRead: 100, cacheWrite: 3, cacheWrite1h: 7, costUsd: 1 }],
    base, base, 'hour'
  )[0]
  ok('序列帶輸入／輸出明細', detailed.input === 10 && detailed.output === 4)
  ok('序列的 1h 快取寫入併進 cacheWrite', detailed.cacheWrite === 10, String(detailed.cacheWrite))
  ok('序列的 tokens 是四項總和',
    detailed.tokens === 10 + 4 + 100 + 10, String(detailed.tokens))
  ok('沒資料的格四項都是 0',
    series[0].input === 0 && series[0].output === 0 &&
    series[0].cacheRead === 0 && series[0].cacheWrite === 0)

  // 「全部」超過格數上限改成週桶：每格從當地週一零點開始，最早那筆也要在序列裡
  const oldTs = base - 200 * 24 * HOUR
  const weekly = codeusage.fillSeries([{ ts: oldTs, requests: 1, input: 1, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }],
    oldTs, base, 'week')
  ok('週桶每格從週一零點開始', weekly.every((item) => new Date(item.ts).getDay() === 1 && new Date(item.ts).getHours() === 0))
  ok('週桶涵蓋最早那筆', weekly[0].requests === 1 && weekly.length < 96, String(weekly.length))

  // 重讀時保留來源檔已不在的舊桶子：有新資料的小時以新的為準，沒有的才留舊的
  const orphanOld = new Map()
  const oldBucket = (ts, provider, requests) => ({ ts, provider, model: 'claude-haiku-5.5', longContext: false, input: requests, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, requests, reportedCost: null })
  orphanOld.set('a', oldBucket(base - 48 * HOUR, 'claude', 5))
  orphanOld.set('b', oldBucket(base, 'claude', 9))
  orphanOld.set('c', oldBucket(base, 'codex', 4))
  const orphanNew = new Map([[codeusage.bucketKey(base, 'claude', 'claude-haiku-5.5'), oldBucket(base, 'claude', 2)]])
  orphanOld.set('d', oldBucket(base - 10 * HOUR, 'claude', 7))
  // claude 現存最舊的檔是一天前：那之前才可能缺檔；codex 沒給＝沒有任何現存來源
  codeusage.keepOrphans(orphanNew, orphanOld, { claude: base - 24 * HOUR })
  const orphanRows = [...orphanNew.values()]
  ok('重讀不回來的舊小時留著', orphanRows.some((row) => row.ts === base - 48 * HOUR && row.requests === 5))
  ok('來源檔都還在的時段不拿舊的補', !orphanRows.some((row) => row.ts === base - 10 * HOUR))
  ok('有新資料的小時以新的為準', orphanRows.filter((row) => row.ts === base && row.provider === 'claude').map((row) => row.requests).join() === '2')
  ok('別家同一小時不受影響', orphanRows.some((row) => row.provider === 'codex' && row.requests === 4))

  // 被刪掉的檔：它記帳的用量進封存區；訊息 id 只留還有複本在別的檔的
  const archive = new Map()
  const archiveIds = new Set()
  codeusage.archiveRemoved(
    { 'claude:gone.jsonl': { contrib: [oldBucket(base - 72 * HOUR, 'claude', 3)], seen: ['m_copy', 'm_only'] } },
    { 'claude:fork.jsonl': { seen: ['m_copy'] } },
    archive, archiveIds
  )
  ok('刪掉的檔用量進封存區', [...archive.values()].some((row) => row.ts === base - 72 * HOUR && row.requests === 3))
  ok('封存的訊息 id 只留有複本的', [...archiveIds].join() === 'm_copy', [...archiveIds].join())

  // 自訂範圍：含迄日當天、當地零點起算；格式錯、日期不存在、起訖顛倒一律退回 7 天
  const cr = codeusage.resolveRange({ range: 'custom', from: '2026-03-01', to: '2026-03-31' })
  ok('自訂範圍從起日當地零點起', cr.rangeKey === 'custom' && cr.from === new Date(2026, 2, 1).getTime())
  ok('自訂範圍含迄日當天', cr.to === new Date(2026, 3, 1).getTime() && cr.bucket === 'day')
  ok('自訂兩天內用小時桶', codeusage.resolveRange({ range: 'custom', from: '2026-03-01', to: '2026-03-02' }).bucket === 'hour')
  ok('自訂日期不存在退回 7 天', codeusage.resolveRange({ range: 'custom', from: '2026-02-30', to: '2026-03-02' }).rangeKey === '7d')
  ok('自訂起訖顛倒退回 7 天', codeusage.resolveRange({ range: 'custom', from: '2026-03-05', to: '2026-03-01' }).rangeKey === '7d')
  ok('自訂格式錯退回 7 天', codeusage.resolveRange({ range: 'custom', from: 1, to: '2026-03-01' }).rangeKey === '7d')

  ok('時間範圍是白名單', Object.keys(codeusage.STAT_RANGES).join(',') === '24h,7d,30d,all')
  ok('五家供應商', codeusage.PROVIDERS.length === 5)
  ok('Antigravity 有標明資料來源限制',
    codeusage.PROVIDERS.find((item) => item.key === 'antigravity').note.includes('AGY'))
}

// 增量掃描是 async，這裡先接住，最後統一等它跑完再收尾
/** @type {Promise<unknown>} */
let asyncSections = Promise.resolve()

// ===== 增量掃描 =====
console.log('\n[F] 增量掃描')
{
  const tmp = tempDir('axondeck-codeusage-')
  const file = path.join(tmp, 'a.jsonl')
  const mkLine = (id) => JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { id, model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 5 } }
  })

  fs.writeFileSync(file, `${mkLine('m1')}\n${mkLine('m2')}\n`)

  const run = async () => {
    const cursors = {}
    const source = {
      provider: 'claude',
      roots: [tmp],
      match: (name) => name.endsWith('.jsonl'),
      native: 'claude'
    }
    const first = []
    await scan.scanSource(source, cursors, (event) => first.push(event), 0)
    ok('第一次讀到兩筆', first.length === 2, String(first.length))
    ok('游標記下位移', cursors[file].offset === fs.statSync(file).size)
    ok('游標持久化去重識別', Array.isArray(cursors[file].seen)
      && cursors[file].seen.includes('m1') && cursors[file].seen.includes('m2'),
    JSON.stringify(cursors[file].seen))
    // electron-store 落盤後再讀回來會是普通 JSON，不是原本的 JS 物件。
    const persistedCursors = JSON.parse(JSON.stringify(cursors))

    // 沒有新內容 → 不應該再算一次
    const second = []
    await scan.scanSource(source, persistedCursors, (event) => second.push(event), 0)
    ok('沒有新內容時不重複計算', second.length === 0, String(second.length))

    // 附加一行 → 只讀新的那一段
    fs.appendFileSync(file, `${mkLine('m2')}\n${mkLine('m3')}\n`)
    const third = []
    await scan.scanSource(source, persistedCursors, (event) => third.push(event), 0)
    ok('附加後相同識別不重複、新行照收', third.length === 1 && third[0].input === 10, String(third.length))

    // 檔案被截斷（Grok rewind）→ 整份重讀；留下來的 m2 早就算過，不能再加一次，新的 m4 照收
    fs.writeFileSync(file, `${mkLine('m2')}\n${mkLine('m4')}\n`)
    const fourth = []
    await scan.scanSource(source, persistedCursors, (event) => fourth.push(event), 0)
    ok('檔案變小時整份重讀，但保留去重識別', fourth.length === 1, String(fourth.length))

    // 寫入中的 JSONL 最後一行可能還沒收尾；游標只能推到最後一個完整換行，
    // 否則下一次補上尾端時會從 EOF 開始，這筆用量就永遠消失。
    const partialDir = path.join(tmp, 'partial')
    fs.mkdirSync(partialDir)
    const partialFile = path.join(partialDir, 'partial.jsonl')
    const partialLine = mkLine('partial')
    fs.writeFileSync(partialFile, partialLine.slice(0, -1))
    const partialSource = { ...source, roots: [partialDir] }
    const partialCursors = {}
    const partialFirst = []
    await scan.scanSource(partialSource, partialCursors, (event) => partialFirst.push(event), 0)
    ok('半行 JSON 不先計算也不推進到 EOF', partialFirst.length === 0
      && partialCursors[partialFile].offset === 0, JSON.stringify(partialCursors[partialFile]))
    fs.appendFileSync(partialFile, '}\n')
    const partialSecond = []
    await scan.scanSource(partialSource, partialCursors, (event) => partialSecond.push(event), 0)
    ok('補完整行後下一輪只計算一次', partialSecond.length === 1
      && partialCursors[partialFile].offset === fs.statSync(partialFile).size, String(partialSecond.length))

    // Grok 的 prompt_id 也要跨 electron-store 落盤後保留，否則同一輪重播會再加一次。
    const grokDir = path.join(tmp, 'grok-session')
    fs.mkdirSync(grokDir)
    const grokFile = path.join(grokDir, 'updates.jsonl')
    const grokLine = (id) => JSON.stringify({
      timestamp: new Date().toISOString(),
      params: { update: {
        sessionUpdate: 'turn_completed',
        prompt_id: id,
        usage: { inputTokens: 10, outputTokens: 5 }
      } }
    })
    fs.writeFileSync(grokFile, `${grokLine('prompt-1')}\n`)
    const grokSource = {
      provider: 'grok',
      roots: [grokDir],
      match: (name) => name === 'updates.jsonl',
      native: 'grok'
    }
    const grokCursors = {}
    const grokFirst = []
    await scan.scanSource(grokSource, grokCursors, (event) => grokFirst.push(event), 0)
    const storedGrokCursors = JSON.parse(JSON.stringify(grokCursors))
    fs.appendFileSync(grokFile, `${grokLine('prompt-1')}\n${grokLine('prompt-2')}\n`)
    const grokSecond = []
    await scan.scanSource(grokSource, storedGrokCursors, (event) => grokSecond.push(event), 0)
    ok('Grok 的 prompt_id 跨次去重', grokFirst.length === 1 && grokSecond.length === 1
      && grokSecond[0].requests === 1, String(grokSecond.length))

    // 保留期外的檔案不掃
    const outside = []
    await scan.scanSource(source, {}, (event) => outside.push(event), Date.now() + 60_000)
    ok('保留期外的檔案不掃', outside.length === 0)

    // Codex 的模型名只在 session 開頭寫一次；增量掃描下一次讀不到那幾行，
    // 沒把模型跟著游標留下來的話，之後每一筆用量都會被記成 `unknown`
    const cxFile = path.join(tmp, 'rollout-x.jsonl')
    const cxTokens = () => JSON.stringify({
      type: 'event_msg',
      timestamp: new Date().toISOString(),
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 20, output_tokens: 3 } } }
    })
    fs.writeFileSync(cxFile, `${JSON.stringify({
      type: 'session_meta', timestamp: new Date().toISOString(), payload: { model: 'gpt-5.6-sol' }
    })}\n${cxTokens()}\n`)
    const cxSource = {
      provider: 'codex',
      roots: [tmp],
      match: (name) => name.startsWith('rollout-'),
      native: 'codex'
    }
    const cxCursors = {}
    const cx1 = []
    await scan.scanSource(cxSource, cxCursors, (event) => cx1.push(event), 0)
    ok('第一次掃到模型名', cx1[0]?.model === 'gpt-5.6-sol', JSON.stringify(cx1[0]))
    fs.appendFileSync(cxFile, `${cxTokens()}\n`)
    const cx2 = []
    await scan.scanSource(cxSource, cxCursors, (event) => cx2.push(event), 0)
    ok('增量掃描不會把模型變成 unknown', cx2[0]?.model === 'gpt-5.6-sol', JSON.stringify(cx2[0]))

    // 掃到一半還在重播（fork 檔正在寫）：重播旗標沒跟著游標留下來的話，
    // 剩下那半份重播會在下一次被當成新用量收進去
    const fkDir = tempDir('vi-usage-fork-')
    const fkFile = path.join(fkDir, 'rollout-fork.jsonl')
    fs.writeFileSync(fkFile, `${JSON.stringify({
      type: 'session_meta', timestamp: new Date().toISOString(), payload: { forked_from_id: 'parent' }
    })}\n${cxTokens()}\n`)
    const fkSource = { ...cxSource, roots: [fkDir] }
    const fkCursors = {}
    const fk1 = []
    await scan.scanSource(fkSource, fkCursors, (event) => fk1.push(event), 0)
    ok('重播段落第一次掃不計', fk1.length === 0, String(fk1.length))
    fs.appendFileSync(fkFile, `${cxTokens()}\n`)
    const fk2 = []
    await scan.scanSource(fkSource, fkCursors, (event) => fk2.push(event), 0)
    ok('重播旗標跨次留著（增量也不計）', fk2.length === 0, String(fk2.length))
    fs.appendFileSync(fkFile, `${JSON.stringify({
      type: 'turn_context', payload: { model: 'gpt-5.6-sol' }
    })}\n${cxTokens()}\n`)
    const fk3 = []
    await scan.scanSource(fkSource, fkCursors, (event) => fk3.push(event), 0)
    ok('turn_context 之後的新用量照收', fk3.length === 1 && fk3[0].model === 'gpt-5.6-sol', String(fk3.length))
    removeTree(fkDir)

    // session 檔從 sessions/ 搬進 archived_sessions/：游標若認絕對路徑，
    // 搬完整份從 0 重讀、整個 session 的用量算兩次。keyOf 給「跟著檔案走」的 key
    const mvLive = path.join(tmp, 'live'), mvArch = path.join(tmp, 'archived')
    fs.mkdirSync(mvLive, { recursive: true })
    fs.mkdirSync(mvArch, { recursive: true })
    const mvFile = path.join(mvLive, 'rollout-move-11111111-2222-3333-4444-555555555555.jsonl')
    fs.writeFileSync(mvFile, `${JSON.stringify({
      type: 'session_meta', timestamp: new Date().toISOString(), payload: { model: 'gpt-5.6-sol' }
    })}\n${cxTokens()}\n`)
    const mvSource = {
      provider: 'codex',
      roots: [mvLive, mvArch],
      match: (name) => name.startsWith('rollout-'),
      native: 'codex',
      keyOf: (f) => path.basename(f)
    }
    const mvCursors = {}
    const mv1 = []
    await scan.scanSource(mvSource, mvCursors, (event) => mv1.push(event), 0)
    ok('搬移前算到 1 筆', mv1.length === 1, String(mv1.length))
    ok('游標 key 用穩定身分（不是路徑）', Object.keys(mvCursors).join(',') === 'codex:rollout-move-11111111-2222-3333-4444-555555555555.jsonl', Object.keys(mvCursors).join(','))
    fs.renameSync(mvFile, path.join(mvArch, path.basename(mvFile)))
    const mv2 = []
    await scan.scanSource(mvSource, mvCursors, (event) => mv2.push(event), 0)
    ok('搬到 archived 後不重複計算', mv2.length === 0, String(mv2.length))
    scan.pruneCursors(mvCursors)
    ok('搬到 archived 後清游標仍保留新路徑', Object.keys(mvCursors).length === 1
      && mvCursors[Object.keys(mvCursors)[0]].path === path.join(mvArch, path.basename(mvFile)))

    // Codex 把舊 session 壓成 .jsonl.zst：讀得到、壓縮前讀過的不重算、壓縮檔沒變就不重讀
    // Claude resume／fork 把舊訊息複製進新 session 檔：別的檔算過的不再算（同一輪、跨輪都要擋）
    const rsDir = path.join(tmp, 'resume')
    fs.mkdirSync(rsDir, { recursive: true })
    const rsLine = (id) => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, model: 'claude-opus-5', usage: { input_tokens: 1, output_tokens: 1 } } })
    fs.writeFileSync(path.join(rsDir, 'a.jsonl'), `${rsLine('msg_r1')}\n`)
    fs.writeFileSync(path.join(rsDir, 'b.jsonl'), `${rsLine('msg_r1')}\n${rsLine('msg_r2')}\n`)
    const rsSource = { provider: 'claude', roots: [rsDir], match: (name) => name.endsWith('.jsonl'), native: 'claude', keyOf: (f) => path.basename(f) }
    const rsCursors = {}
    const rs1 = []
    await scan.scanSource(rsSource, rsCursors, (event) => rs1.push(event), 0)
    ok('同一輪兩個檔有同一則訊息只算一次', rs1.length === 2, String(rs1.length))
    fs.writeFileSync(path.join(rsDir, 'c.jsonl'), `${rsLine('msg_r2')}\n${rsLine('msg_r3')}\n`)
    const rs2 = []
    await scan.scanSource(rsSource, rsCursors, (event) => rs2.push(event), 0)
    ok('之後新出現的 fork 檔不重算舊訊息', rs2.length === 1, String(rs2.length))
    // 逐檔記帳：事件帶出是哪個檔的，游標改寫時 contrib 要留著（由 index.js 維護）
    rsCursors['claude:a.jsonl'].contrib = ['kept']
    fs.appendFileSync(path.join(rsDir, 'a.jsonl'), `${rsLine('msg_r4')}\n`)
    const rsKeys = []
    await scan.scanSource(rsSource, rsCursors, (event, key) => rsKeys.push(key), 0)
    ok('事件帶出來源檔的游標 key', rsKeys.join() === 'claude:a.jsonl', rsKeys.join())
    ok('游標改寫時 contrib 留著', rsCursors['claude:a.jsonl'].contrib?.[0] === 'kept')
    removeTree(rsDir)

    // OpenCode：還在跑的訊息先停，不讓游標跳過它；放了一天以上沒完成的當作放棄
    const ocFile = path.join(tmp, 'opencode.db')
    const { DatabaseSync } = require('node:sqlite')
    const ocDb = new DatabaseSync(ocFile)
    ocDb.exec('CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)')
    const ocNow = Date.now()
    const ocRow = (ts, completed) => ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(String(ts), 's', ts, ts, JSON.stringify({
      role: 'assistant', modelID: 'm-test', cost: 0.1, tokens: { input: 5, output: 1, cache: {} }, time: completed ? { created: ts, completed: ts + 1 } : { created: ts }
    }))
    ocRow(ocNow - 3 * 86400_000, false) // 放棄的
    ocRow(ocNow - 60_000, true)
    ocRow(ocNow - 30_000, false) // 還在跑
    ocRow(ocNow - 10_000, true)
    ocDb.close()
    const dbSources = require(path.join(ROOT, 'src/main/codeusage/db-sources.js'))
    const ocEvents = dbSources.readOpencode(0, ocFile)
    ok('OpenCode 停在還在跑的訊息前', ocEvents.length === 2 && ocEvents[1].ts === ocNow - 60_000, ocEvents.map((e) => e.ts - ocNow).join())

    // Antigravity CLI（agy.rs）：protobuf 用量、只有編號的模型補名稱、全 0 的最後一筆先壓著
    const pbVarint = (n) => { const out = []; while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128) } return [...out, n] }
    const pb = (f, v) => typeof v === 'number' ? [...pbVarint(f * 8), ...pbVarint(v)] : [...pbVarint(f * 8 + 2), ...pbVarint(v.length), ...v]
    const pbMsg = (...parts) => Buffer.from(parts.flat())
    const agyRow = (usage, withName) => pbMsg(pb(1, pbMsg(
      pb(2, Buffer.alloc(200_000)), pb(3, 7), pb(4, pbMsg(...usage.map(([f, n]) => pb(f, n)))),
      ...(withName ? [pb(19, Buffer.from('gemini-x'))] : []),
      pb(20, pbMsg(pb(1, Buffer.from('last_step_index')), pb(2, Buffer.from('1'))))
    )))
    const agyRoot = path.join(tmp, 'agy')
    fs.mkdirSync(path.join(agyRoot, 'conversations'), { recursive: true })
    const agyDb = new DatabaseSync(path.join(agyRoot, 'conversations', '11111111-2222-3333-4444-555555555555.db'))
    agyDb.exec('CREATE TABLE gen_metadata (idx integer, data blob, PRIMARY KEY (idx)); CREATE TABLE steps (idx integer, metadata blob, PRIMARY KEY (idx))')
    agyDb.prepare('INSERT INTO steps VALUES (1, ?)').run(pbMsg(pb(1, pbMsg(pb(1, Math.floor(ocNow / 1000))))))
    const agyInsert = agyDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
    agyInsert.run(1, agyRow([[2, 100], [5, 50], [9, 3], [10, 20]], true))
    agyInsert.run(2, agyRow([[2, 10]], false))
    agyInsert.run(3, agyRow([], true))
    agyDb.close()
    const agy = await dbSources.readAntigravityCli({ root: agyRoot, idx: {}, sig: {}, models: {} })
    const agyFile = agy.files[0]
    const agyFirst = agyFile?.events[0]
    ok('Antigravity CLI 用量欄位對得上',
      agyFirst?.input === 100 && agyFirst.cacheRead === 50 && agyFirst.reasoning === 3 && agyFirst.output === 20 && agyFirst.ts === Math.floor(ocNow / 1000) * 1000,
      JSON.stringify(agyFirst))
    ok('Antigravity CLI 只有編號的那筆補上名稱', agyFile?.events[1]?.model === 'gemini-x' && agy.models['7'] === 'gemini-x')
    ok('Antigravity CLI 還在跑的最後一筆不推游標', agyFile?.idx === 2 && agyFile.sig === '', `${agyFile?.idx} ${agyFile?.sig}`)

    const zsDir = path.join(tmp, 'zst')
    fs.mkdirSync(zsDir, { recursive: true })
    const zsPlain = path.join(zsDir, 'rollout-zst-11111111-2222-3333-4444-555555555555.jsonl')
    const zsBody = `${JSON.stringify({
      type: 'session_meta', timestamp: new Date().toISOString(), payload: { model: 'gpt-5.6-sol' }
    })}\n${cxTokens()}\n`
    fs.writeFileSync(zsPlain, zsBody)
    const zsSource = { ...mvSource, roots: [zsDir], keyOf: (f) => path.basename(f).replace(/\.zst$/, '') }
    const zsCursors = {}
    const zs1 = []
    await scan.scanSource(zsSource, zsCursors, (event) => zs1.push(event), 0)
    fs.writeFileSync(`${zsPlain}.zst`, require('zlib').zstdCompressSync(Buffer.from(zsBody)))
    const zsBoth = []
    await scan.scanSource(zsSource, zsCursors, (event) => zsBoth.push(event), 0)
    fs.unlinkSync(zsPlain)
    const zs2 = []
    await scan.scanSource(zsSource, zsCursors, (event) => zs2.push(event), 0)
    const zs3 = []
    await scan.scanSource(zsSource, zsCursors, (event) => zs3.push(event), 0)
    ok('壓縮前算到 1 筆', zs1.length === 1, String(zs1.length))
    ok('壓縮中兩份並存不重算', zsBoth.length === 0, String(zsBoth.length))
    ok('壓成 .zst 後不重算', zs2.length === 0, String(zs2.length))
    ok('壓縮檔沒變就不重讀', zs3.length === 0 && Object.values(zsCursors)[0]?.packed > 0, String(zs3.length))
    const zsFresh = []
    await scan.scanSource(zsSource, {}, (event) => zsFresh.push(event), 0)
    ok('全新掃描讀得到 .zst 內容', zsFresh.length === 1 && zsFresh[0].model === 'gpt-5.6-sol', String(zsFresh.length))
    removeTree(zsDir)

    // 檔案不見了 → 游標清掉
    fs.unlinkSync(path.join(mvArch, path.basename(mvFile)))
    scan.pruneCursors(mvCursors)
    ok('搬移後檔案不見時游標清掉', Object.keys(mvCursors).length === 0)

    fs.unlinkSync(cxFile)
    fs.unlinkSync(file)
    scan.pruneCursors(cursors)
    ok('檔案不見時游標清掉', Object.keys(cursors).length === 0)

    removeTree(tmp)
  }

  asyncSections = run()
}

asyncSections
  .catch((error) => {
    failed++
    console.log(`  FAIL 非同步測試拋錯 — ${error && error.message}`)
  })
  .then(() => {
    removeTree(parseDir)
    console.log(`\n${passed} passed, ${failed} failed`)
    process.exit(failed === 0 ? 0 : 1)
  })
