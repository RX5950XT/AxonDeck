'use strict'

/**
 * Claude Code 工作台的門面（Main Process）。
 *
 * 模型來源／OpenCode 設定／MCP／CLI 版本各自成模組，這裡只負責串起來與注入依賴，
 * 讓 `ipc.js` 有一個扁平的介面可以逐一列舉（比照 `agy/index.js`）。
 */

const path = require('path')
const { randomBytes } = require('crypto')
const claudeSettings = require('./claude-settings')
const providers = require('./providers')
const mcp = require('./mcp')
const mcpHomes = require('./mcp-homes')
const mcpCheck = require('./mcp-check')
const skills = require('./skills')
const agents = require('./agents')
const plugins = require('./plugins')
const loaded = require('./loaded')
const cliVersion = require('./cli-version')
const { fail } = require('../user-error')
const gateway = require('./gateway/server')
const opencodeModels = require('./opencode-models')

/** 閘道預設監聽埠；被別的程式佔走就往後找，找到的記下來 */
const DEFAULT_GATEWAY_PORT = 8791
const PORT_TRIES = 10
const TEST_TIMEOUT_MS = 60_000

let configured = false
/** main 注入的 AGY 反代載入器（晚載：AGY 會開 SQLite，沒用到不該跟著一起載） */
let loadAgy = null

/**
 * @param {{ userDataPath: string, getCloudProviders: () => Promise<Array<object>>, getAgy?: () => Promise<object>, trashItem?: (file: string) => Promise<void> }} options
 */
function configure({ userDataPath, getCloudProviders, getAgy, trashItem }) {
  if (configured) return
  configured = true
  if (typeof getAgy === 'function') loadAgy = getAgy
  claudeSettings.configure({ backupDir: path.join(userDataPath, 'claude-backup') })
  agents.configure({ trashItem })
  skills.configure({ trashItem })
  mcp.configure(providers.getStore)
  mcpHomes.configure({ getStore: providers.getStore })
  providers.configure({ getCloudProviders, getAgy: readyAgy })
}

/** @type {string} */
let gatewayKey = ''

/**
 * 讀（必要時產生）閘道金鑰。**每台機器一把**，存在自己的 store，不進 `STORE_ALLOWLIST`。
 * settings.json 裡的金鑰是不是這把，就是「Claude Code 現在是不是用我們的模型設定」的唯一判準。
 * @returns {Promise<string>}
 */
async function ensureGatewayKey() {
  if (gatewayKey) return gatewayKey
  const store = await providers.getStore()
  let key = store.get('gatewayKey', '')
  if (typeof key !== 'string' || key.length < 32) {
    key = randomBytes(24).toString('base64url')
    store.set('gatewayKey', key)
  }
  gatewayKey = key
  return key
}

/** 正在啟動反向代理；同時好幾個請求只開一次 @type {Promise<any> | null} */
let agyStarting = null

/**
 * Claude Code 用到反向代理的模型時問它的位址與金鑰；沒開就順手開起來。開不起來回 null。
 * @returns {Promise<{ running: boolean, baseUrl: string, apiKey: string } | null>}
 */
async function readyAgy() {
  if (!loadAgy) return null
  try {
    const agy = await loadAgy()
    if (agy.endpoint().running) return agy.endpoint()
    const started = await (agyStarting ||= agy.start().finally(() => { agyStarting = null }))
    if (!started?.ok) console.warn('[ccswitch] 反向代理沒開起來：', started?.error || 'unknown')
    return agy.endpoint()
  } catch (error) {
    console.warn('[ccswitch] 反向代理啟動失敗：', error?.code || 'unknown')
    return null
  }
}

