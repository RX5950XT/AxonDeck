'use strict'

/**
 * 對外連線與信任邊界：上游說什麼都不能原樣漏給畫面、本機代理轉來轉去內容不變、
 * 手機連線被動過手腳一定解不開、更新沒下載完絕不安裝。全部打本機假上游，不連網。
 * 用法：node scripts/test-network.js
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const Module = require('node:module')
const path = require('node:path')
const { fc, property, run } = require('./lib/property')
const { tempDir } = require('./lib/test-temp')

const MAIN = path.join(__dirname, '..', 'src', 'main')
const main = (name) => require(path.join(MAIN, name))

// 這些模組只拿 electron 來問資料夾與版本；換成假的就能在 node 裡跑
const userData = tempDir('network-')
const electron = { app: { isPackaged: true, getPath: () => userData, getVersion: () => '1.0.0', on() {} }, shell: { openExternal: async () => {} } }
const fakeUpdater = { handlers: {}, on(name, fn) { this.handlers[name] = fn } }
const load = Module._load
Module._load = function (request, parent, ...rest) {
  if (request === 'electron') return electron
  if (request === 'electron-updater') return { autoUpdater: fakeUpdater }
  // Mac 沒有開發者簽章會改走「手動下載」，這裡要測的是自動那條
  if (request === 'child_process' && parent?.filename?.endsWith('updater.js')) return { spawnSync: () => ({ stderr: 'Authority=Developer ID Application: x' }) }
  return load.call(this, request, parent, ...rest)
}

const SECRET = 'sk-SECRET-0123456789'
const quiet = async (fn) => {
  const { error, warn, log } = console
  const lines = []
  console.error = console.warn = console.log = (...args) => lines.push(args.map(String).join(' '))
  try { return { value: await fn(), lines } } finally { Object.assign(console, { error, warn, log }) }
}

// ===== 錯誤不外洩 =====
const { makeInvoke } = main('ipc-invoke')
property('視窗呼叫主程式：不是主視窗一律不執行；沒核准的錯誤原文不會送出去', [fc.boolean(), fc.option(fc.string({ minLength: 1 })), fc.option(fc.string({ minLength: 1 })), fc.boolean(), fc.jsonValue()], async (trusted, code, userMessage, fails, data) => {
  let ran = false
  const invoke = makeInvoke({ isMainSender: () => trusted, forbidden: '不行', message: '失敗了' })
  const result = await invoke({}, () => {
    ran = true
    if (fails) throw Object.assign(new Error(SECRET), { code, userMessage })
    return data
  })
  assert.equal(ran, trusted)
  assert.equal(result.ok, trusted && !fails)
  if (result.ok) assert.deepEqual(result.data, data)
  else assert.ok(result.error.code && !JSON.stringify(result).includes(SECRET))
})

/** 各種會打外部服務的功能：`ask(上游回應)` 之後畫面上看得到的所有文字 */
const settings = { asrApiUrl: 'https://up.example/v1', asrApiKey: SECRET, asrModelId: 'x/whisper', translator: 'cloud', translateProviderId: 'p', translateModelId: 'x/m', chatProviders: [{ id: 'p', name: '測試', apiUrl: 'https://up.example/v1', apiKey: SECRET, models: ['x/m'], imageModels: [] }] }
const store = { get: (key, fallback) => settings[key] ?? fallback }
const messageOf = (promise) => promise.then(() => '', (error) => error.message)
const usage = (file, name, env) => async () => {
  const logs = []
  const account = await main(`usage/${file}`)[name]({ homeDir: userData, env: { [env]: SECRET }, nowMs: 0, fetchImpl: globalThis.fetch, log: (line) => logs.push(line) })
  assert.ok(account.notes.trim())
  return JSON.stringify([account, logs])
}
const hf = async (service) => {
  const handlers = {}
  main('hfmodels/ipc').registerHfModelsIpc({ ipcMain: { handle: (name, fn) => { handlers[name] = fn } }, service, isMainSender: () => true })
  return (await handlers['hfmodels:preview']({}, 'owner/repo', 'x')).error.message
}
const SERVICES = {
  雲端語音辨識: () => messageOf(main('cloud-asr').transcribeAudio({ buffer: Buffer.from('x'), format: 'wav', store })),
  雲端翻譯: () => { main('chat').setStore(store); return messageOf(main('local-llm').translate(store, '今天天氣很好。', 'en')) },
  // 走真的 IPC 那一關：兩種問法，一種有自己的說明、一種把原始錯誤直接丟出來
  'Hugging Face': () => {
    const hub = main('hfmodels/hub')
    hub.setToken(SECRET)
    return hf({ preview: () => hub.peekFile('owner/repo', 'model.gguf') })
  },
  本機模型: () => hf({ preview: async () => { throw new Error(await (await globalThis.fetch()).text()) } }),
  'OpenCode 額度': usage('opencode', 'syncOpenCode', 'OPENCODE_API_KEY'),
  'Ollama 額度': usage('ollama', 'syncOllama', 'OLLAMA_API_KEY'),
  'Command Code 額度': usage('commandcode', 'syncCommandCode', 'COMMAND_CODE_API_KEY')
}
// 429 與 5xx 會等一下再重試，時鐘調快才跑得完
const fast = async (fn) => {
  const real = globalThis.setTimeout
  globalThis.setTimeout = (cb, _ms, ...args) => real(cb, 0, ...args)
  try { return await fn() } finally { globalThis.setTimeout = real }
}
property('外部服務出錯：不管回什麼，畫面與日誌都有說明，而且看不到對方的原文與金鑰', [
  fc.constantFrom(...Object.keys(SERVICES)), fc.integer({ min: 400, max: 599 }), fc.string(), fc.constantFrom('text', 'json', 'offline')
], async (name, status, noise, shape) => {
  const real = globalThis.fetch
  const leak = `${noise}<<upstream>>${SECRET}`
  globalThis.fetch = async () => {
    if (shape === 'offline') throw new Error(leak)
    return new Response(shape === 'json' ? JSON.stringify({ error: { message: leak } }) : leak, { status })
  }
  try {
    const { value, lines } = await quiet(() => fast(SERVICES[name]))
    assert.ok(value.trim(), '沒有任何說明')
    for (const text of [value, ...lines]) assert.ok(!text.includes(SECRET) && !text.includes('<<upstream>>'), text)
  } finally {
    globalThis.fetch = real
  }
}, { runs: 150 })

