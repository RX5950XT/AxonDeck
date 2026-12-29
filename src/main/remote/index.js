'use strict'

/**
 * 手機連線：電腦連到中繼站等手機進來，配對過的手機可以用 `policy.js` 列出的功能，電腦（Axon）也能請手機做事。
 *
 *   手機 ──加密──► 中繼站（只搬密文）──► relay-client ─► link（握手、收發）─► methods／registry（真的去做）
 */

const crypto = require('crypto')
const os = require('os')
const noise = require('./noise')
const vault = require('./vault')
const registry = require('./registry')
const { CHANNELS, EVENTS } = require('./policy')
const { connectRelay, hostKey } = require('./relay-client')
const { createLink } = require('./link')
const { createScreens } = require('./screens')
const { createFiles } = require('./files')
const { createMethods } = require('./methods')
const { createDeskAgents } = require('./desk-agents')
const { noteOutput, titleOf } = require('./launch')
const { fail } = require('../user-error')

const PAIR_MS = 5 * 60 * 1000
/** 做完會動到清單的功能：另一邊的畫面要重抓 */
const CHANGES = {
  terminals: ['terminal:create', 'terminal:rename', 'terminal:delete', 'terminal:kill'],
  projects: ['workspace:addDropped', 'workspace:addProject', 'workspace:renameProject', 'workspace:removeProject', 'workspace:reorderProjects',
    'workspace:createFolder', 'workspace:updateFolder', 'workspace:removeFolder', 'workspace:reorderFolders'],
  axon: ['axon:createChannel', 'axon:updateChannel', 'axon:removeChannel', 'axon:createCategory', 'axon:renameCategory', 'axon:removeCategory',
    'axon:toggleBookmark', 'axon:removeBookmark', 'axon:configure', 'axon:cancelSchedule', 'axon:tuneSchedule'],
  providers: ['store:set', 'remote:saveProvider', 'remote:removeProvider'],
  usage: ['usage:saveSettings', 'usage:redeemReset'],
  claude: ['ccswitch:activateClaude', 'ccswitch:saveClaudeModels', 'usage:claudeSwitch']
}
const CHANGED_BY = new Map(Object.entries(CHANGES).flatMap(([what, channels]) => channels.map((channel) => [channel, what])))
const b64url = (bytes) => Buffer.from(bytes).toString('base64url')

/**
 * @param {{ userDataPath: string, version: string, terminal: () => any, workspace: () => any, providers: () => Promise<any>,
 *   voice: () => any, theme: () => string, setTheme: (theme: string) => any, tellPages: (channel: string, payload: any) => void }} deps
 */