/** 啟動閘道；埠被佔用就換下一個 @returns {Promise<{ baseUrl: string, apiKey: string }>} */
async function startGateway() {
  const apiKey = await ensureGatewayKey()
  if (!gateway.status().running) {
    const store = await providers.getStore()
    const first = Number(store.get('gatewayPort', DEFAULT_GATEWAY_PORT)) || DEFAULT_GATEWAY_PORT
    for (let port = first; ; port++) {
      try {
        await gateway.start({ port, apiKey, resolveModel: providers.resolveModel, listModels: providers.listModels })
        if (port !== first) store.set('gatewayPort', port)
        break
      } catch (error) {
        const taken = error?.code === 'EADDRINUSE' || error?.code === 'EACCES'
        if (!taken || port >= first + PORT_TRIES) throw fail('GATEWAY_START_FAILED', '本機閘道啟動失敗，連接埠都被佔用了')
      }
    }
  }
  return { baseUrl: gateway.status().baseUrl, apiKey }
}

/** @returns {Promise<void>} */
function stopGateway() {
  return gateway.stop()
}

// ===== Claude Code 的模型來源 =====

function catalog() {
  return { mcpTemplates: mcp.TEMPLATES }
}

/** settings.json 現在指向誰：`official` 官方訂閱、`models` 模型設定、`external` 別的工具改的 */
async function activeSource() {
  const { env, baseUrl } = claudeSettings.readManagedEnv()
  if (env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_AUTH_TOKEN === await ensureGatewayKey()) return 'models'
  return baseUrl ? 'external' : 'official'
}

/** 給畫面的現況；`auto` 是三格都沒選時會用的那顆 */
async function claudeSource() {
  const { selection, list } = await providers.readSelection()
  return {
    active: await activeSource(),
    gatewayRunning: gateway.status().running,
    selection,
    auto: providers.slotOf(selection, list, 'opus')?.model || '',
    providers: list.map(({ id, name, models }) => ({ id, name, models }))
  }
}

/** 把三格寫進 settings.json；內容一樣就不寫 */
async function applyModels() {
  const { selection, list } = await providers.readSelection()
  if (!list.length) throw fail('MISSING_MODEL', '設定頁「模型設定」還沒有可以用的對話模型')
  const env = claudeSettings.sanitizeEnv(providers.envFor(selection, list, await startGateway()))
  const live = claudeSettings.readManagedEnv().env
  const same = Object.keys(live).length === Object.keys(env).length && Object.keys(env).every((key) => live[key] === env[key])
  if (!same) claudeSettings.applyEnv(env)
}

/**
 * 切換來源。閘道跟著走：開在寫檔前、關在寫檔後，寫失敗時舊的那邊還連得上。
 * @param {unknown} source
 */
async function activateClaude(source) {
  if (source === 'models') await applyModels()
  else if (source === 'official') {
    claudeSettings.applyEnv({})
    await stopGateway()
  } else throw fail('UNKNOWN_SOURCE', '不認得的來源')
  return claudeSource()
}

/** 存三格的選擇；正在用就立刻套用 @param {unknown} raw */
async function saveClaudeModels(raw) {
  await providers.saveSelection(raw)
  await syncClaudeModels()
  return claudeSource()
}

/** 模型設定改過（改名、刪模型）：正在用的話把 settings.json 對齊；選過的都不在了就先不動，畫面會提示 */
async function syncClaudeModels() {
  if (await activeSource() !== 'models') return
  const { selection, list } = await providers.readSelection()
  if (list.length && !selection.lost) await applyModels()
}

/** App 啟動時呼叫：Claude Code 正在用模型設定就把閘道開起來，不然重開 App 之後會連不上 */
async function autoStartGateway() {
  const store = await providers.getStore()
  const pending = store.get('claudePending') === true
  if (!pending && await activeSource() !== 'models') return
  await startGateway()
  if (pending) {
    await applyModels()
    store.delete('claudePending')
  } else await syncClaudeModels()
}