const PART = fc.constantFrom('a', 'B9', '.', '..', '/', '_', '-', '?', '#', '%2e', '\\', ' ', '@', ':')
const NAME = fc.oneof(fc.array(PART, { maxLength: 8 }).map((p) => p.join('')), fc.string())
property('Hugging Face 的專案名與檔名：放行的接進網址後，一定還在那個專案底下', [NAME, NAME], (id, file) => {
  const hub = main('hfmodels/hub')
  if (hub.isRepoId(id)) assert.equal(new URL(`https://huggingface.co/api/models/${id}`).pathname, `/api/models/${id}`)
  if (hub.isRepoPath(file)) {
    const url = new URL(`https://huggingface.co/o/r/resolve/main/${file}`)
    assert.ok(url.host === 'huggingface.co' && url.pathname.startsWith('/o/r/resolve/main/') && !url.search && !url.hash)
  }
}, { runs: 2000 })

// ===== 本機代理：協定互轉 =====
const convert = main('ccswitch/gateway/convert')
const TEXT = fc.string().filter((s) => !s.includes('§'))
const BLOCK = fc.oneof(
  TEXT.map((text) => ({ type: 'text', text })),
  TEXT.map((text) => ({ type: 'thinking', thinking: `§想${text}`, signature: 's' })),
  fc.record({ type: fc.constant('tool_use'), id: fc.string(), name: fc.string(), input: fc.jsonValue() }),
  fc.record({ type: fc.constant('tool_result'), tool_use_id: fc.string(), content: TEXT }),
  fc.constantFrom({ type: 'base64', media_type: 'image/png', data: 'AAAA' }, { type: 'url', url: 'http://evil.example/x.png' }).map((source) => ({ type: 'image', source }))
)
const MESSAGE = fc.record({ role: fc.constantFrom('user', 'assistant'), content: fc.oneof(TEXT, fc.array(BLOCK, { maxLength: 6 })) })
property('對話換協定：工具呼叫一個不漏、順序不變；思考內容不外送；不替人去抓網路圖片', fc.array(MESSAGE, { maxLength: 6 }), (messages) => {
  const ids = (type, key) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === type).map((b) => b[key])
  const responses = convert.toResponsesRequest({ messages }, 'm')
  const chat = convert.toChatRequest({ messages }, 'm')
  const calls = (type) => responses.input.filter((item) => item.type === type).map((item) => item.call_id)
  assert.deepEqual([calls('function_call'), calls('function_call_output')], [ids('tool_use', 'id'), ids('tool_result', 'tool_use_id')])
  assert.deepEqual(chat.messages.flatMap((m) => m.tool_calls || []).map((c) => c.id), ids('tool_use', 'id'))
  assert.deepEqual(chat.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ids('tool_result', 'tool_use_id'))
  assert.ok(!/§想|evil\.example/.test(JSON.stringify([responses, chat])))
}, { runs: 300 })