function createRemote(deps) {
  let relay = null
  let state = 'off'
  let pairing = null
  let identity = null
  let link = null
  let starting = Promise.resolve()
  /** 中繼站給的頻道 → 那條連線 @type {Map<number, any>} */
  const channels = new Map()
  /** 已經開好的手機：裝置 id → 連線與它回報的近況 @type {Map<string, { link: any, info: any }>} */
  const online = new Map()
  /** 終端機 id → 上次的狀態，用來判斷「剛做完」 */
  const agentStates = new Map()

  const screens = createScreens({ terminal: deps.terminal, tellPages: deps.tellPages })
  const methods = createMethods({
    ...deps, screens, files: createFiles(require('path').join(deps.userDataPath, 'phone-files')), welcome,
    call: (channel, from, args) => invoke(from, channel, args)
  })

  /** Axon 開終端機走的是同一條路，只是另一頭不是手機 */
  const axonLink = { sender: new registry.PhoneSender({ id: '', name: 'Axon' }), event: () => {} }
  const deskAgents = createDeskAgents({ start: (options) => methods.start(axonLink, options), spotOf: methods.spotOf, terminal: deps.terminal, workspace: deps.workspace })

  const publish = () => { void status().then((row) => deps.tellPages('remote:status', row)).catch(() => {}) }
  const broadcast = (channel, payload) => { for (const row of online.values()) row.link.event(channel, payload) }

  async function welcome() {
    return { name: os.hostname(), version: deps.version, platform: process.platform, theme: deps.theme(), home: os.homedir(), held: screens.heldSizes() }
  }

  async function invoke(from, channel, args) {
    const result = await registry.call(channel, from.sender, args)
    noteCall(channel, result, true)
    return result
  }

  function noteCall(channel, result, fromPhone = false, args = []) {
    if (!online.size && !fromPhone) return
    if (channel === 'store:set' && args[0] === 'theme') broadcast('remote:theme', deps.theme())
    if (channel === 'store:set' && args[0] !== 'cloudProviders') return
    const what = CHANGED_BY.get(channel)
    if (!what || result?.ok === false) return
    broadcast('remote:changed', { what })
    if (fromPhone) deps.tellPages('remote:changed', { what })
  }

  async function onCall(from, method, args) {
    if (methods.has(method)) {
      const result = await methods.run(from, method, args)
      noteCall(method, result, true)
      return result
    }
    if (!CHANNELS.has(method)) throw fail('NOT_ALLOWED', '這個功能要在電腦上用')
    return invoke(from, method, args)
  }

  /* ── 連線 ── */

  /** 陌生手機只有在配對畫面開著時才能進來 */
  function pskOf(devices, key) {
    const known = devices.find((row) => row.key === key.toString('base64'))
    if (known) {
      const psk = vault.secretOf(known.psk)
      return psk && { psk, pairing: false, device: known }
    }
    return pairing && pairing.until > Date.now() ? { psk: pairing.psk, pairing: true } : null
  }

  async function admit(mine, { phone, psk, pairing: isNew, device, hello }) {
    if (isNew) {
      // 一張 QR 只能配一支
      if (!pairing || !pairing.psk.equals(psk)) { mine.close(); return }
      pairing = null
    }
    const row = isNew ? await vault.addDevice({ key: phone, psk, hello }) : device
    if (!isNew) await vault.noteSeen(row.id, hello)
    if (!mine.open) return
    const old = online.get(row.id)
    mine.deviceId = row.id
    mine.sender.phone = { id: row.id, name: row.name }
    online.set(row.id, { link: mine, info: {} })
    old?.link.close()
    if (isNew) deps.tellPages('remote:paired', { id: row.id, name: row.name })
    publish()
  }

  function onNote(from, name, payload) {
    const row = online.get(from.deviceId)
    if (name !== 'info' || !row || typeof payload !== 'object') return
    const pick = (value, size) => (typeof value === 'string' ? value.slice(0, size) : undefined)
    row.info = { battery: Number.isFinite(payload.battery) ? payload.battery : undefined, charging: payload.charging === true, network: pick(payload.network, 40) }
    publish()
  }

  async function onOpen(chan) {
    const devices = await vault.devices()
    if (!relay || !link) return
    const mine = createLink({
      own: link,
      pskOf: (key) => pskOf(devices, key),
      write: (bytes) => relay?.send(chan, bytes),
      drop: () => { gone(chan, mine); relay?.kick(chan) },
      onOpen: (self, info) => {
        void admit(self, info).catch((error) => { console.warn('[remote] 手機進不來：', error?.code || error?.message); self.close() })
        return { name: os.hostname(), version: deps.version, platform: process.platform, theme: deps.theme() }
      },
      onCall, onNote
    })
    mine.sender = new registry.PhoneSender({ id: '', name: '' })
    const early = channels.get(chan)
    channels.set(chan, mine)
    for (const bytes of early || []) mine.feed(bytes)
  }

  function gone(chan, mine) {
    if (channels.get(chan) === mine) channels.delete(chan)
    methods.leave(mine)
    if (online.get(mine.deviceId)?.link !== mine) return
    online.delete(mine.deviceId)
    void vault.noteSeen(mine.deviceId).then(publish, () => {})
  }

  async function connect() {
    const config = await vault.settings()
    disconnect()
    if (!config.enabled || !config.host || !config.relayKey) { state = config.enabled ? 'unset' : 'off'; publish(); return }
    identity ||= await vault.identity()
    link = noise.keyPair(identity.link)
    relay = connectRelay({
      ...config, key: hostKey(identity.room),
      // 讀裝置清單要等一下，這中間先到的封包留著
      onOpen: (chan) => { channels.set(chan, []); void onOpen(chan).catch(() => relay?.kick(chan)) },
      onData: (chan, bytes) => {
        const mine = channels.get(chan)
        if (Array.isArray(mine)) { if (mine.length < 8) mine.push(Buffer.from(bytes)) } else mine?.feed(bytes)
      },
      onClose: (chan) => { const mine = channels.get(chan); channels.delete(chan); if (mine && !Array.isArray(mine)) mine.close() },
      onState: (next) => { state = next; publish() }
    })
  }

  function disconnect() {
    const old = relay
    relay = null
    old?.stop()
    for (const mine of [...channels.values()]) if (!Array.isArray(mine)) mine.close()
    channels.clear()
  }

  const restart = () => (starting = starting.then(connect, connect))

  /* ── 給設定頁 ── */

  async function status() {
    const [config, devices] = await Promise.all([vault.settings(), vault.devices()])
    return {
      enabled: config.enabled, address: config.host ? `${config.host}:${config.port}` : '', hasKey: Boolean(config.relayKey), state,
      pairing: pairing && pairing.until > Date.now() ? { until: pairing.until, code: pairing.code } : null,
      devices: devices.map(({ id, name, model, android, app, pairedAt, seenAt }) => ({ id, name, model, android, app, pairedAt, seenAt, online: online.has(id), info: online.get(id)?.info || null }))
    }
  }

  async function configure(patch) {
    await vault.configure(patch)
    await restart()
    return status()
  }

  async function pair() {
    const config = await vault.settings()
    if (!config.host || !config.relayKey) throw fail('NO_RELAY', '先填好中繼站位址與通行碼')
    if (!config.enabled) await configure({ enabled: true })
    identity ||= await vault.identity()
    const psk = crypto.randomBytes(32)
    const code = b64url(JSON.stringify({
      v: 1, h: config.host, p: config.port, r: b64url(hostKey(identity.room).room), k: b64url(noise.keyPair(identity.link).public), s: b64url(psk), n: os.hostname()
    }))
    pairing = { psk, until: Date.now() + PAIR_MS, code: `axondeck://pair?d=${code}` }
    publish()
    return status()
  }

  async function removeDevice(id) {
    await vault.removeDevice(id)
    online.get(id)?.link.close()
    publish()
    return status()
  }

  /* ── 事件與通知 ── */

  /** 做完、在等人回答：手機跳通知（App 開著又正在看那一格時，手機自己會略過） */
  async function noteAgent({ id, state: now, background, holding }) {
    const before = agentStates.get(id)
    agentStates.set(id, now)
    if (before !== 'working' || !online.size) return
    const kind = now === 'waiting' ? 'waiting' : now === 'idle' && !background && !holding ? 'done' : ''
    if (!kind) return
    const row = (await deps.terminal().listSessions()).find((item) => item.id === id)
    if (!row) return
    broadcast('notify', { kind, terminal: id, title: titleOf(row) })
  }

  function event(channel, payload) {
    if (channel === 'terminal:size') { screens.noteSize(payload.id, payload.cols, payload.rows); return }
    if (channel === 'terminal:data') { noteOutput(payload.id, String(payload.data || '')); screens.data(payload); return }
    if (channel === 'terminal:agent') void noteAgent(payload).catch(() => {})
    if (online.size && EVENTS.has(channel)) broadcast(channel, payload)
  }

  /** 沒指定就用唯一連著的那支；講得出名字才不會叫錯手機 @param {string} [wanted] 名字或 id */
  async function phone(wanted) {
    const devices = (await vault.devices()).filter((row) => online.has(row.id))
    const text = String(wanted || '').trim().toLowerCase()
    const found = text ? devices.filter((row) => row.id === wanted || `${row.name} ${row.model}`.toLowerCase().includes(text)) : devices
    if (!found.length) throw fail('NO_PHONE', text ? `沒有連著的手機叫「${wanted}」` : '現在沒有手機連著')
    if (found.length > 1) throw fail('WHICH_PHONE', `要指定哪一支：${found.map((row) => row.name).join('、')}`)
    return { ...found[0], ...online.get(found[0].id) }
  }

  return {
    start: restart,
    refresh: () => relay?.refresh(),
    shutdown: () => { state = 'off'; disconnect() },
    status, configure, pair, removeDevice,
    cancelPair: () => { pairing = null; publish(); return status() },
    renameDevice: async (id, name) => { await vault.renameDevice(id, name); publish(); return status() },
    takeBack: (id) => screens.takeBack(String(id)),
    heldSizes: () => screens.heldSizes(),
    ringDevice: async (id) => { await online.get(id)?.link.ask('ring', {}); return online.has(id) },
    event, broadcast, deskAgents,
    noteLocal: (channel, args, result) => noteCall(channel, result, false, args),
    askPhone: async (wanted, tool, args, timeoutMs) => { const row = await phone(wanted); return { name: row.name, value: await row.link.ask(tool, args, timeoutMs) } }
  }
}

module.exports = { createRemote }