/** 三格實際會用到的模型各送一句話，走完整條路（閘道 → 供應商） */
async function testClaudeModels() {
  const { selection, list } = await providers.readSelection()
  if (!list.length) throw fail('MISSING_MODEL', '設定頁「模型設定」還沒有可以用的對話模型')
  const wasRunning = gateway.status().running
  const { baseUrl, apiKey } = await startGateway()
  try {
    const env = providers.envFor(selection, list, { baseUrl, apiKey })
    const names = [...new Set(Object.entries(env).filter(([key]) => key.endsWith('_MODEL')).map(([, name]) => name))]
    return await Promise.all(names.map((name) => testModel(baseUrl, apiKey, name)))
  } finally {
    if (!wasRunning && await activeSource() !== 'models') await stopGateway()
  }
}

/** @param {string} baseUrl @param {string} apiKey @param {string} model */
async function testModel(baseUrl, apiKey, model) {
  const startedAt = Date.now()
  const done = (ok, error = '') => ({ model: model.replace(/\[1m\]$/, ''), ok, error, ms: Date.now() - startedAt })
  try {
    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'ping' }] }),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS)
    })
    const payload = await response.json().catch(() => null)
    if (response.ok) return done(payload?.type === 'message', payload?.type === 'message' ? '' : '回應看不懂')
    const message = payload?.error?.message
    return done(false, typeof message === 'string' ? message.slice(0, 200) : `HTTP ${response.status}`)
  } catch (error) {
    return done(false, error?.name === 'TimeoutError' ? '太久沒有回應' : '連線失敗')
  }
}

// ===== OpenCode 的模型設定 =====

/** @param {boolean} withCatalog */
const openCodeConfig = (withCatalog) => opencodeModels.read(withCatalog === true)
/** @param {object} req */
const saveOpenCodeProvider = (req) => opencodeModels.saveProvider(req)
/** @param {string} id */
const removeOpenCodeProvider = (id) => opencodeModels.removeProvider(id)
/** @param {string} id @param {boolean} enabled */
const setOpenCodeProviderEnabled = (id, enabled) => opencodeModels.setProviderEnabled(id, enabled === true)
/** @param {string} model */
const setOpenCodeModel = (model) => opencodeModels.setDefaultModel(model)

/** 改完設定，「還會載入什麼」的舊答案就不準了 @template T @param {() => T | Promise<T>} work @returns {Promise<T>} */
async function changed(work) {
  try {
    return await work()
  } finally {
    loaded.forget()
  }
}

// ===== MCP（四家；不帶 home 視同 claude，舊呼叫照樣能動） =====

/** @param {string} [home] */
function mcpHomesList() {
  return mcpHomes.homes()
}

/** @param {string} [home] */
function listMcp(home) {
  return mcpHomes.list(home || 'claude')
}

/** @param {string} home @param {string} id @param {object} spec @param {boolean} enabled */
function saveMcp(home, id, spec, enabled) {
  return changed(() => mcpHomes.upsert(home || 'claude', id, spec, enabled !== false))
}

/** @param {string} home @param {string} id @param {boolean} enabled */
function toggleMcp(home, id, enabled) {
  return changed(() => mcpHomes.toggle(home || 'claude', id, enabled))
}

/** @param {string} home @param {string} id */
function deleteMcp(home, id) {
  return changed(() => mcpHomes.remove(home || 'claude', id))
}

// ===== Skills 與全域記憶檔 =====

/** @returns {Array<object>} */
function skillHomes() {
  return skills.homes().map((row) => ({ ...row, skillsDir: row.dir }))
}

/** @param {string} home */
function listSkills(home) {
  return skills.list(home)
}

/** @param {string} home @param {string} name */
function readSkill(home, name) {
  return skills.read(home, name)
}

/** @param {string} home @param {string} name @param {boolean} enabled */
function setSkillEnabled(home, name, enabled) {
  return changed(() => skills.setEnabled(home, name, enabled))
}

/** @param {string} home @param {string} name @param {boolean} enabled */
function deleteSkill(home, name, enabled) {
  return changed(() => skills.remove(home, name, enabled === true))
}

/** @param {string} home */
function memoryFiles(home) {
  return skills.memoryFiles(home)
}