const { schema: SCHEMA } = fc.letrec((tie) => ({
  schema: fc.oneof({ depthSize: 'small' }, fc.jsonValue({ maxDepth: 1 }), fc.dictionary(
    fc.oneof(fc.constantFrom(...convert.SCHEMA_KEYS, '$schema', '__proto__'), fc.string()),
    fc.oneof(tie('schema'), fc.dictionary(fc.string(), tie('schema'), { maxKeys: 3 })), { maxKeys: 6 }))
}))
property('工具的參數格式：清過之後每一層只剩上游認得的欄位，再清一次不變', SCHEMA.map((s) => JSON.parse(JSON.stringify(s ?? null))), (raw) => {
  const walk = (node) => {
    for (const key of Object.keys(node)) assert.ok(convert.SCHEMA_KEYS.has(key), key)
    const inner = ['properties', '$defs', 'definitions', 'anyOf', 'oneOf', 'allOf'].map((key) => node[key]).filter((value) => value && typeof value === 'object')
    for (const child of [...inner.flatMap(Object.values), node.items]) if (child && typeof child === 'object') walk(child)
  }
  const once = convert.sanitizeSchema(raw)
  assert.ok(once.type)
  walk(once)
  assert.deepEqual(convert.sanitizeSchema(JSON.parse(JSON.stringify(once))), once)
}, { runs: 500 })

