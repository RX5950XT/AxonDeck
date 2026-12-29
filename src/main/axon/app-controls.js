'use strict'

/**
 * Axon 開關 App 各功能的那一層：手勢滑鼠、降噪、虛擬背景、額度顯示、反向代理、開機啟動、更新、AI 設定。
 * 各模組回報的形狀不一樣，這裡只挑看得懂又不含金鑰的欄位（反向代理的 API key、MCP 的環境變數不給）。
 */

const os = require('os')
const { fail } = require('../user-error')

const KINDS = {
  mcp: { list: 'listMcp', set: 'toggleMcp', homes: 'mcpHomesList' },
  skills: { list: 'listSkills', set: 'setSkillEnabled', homes: 'skillHomes' },
  plugins: { list: 'listPlugins', set: 'setPluginEnabled', homes: 'mcpHomesList' },
  agents: { list: 'listAgents', set: 'setAgentEnabled', homes: 'mcpHomesList' }
}
const PLATFORMS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }

/** 有沒有真的改到：各模組會把不合格的值直接丟掉，這裡要講出來 */
const mustAccept = (config, key, value) => {
  if (JSON.stringify(config?.[key]) !== JSON.stringify(value)) throw fail('BAD_VALUE', `「${key}」不能設成這個值，現在是 ${JSON.stringify(config?.[key])}`)
  return config[key]
}

/** 只給要改的欄位就好：物件類的跟原本的合起來 */
const merged = (old, value) => (old && typeof old === 'object' && !Array.isArray(old) && value && typeof value === 'object' ? { ...old, ...value } : value)

/**
 * @param {{ version: string, hands: () => any, studio: () => any, usage: () => any, agy: () => Promise<any>, ccswitch: () => any,
 *   updater: () => any, askUnsaved: () => boolean, remote: () => any, startup: { get: () => any, set: (on: boolean) => any } }} deps
 */
function createAppControls(deps) {
  const studioScope = (kind) => ({
    read: async () => {
      const { config, supported, ready, problem } = (await deps.studio().status())[kind]
      return { ...config, supported, ready, problem }
    },
    write: async (key, value) => {
      await deps.studio().configure(kind, { [key]: value })
      const row = (await deps.studio().status())[kind]
      const saved = mustAccept(row.config, key, value)
      if (key === 'enabled' && value && row.problem) throw fail('STUDIO_PROBLEM', String(row.problem.message || row.problem))
      return saved
    }
  })

  const scopes = {
    hands: {
      read: async () => { const row = await deps.hands().status(); return { enabled: row.phase !== 'off', ...row.config, supported: row.supported } },
      write: async (key, value) => {
        const hands = deps.hands()
        if (key !== 'enabled') return mustAccept((await hands.configure({ [key]: value })).config, key, value)
        if (value === true) await hands.start()
        else await hands.stop()
        return hands.live
      }
    },
    mic: studioScope('mic'),
    camera: studioScope('camera'),
    usage: {
      read: async () => (await deps.usage().load()).settings,
      write: async (key, value) => {
        const { settings } = await deps.usage().load()
        return (await deps.usage().saveSettings({ ...settings, [key]: merged(settings[key], value) })).settings[key]
      }
    },
    proxy: {
      read: async () => { const row = await (await deps.agy()).status(); return { enabled: Boolean(row.running), port: row.port, logBodies: row.logBodies, baseUrl: row.baseUrl } },
      write: async (key, value) => {
        const agy = await deps.agy()
        if (key === 'enabled') await (value === true ? agy.start() : agy.stop())
        else {
          const { port, logBodies } = await scopes.proxy.read()
          await agy.saveSettings({ port, logBodies, [key]: value })
        }
        return (await scopes.proxy.read())[key]
      }
    },
    startup: {
      read: async () => { const row = await deps.startup.get(); return { enabled: row.openAtLogin, supported: row.supported } },
      write: async (_key, value) => {
        const row = await deps.startup.set(value === true)
        if (!row.supported) throw fail('UNSUPPORTED', '這一份 AxonDeck（預覽版）不能設定開機啟動')
        return row.openAtLogin
      }
    }
  }

  const updateState = () => { const { state, version, message, currentVersion, percent } = deps.updater().status(); return { currentVersion, state, newVersion: version, percent, message } }

  async function update(action) {
    if (action === 'check') { await deps.updater().check(); return updateState() }
    if (action !== 'install') return updateState()
    if (deps.updater().status().state !== 'downloaded') throw fail('NOT_READY', '還沒有下載好的新版，先用 check')
    if (deps.askUnsaved()) throw fail('UNSAVED', '編輯器裡有還沒存的檔案，請使用者先存')
    // 先讓這句回答送出去，再關掉重開
    setTimeout(() => deps.updater().quitAndInstall(), 5000)
    return { ok: true, note: '5 秒後會關掉 AxonDeck、裝好再打開' }
  }

  /** 問「怎麼用」時一起附上的現況：哪一版、哪些功能開著 */
  async function state() {
    const quiet = (job) => Promise.resolve().then(job).catch(() => null)
    const [phone, proxy] = await Promise.all([quiet(() => deps.remote().status()), quiet(() => scopes.proxy.read())])
    return {
      version: deps.version, platform: PLATFORMS[process.platform] || process.platform, osRelease: os.release(), update: updateState().state,
      phone: phone ? { enabled: phone.enabled, connection: phone.state, devices: phone.devices.map(({ name, online }) => ({ name, online })) } : null,
      hands: Boolean(deps.hands().live), proxy: Boolean(proxy?.enabled)
    }
  }

  const kindOf = (kind) => {
    if (!Object.hasOwn(KINDS, kind)) throw fail('BAD_KIND', `kind 只能是 ${Object.keys(KINDS).join('、')}`)
    return KINDS[kind]
  }

  const aiSetup = {
    async list(kind, home) {
      const how = kindOf(kind)
      const found = await deps.ccswitch()[how.list](home)
      const rows = Array.isArray(found) ? found : Object.values(found || {}).find(Array.isArray) || []
      return { kind, home, homes: deps.ccswitch()[how.homes]().map((row) => row.id), items: rows.map(({ id, name, description, enabled }) => ({ id, ...(name && name !== id ? { name } : {}), enabled, ...(description ? { about: String(description).slice(0, 80) } : {}) })) }
    },
    set: async (kind, home, id, on) => deps.ccswitch()[kindOf(kind).set](home, id, on)
  }

  return { read: (scope) => scopes[scope].read(), write: (scope, key, value) => scopes[scope].write(key, value), state, update, aiSetup }
}

module.exports = { createAppControls }