/** @param {string} home @param {string} file */
function readMemory(home, file) {
  return skills.readMemory(home, file)
}

/** @param {string} home @param {string} file @param {string} content */
function writeMemory(home, file, content) {
  return skills.writeMemory(home, file, content)
}

/** @param {string} home @param {string} file @param {string} content */
function syncRules(home, file, content) {
  return skills.syncRules(home, file, content)
}

/** @returns {string} 規則檔與設定檔的舊版放哪裡 */
function memoryBackupDir() {
  return skills.memoryBackupDir()
}

// ===== 子代理 =====

/** @param {string} home */
function listAgents(home) {
  return agents.list(home)
}

/** @param {string} home @param {string} id */
function readAgent(home, id) {
  return agents.read(home, id)
}

/** @param {string} home @param {{ name: string, description: string, prompt: string }} req */
function createAgent(home, req) {
  return changed(() => agents.create(home, req))
}

/** @param {string} home @param {string} id @param {string} content */
function updateAgent(home, id, content) {
  return changed(() => agents.update(home, id, content))
}

/** @param {string} home @param {string} id @param {boolean} enabled */
function setAgentEnabled(home, id, enabled) {
  return changed(() => agents.setEnabled(home, id, enabled === true))
}

/** @param {string} home @param {string} id */
function deleteAgent(home, id) {
  return changed(() => agents.remove(home, id))
}

// ===== 外掛 =====

/** @param {string} home */
function listPlugins(home) {
  return plugins.list(home)
}

/** @param {string} home @param {string} id */
function readPlugin(home, id) {
  return plugins.read(home, id)
}

/** @param {string} home @param {string} id @param {boolean} enabled */
function setPluginEnabled(home, id, enabled) {
  return changed(() => plugins.setEnabled(home, id, enabled === true))
}

/** @param {string} home @param {string} spec */
function installPlugin(home, spec) {
  return changed(() => plugins.install(home, spec))
}

/** @param {string} home @param {string} id */
function removePlugin(home, id) {
  return changed(() => plugins.remove(home, id))
}

// ===== 從別處載入的（唯讀） =====

/** @param {string} home @param {string} kind skills／agents／mcp／hooks */
function listLoaded(home, kind) {
  return loaded.list(home, kind)
}

/** @param {string} home @param {string} kind @param {string} id */
function readLoaded(home, kind, id) {
  return loaded.read(home, kind, id)
}

// ===== CLI 版本 =====

function checkVersions() {
  return cliVersion.checkAll()
}

/** @param {string} key */
function runCliTask(key) { return cliVersion.runTask(key) }
function cliTaskStatus(key) { return cliVersion.taskStatus(key) }

module.exports = {
  configure,
  stopGateway,
  // 關 App 時收掉還在跑的 MCP 連線測試（stdio 伺服器是子程序）；不能掛在 stopGateway：切回官方訂閱也會關閘道
  stopMcpChecks: () => mcpCheck.shutdown(),
  autoStartGateway,
  catalog,
  claudeSource,
  activateClaude,
  saveClaudeModels,
  syncClaudeModels,
  testClaudeModels,
  openCodeConfig,
  saveOpenCodeProvider,
  removeOpenCodeProvider,
  setOpenCodeProviderEnabled,
  setOpenCodeModel,
  mcpHomesList,
  listMcp,
  saveMcp,
  toggleMcp,
  deleteMcp,
  skillHomes,
  listSkills,
  readSkill,
  setSkillEnabled,
  deleteSkill,
  memoryFiles,
  readMemory,
  writeMemory,
  syncRules,
  memoryBackupDir,
  listAgents,
  readAgent,
  createAgent,
  updateAgent,
  setAgentEnabled,
  deleteAgent,
  listPlugins,
  readPlugin,
  setPluginEnabled,
  installPlugin,
  removePlugin,
  listLoaded,
  readLoaded,
  checkVersions,
  runCliTask,
  cliTaskStatus
}