/** 真的開本機代理，後面接一個照 `reply` 回話的假 Grok；Antigravity 與 ChatGPT 都當作沒登入 */
const KEY = 'local-key'
const upstream = { seen: [], reply: null }
let proxy = null
function startProxy() {
  const server = main('agy/server')
  const mock = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', async () => {
      upstream.seen.push({ url: req.url, auth: req.headers.authorization })
      const { status, text, args, cut } = upstream.reply
      if (status !== 200) { res.writeHead(status); return void res.end(`<<upstream>>${SECRET}`) }
      if (req.url !== '/responses') return void res.end(JSON.stringify({ data: [{ id: 'grok-9', api_backend: 'responses' }] }))
      const name = JSON.parse(raw).tools?.[0]?.name
      const item = { type: 'function_call', id: 'f', call_id: 'c', name }
      const events = [
        ...text.map((delta) => ({ type: 'response.output_text.delta', delta })),
        ...(name ? [{ type: 'response.output_item.added', output_index: 0, item }, { type: 'response.function_call_arguments.delta', item_id: 'f', delta: args },
          { type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: args } }] : []),
        { type: 'response.completed', response: { id: 'r', object: 'response', status: 'completed', output: [], usage: { input_tokens: 12, output_tokens: 3 } } }
      ]
      const body = Buffer.from(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
      // 網路愛怎麼切就怎麼切，中文字切成兩半也要接得回來
      for (let at = 0; at < body.length; at += cut) {
        res.write(body.subarray(at, at + cut))
        await new Promise(setImmediate)
      }
      res.end()
    })
  })
  return new Promise((resolve) => mock.listen(0, '127.0.0.1', async () => {
    main('grokproxy/logs').init({ userDataPath: userData })
    // 要比暫存資料夾的清理更早關，不然檔案還被占著刪不掉
    process.prependListener('exit', () => main('grokproxy/logs').close())
    const nobody = { acquire: async () => { throw Object.assign(new Error('x'), { code: 'NO_CREDENTIAL' }) }, invalidate() {} }
    main('grokproxy/server').configureUpstream({ baseUrl: `http://127.0.0.1:${mock.address().port}`, credential: { acquire: async () => ({ token: 'tok', accountId: '' }), invalidate() {} } })
    main('gptproxy/server').configureUpstream({ baseUrl: 'http://127.0.0.1:9', credential: nobody })
    server.configureUpstream({ baseUrl: 'http://127.0.0.1:9', readCredential: async () => '' })
    const started = await server.start({ port: 0, apiKey: KEY, logBodies: false })
    assert.ok(started.ok)
    resolve(server.status().port)
  }))
}
const TOOL = { name: 'weather', parameters: { type: 'object' } }
const CLIENTS = {
  '/v1/chat/completions': (base, tools) => ({ ...base, messages: [{ role: 'user', content: 'hi' }], ...(tools && { tools: [{ type: 'function', function: TOOL }] }) }),
  '/v1/messages': (base, tools) => ({ ...base, max_tokens: 9, messages: [{ role: 'user', content: 'hi' }], ...(tools && { tools: [{ name: TOOL.name, input_schema: TOOL.parameters }] }) }),
  '/v1/responses': (base, tools) => ({ ...base, input: 'hi', ...(tools && { tools: [{ type: 'function', ...TOOL }] }) })
}
/** 串流逐格、非串流整包，都整理成「全部文字」與「工具參數」 */
function answerOf(raw, stream) {
  const rows = stream
    ? raw.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)))
    : [JSON.parse(raw)]
  const pick = (get) => rows.map(get).filter((v) => typeof v === 'string').join('')
  return {
    text: pick((r) => r.choices?.[0]?.delta?.content ?? r.choices?.[0]?.message?.content ?? (r.delta?.type === 'text_delta' ? r.delta.text : undefined)
      ?? (r.type === 'response.output_text.delta' ? r.delta : undefined) ?? (Array.isArray(r.content) ? r.content.map((b) => b.text || '').join('') : undefined)),
    args: pick((r) => (r.choices?.[0]?.delta?.tool_calls ?? r.choices?.[0]?.message?.tool_calls)?.[0]?.function?.arguments ?? r.delta?.partial_json
      ?? (r.type === 'response.function_call_arguments.delta' ? r.delta : undefined)
      ?? (Array.isArray(r.content) && r.content.some((b) => b.type === 'tool_use') ? JSON.stringify(r.content.find((b) => b.type === 'tool_use').input) : undefined))
  }
}
property('本機代理：三種協定、串流與否，文字與工具參數都原封不動；金鑰不對進不來；上游出錯不漏原文；不是它的模型不會送錯家', [
  fc.constantFrom(...Object.keys(CLIENTS)), fc.boolean(), fc.boolean(), fc.array(fc.string({ unit: 'grapheme', minLength: 1 }), { minLength: 1, maxLength: 4 }),
  fc.dictionary(fc.string(), fc.string({ unit: 'grapheme' }), { maxKeys: 3 }), fc.constantFrom(200, 200, 200, 401, 402, 403, 429, 500), fc.integer({ min: 1, max: 200 }), fc.constantFrom('ok', 'ok', 'ok', 'key', 'model')
], async (url, stream, tools, text, args, status, cut, twist) => {
  proxy ||= startProxy()
  const port = await proxy
  Object.assign(upstream, { seen: [], reply: { status, text, args: JSON.stringify(args), cut } })
  const response = await fetch(`http://127.0.0.1:${port}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${twist === 'key' ? 'nope' : KEY}` },
    body: JSON.stringify(CLIENTS[url]({ model: twist === 'model' ? 'claude-sonnet-4-5' : 'grok-9', stream }, tools))
  })
  const raw = await response.text()
  assert.ok(!raw.includes(SECRET) && !raw.includes('<<upstream>>'))
  const asked = upstream.seen.filter((row) => row.url === '/responses')
  if (twist === 'key') return void assert.deepEqual([response.status, asked.length], [401, 0])
  // Responses 協定只有 Grok 會講，別家的模型名由它換成自己的
  if (twist === 'model' && url !== '/v1/responses') return void assert.deepEqual([response.status, asked.length], [503, 0])
  if (status !== 200) return void assert.ok(response.status >= 400 && response.status !== 401 && response.status !== 403, String(response.status))
  assert.equal(response.status, 200)
  assert.ok(asked.every((row) => row.auth === 'Bearer tok'))
  if (url === '/v1/responses' && !stream) return void assert.equal(JSON.parse(raw).status, 'completed')
  const got = answerOf(raw, stream)
  assert.equal(got.text, text.join(''))
  if (tools) assert.deepEqual(JSON.parse(got.args), JSON.parse(upstream.reply.args))
}, { runs: 120 })

// ===== 手機連線 =====
const noise = main('remote/noise')
const { pack, createUnpacker } = main('remote/codec')
const BYTES = (length) => fc.uint8Array({ minLength: length, maxLength: length }).map((b) => Buffer.from(b))
property('手機連線：兩邊講的對方都聽得懂；動過一個位元、重送、配對碼不對，一律解不開', [BYTES(32), BYTES(32), BYTES(32), fc.array(fc.uint8Array({ maxLength: 300 }), { minLength: 1, maxLength: 5 }), fc.nat(), fc.nat(7)], (phoneKey, deskKey, psk, talk, at, bit) => {
  const phone = noise.keyPair(phoneKey)
  const desk = noise.keyPair(deskKey)
  fc.pre(!phone.public.equals(desk.public))
  const flip = (sealed) => { const bad = Buffer.from(sealed); bad[at % bad.length] ^= 1 << bit; return bad }
  const opening = noise.start(phone, desk.public, psk)
  assert.throws(() => noise.answer(desk, flip(opening.message)).reply(psk))
  const hello = noise.answer(desk, opening.message)
  assert.ok(hello.phone.equals(phone.public))
  const wrong = Buffer.from(psk)
  wrong[0] ^= 1
  assert.throws(() => noise.start(phone, desk.public, psk).finish(hello.reply(wrong).message))
  const host = noise.answer(desk, opening.message).reply(psk)
  const client = opening.finish(host.message)
  for (const [from, to] of [[client.send, host.receive], [host.send, client.receive]]) {
    for (const words of talk) {
      const sealed = from.encrypt(Buffer.from(words))
      assert.throws(() => to.decrypt(flip(sealed)))
      assert.deepEqual(to.decrypt(sealed), Buffer.from(words))
      assert.throws(() => to.decrypt(sealed), '重送的不該收')
    }
  }
}, { runs: 60 })

/** https://github.com/haskell-cryptography/cacophony 的 Noise_IKpsk2_25519_AESGCM_SHA256：手機那份是 Kotlin 寫的，兩邊都照官方答案才接得上 */
const OFFICIAL = {
  prologue: '4a6f686e2047616c74', psk: '54686973206973206d7920417573747269616e20706572737065637469766521',
  phone: 'e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1', desk: '4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893',
  phoneOnce: '893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a', deskOnce: 'bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b',
  say: ['4c756477696720766f6e204d69736573', '4d757272617920526f746862617264', '462e20412e20486179656b', '4361726c204d656e676572'],
  wire: [
    'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79445a1baf339186d7867062b0dd31f5de322d370165d217939b2b7ed9e2bae7840458ea65c2ce1554e0e8077fe7334c4bd514c658fd04d97b86d216f58f59714a7e24144155045c8f36bed85a2cb0fd9af7',
    '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088432fe8d675e949799d2a968211a66cc7ba2b0f4cad8eda3c2bd37eae737bbf88',
    '38cbf3835c78b7802df0dd0d9640ff8575debd0cb61cfb52590da1', 'ffc365ff6955fc66c5d809b31ac995f812c5770bd29f0df12f0ffd'
  ]
}
property('手機連線的加密跟官方標準一字不差', fc.constant(OFFICIAL), (v) => {
  const hex = (value) => Buffer.from(value, 'hex')
  const [phone, desk, phoneOnce, deskOnce] = [v.phone, v.desk, v.phoneOnce, v.deskOnce].map((key) => noise.keyPair(hex(key)))
  const say = v.say.map(hex)
  const opening = noise.start(phone, desk.public, hex(v.psk), { prologue: hex(v.prologue), payload: say[0], ephemeral: phoneOnce })
  const host = noise.answer(desk, opening.message, { prologue: hex(v.prologue), payload: say[1], ephemeral: deskOnce }).reply(hex(v.psk))
  const client = opening.finish(host.message)
  assert.deepEqual([opening.message, host.message, client.send.encrypt(say[2]), host.send.encrypt(say[3])].map((b) => b.toString('hex')), v.wire)
}, { runs: 1 })

property('手機訊息：再長都切得開、接得回來，圖片位元組也不變', fc.array(fc.record({ data: fc.jsonValue(), long: fc.nat(200_000), bytes: fc.uint8Array() }), { maxLength: 4 }), (messages) => {
  const unpack = createUnpacker()
  for (const { data, long, bytes } of messages) {
    const filler = Array.from({ length: long >> 3 }, (_, i) => (i * 2654435761 >>> 0).toString(36)).join('')
    const results = pack({ data, filler, bytes }).map(unpack)
    assert.ok(results.slice(0, -1).every((row) => row === undefined))
    const expected = { data: JSON.parse(JSON.stringify(data)), filler, bytes: { $b64: Buffer.from(bytes).toString('base64') } }
    assert.deepEqual(JSON.parse(JSON.stringify(results.at(-1))), expected)
  }
}, { runs: 60 })

// ===== 更新 =====
process.resourcesPath = userData
fs.writeFileSync(path.join(userData, 'app-update.yml'), 'provider: github\n')
process.env.APPIMAGE = '/x.AppImage'
const EVENT = fc.constantFrom('check', 'checking-for-update', 'update-available', 'update-not-available', 'download-progress', 'update-downloaded', 'error', 'quit', 'shutdown', 'restart')
property('更新：沒下載完絕不安裝、關機途中絕不安裝、關掉自動就不自己下載；錯誤原文不外洩', [fc.boolean(), fc.boolean(), fc.array(EVENT, { maxLength: 15 })], async (packaged, auto, events) => {
  electron.app.isPackaged = packaged
  const calls = { install: 0, quit: 0, check: 0 }
  Object.assign(fakeUpdater, {
    handlers: {}, autoDownload: undefined,
    async checkForUpdates() { calls.check += 1 }, async downloadUpdate() {},
    install() { calls.install += 1; return true }, quitAndInstall() { calls.quit += 1 }
  })
  delete require.cache[require.resolve(path.join(MAIN, 'updater.js'))]
  const updater = main('updater')
  updater.configure({ autoUpdate: auto, onStatus() {} })
  const { lines } = await quiet(async () => {
    await updater.check()
    for (const event of events) {
      const before = { ...calls }
      const ready = packaged && updater.status().state === 'downloaded'
      if (event === 'check') await updater.check()
      else if (event === 'restart') assert.equal(updater.quitAndInstall(), ready)
      else if (event === 'quit' || event === 'shutdown') assert.equal(updater.installOnQuit(event === 'shutdown'), ready && auto && event === 'quit')
      else fakeUpdater.handlers[event]?.(event === 'error' ? new Error(SECRET) : { version: '9.9.9', percent: 42 })
      if (!ready) assert.deepEqual([calls.install, calls.quit], [before.install, before.quit])
      assert.ok(!JSON.stringify(updater.status()).includes(SECRET))
      assert.ok(typeof updater.status().message === 'string')
    }
  })
  assert.ok(!lines.join().includes(SECRET))
  if (packaged) assert.deepEqual([fakeUpdater.autoDownload, fakeUpdater.autoInstallOnAppQuit, fakeUpdater.disableDifferentialDownload], [auto, false, true])
  else assert.deepEqual([calls.check, updater.status().state], [0, 'unsupported'])
}, { runs: 300 })

run()
