'use strict'

/**
 * 只有手機用得到的功能（`remote:*`）：跟對話、看終端機畫面、開新對話、傳檔、供應商。
 * 其餘直接走電腦畫面在用的那批 IPC（`policy.js` 列出來的）。
 */

const transcript = require('./transcript')
const { firstWords, startFlags } = require('./launch')
const { modelsOf } = require('./models')
const brain = require('./brain')
const agents = require('../workspace/agents')
const { fail } = require('../user-error')

/** 終端機現在是哪一段對話；還沒綁上（剛開的 Codex）就回 null 等下一次 */
function terminalSpot(id) {
  let known = null
  return async () => {
    const meta = await require('../terminal/store').get(id)
    if (!meta) return null
    const agent = meta.claudeSessionId && !meta.agentSessionId ? 'claude' : meta.preset
    const sessionId = meta.agentSessionId || meta.claudeSessionId
    if (!sessionId || !agents.AGENTS[agent]) return null
    if (known?.sessionId === sessionId && Date.now() - known.at < 60000) return known
    return (known = { agent, sessionId, found: await find(meta.cwd, agent, sessionId), at: Date.now() })
  }
}

async function find(cwd, agent, sessionId) {
  try { return await agents.findSessionFile(cwd, agent, sessionId) } catch (error) {
    const owned = agents.ownedConversation(agent, sessionId)
    if (owned) return owned
    if (error?.code === 'SESSION_NOT_FOUND') throw Object.assign(error, { code: 'ENOENT' })
    throw error
  }
}

/** 接續之前先看這段對話是不是正開在別的視窗；兩份一起跑會搶著改同一份檔案、寫同一份紀錄 */
async function onlyOnce(agent, sessionId) {
  if (agent !== 'claude' || !sessionId) return
  if (await require('../terminal/agent-processes').claudeInUse(agents.claudeHomes(), String(sessionId))) {
    throw fail('SESSION_IN_USE', '這段對話正開在電腦的另一個視窗，在這裡接著講會變成兩個同時做。先關掉那一個，或開新對話。')
  }
}

/**
 * @param {{ screens: any, files: any, terminal: () => any, workspace: () => any, providers: () => Promise<any>,
 *   welcome: () => Promise<any>, call: (channel: string, link: any, args: any[]) => Promise<any>, setTheme: (theme: string) => any,
 *   voice: () => { start: (threadId: string, emit: (payload: any) => void) => Promise<any>, stop: (emit: any) => any, audio: (emit: any, b64: string) => any, type: (text: string, name: string, look: () => Promise<any>) => Promise<any> } }} deps
 */
function createMethods({ screens, files, terminal, workspace, providers, welcome, call, setTheme, voice }) {
  /** @type {Map<any, { stop: () => void, spot: () => Promise<any> }>} */
  const follows = new Map()

  function unfollow(link) {
    follows.get(link)?.stop()
    follows.delete(link)
  }

  async function follow(link, target) {
    unfollow(link)
    let spot
    if (typeof target?.terminal === 'string') spot = terminalSpot(target.terminal)
    else {
      const project = await projectOf(target?.project)
      const found = await find(project.path, target.agent, target.session)
      spot = async () => ({ agent: target.agent, sessionId: target.session, found })
      // 找檔案的空檔可能已經斷線，或又換看另一段：舊的那份不收掉會一直讀下去
      if (!link.open) return false
      unfollow(link)
    }
    const tag = String(target?.tag || '')
    follows.set(link, { spot, stop: transcript.follow({ locate: spot, onTurns: (payload) => link.event('remote:turns', { ...payload, tag }) }) })
    return true
  }

  async function projectOf(id) {
    const project = (await workspace().listProjects()).find((row) => row.id === id)
    if (!project) throw fail('NO_PROJECT', '找不到這個專案')
    return project
  }

  async function create(link, { projectId, preset, resume }) {
    const project = projectId ? await projectOf(projectId) : null
    const made = await call('terminal:create', link, [{
      preset, ...(project ? { projectId: project.id, cwd: project.path } : {}), ...(resume ? { agentSessionId: String(resume) } : {})
    }])
    if (!made?.ok) throw fail(made?.error?.code || 'NO_TERMINAL', made?.error?.message || '終端機開不起來')
    return made.data
  }

  /** 沒在跑的終端機一打開就會接續舊對話，先確定別處沒開著 */
  async function wakeable(link, session) {
    const rows = await call('terminal:list', link, [])
    const state = (rows?.data || []).find((row) => row.id === session.id)?.state
    if (!['running', 'idle'].includes(state)) await onlyOnce(session.preset, session.agentSessionId || session.claudeSessionId)
  }

  /** 每條連線最後一次說要看（或不看了）哪一格 @type {WeakMap<any, object>} */
  const wanted = new WeakMap()
  function unwatch(link) {
    wanted.delete(link)
    screens.unwatch(link)
  }

  async function watch(link, id, cols, rows) {
    const mine = {}
    wanted.set(link, mine)
    const session = await require('../terminal/store').get(String(id))
    if (session) await wakeable(link, session)
    // 檢查的空檔手機已經離開或斷線：這時才佔住寬度，電腦那格會一直是手機的窄度
    if (wanted.get(link) !== mine || !link.open) return null
    return screens.watch(link, id, cols, rows)
  }

  /** OpenCode 開畫面時不能指定模型：舊對話先換好，新對話先開好一段，再接上去 @returns {Promise<string | undefined>} 要接續的對話 */
  async function openCodeReady({ preset, projectId, resume }, model, effort) {
    if (preset !== 'opencode' || !model) return resume
    const api = require('./opencode-api')
    if (!resume) return api.createSession((await projectOf(projectId)).path, model, effort)
    await api.switchModel(String(resume), model, effort)
    return resume
  }

  async function metaOf(id) {
    const meta = await require('../terminal/store').get(String(id))
    if (!meta) throw fail('NO_TERMINAL', '這個工作階段已經不在了')
    return meta
  }

  /** 開一顆新終端機並送出第一句；`resume` 是要接續的舊對話，`terminal` 是已經有、但還沒跑起來的那顆 */
  async function start(link, { terminal: existing, model, effort, ultra, fast, text, cols, rows, ...asked } = {}) {
    const old = existing ? await metaOf(existing) : null
    const resume = await openCodeReady(old ? { preset: old.preset, projectId: old.projectId, resume: old.agentSessionId } : asked, old && !old.agentSessionId ? '' : model, effort)
    const wanted = { ...asked, resume }
    if (!existing) await onlyOnce(wanted.preset, wanted.resume)
    const session = old || await create(link, wanted)
    if (existing) await wakeable(link, session)
    const { command } = await terminal().openSession(session.id, Number(cols) || 120, Number(rows) || 32, startFlags(session.preset, model, effort))
    const words = { command, before: brain.afterStart(session.preset, { ultra, fast }), text: typeof text === 'string' ? text.trim().slice(0, 100000) : '' }
    if (words.command || words.text || words.before.length) {
      void firstWords(terminal(), session, words).catch((error) => {
        console.warn('[remote] 第一句沒送出去：', error?.code || error?.message)
        link.event('remote:unsent', { id: session.id, text: words.text })
      })
    }
    return session
  }

  /** 正在用手機跟 Axon 講話的連線，與送聲音回去的那條路 @type {Map<any, (payload: any) => void>} */
  const calls = new Map()
  /** 助理面板叫出來那一刻的手機畫面 */
  const lookOf = (link) => () => link.ask('look', {}, 8000)
  function hangUp(link) {
    const emit = calls.get(link)
    calls.delete(link)
    if (emit) voice().stop(emit)
    return true
  }
  async function dial(link, threadId, options) {
    hangUp(link)
    const emit = (payload) => link.event('axon:voice', payload)
    calls.set(link, emit)
    const result = await voice().start(String(threadId || 'daily'), emit, link.sender.phone?.name, options?.look === true ? lookOf(link) : null).catch((error) => { if (calls.get(link) === emit) calls.delete(link); throw error })
    // 接通前手機就斷線了：不收掉會一直開著計費
    if (!link.open) hangUp(link)
    return result
  }

  const own = {
    'remote:welcome': () => welcome(),
    'remote:theme': (link, theme) => setTheme(theme),
    'remote:follow': follow,
    'remote:unfollow': (link) => { unfollow(link); return true },
    'remote:earlier': async (link, before) => {
      const spot = await follows.get(link)?.spot()
      if (!spot || !Number.isSafeInteger(before)) return { turns: [], before: null }
      const page = await transcript.page(spot.found, spot.agent, before)
      return { session: spot.sessionId, turns: page.turns, before: page.before }
    },
    'remote:watch': watch,
    'remote:unwatch': (link) => { unwatch(link); return true },
    'remote:size': (link, cols, rows) => screens.resize(link, cols, rows),
    'remote:start': start,
    'remote:models': (link, agent) => modelsOf(String(agent)),
    'remote:brain': async (link, { terminal: id, project, agent, session } = {}) => brain.now(id ? await metaOf(id) : { cwd: (await projectOf(project)).path, preset: String(agent), agentSessionId: String(session || '') }),
    'remote:setBrain': async (link, id, picked) => brain.change(terminal(), await metaOf(id), picked),
    // 只收「哪幾個要列出來」，名稱、網址、金鑰留在電腦上改
    'remote:openCodeModels': (link, id, models) => require('../ccswitch').saveOpenCodeProvider({
      id: String(id), models: (Array.isArray(models) ? models : []).map((row) => ({ id: String(row?.id), visible: Boolean(row?.visible) }))
    }),
    'remote:voiceStart': dial,
    'remote:voiceStop': hangUp,
    'remote:assistSend': (link, text) => voice().type(text, link.sender.phone?.name, lookOf(link)),
    'remote:voiceAudio': (link, data) => { const emit = calls.get(link); return Boolean(emit && voice().audio(emit, data)) },
    'remote:uploadBegin': (link, name) => files.begin(name),
    'remote:uploadPart': (link, id, data) => files.append(id, data),
    'remote:uploadEnd': (link, id) => files.finish(id),
    'remote:fetch': async (link, projectId, relPath, offset) => {
      const { resolveExisting } = require('../workspace/files')
      return files.fetch(resolveExisting((await projectOf(projectId)).path, String(relPath || '')), offset)
    },
    'remote:fetchPath': (link, file, offset) => {
      if (typeof file !== 'string' || !require('path').isAbsolute(file) || /[\0\r\n]/.test(file)) throw fail('BAD_PATH', '這個檔案路徑不對')
      return files.fetch(file, offset)
    },
    'remote:providers': async () => (await providers()).list(),
    'remote:saveProvider': async (link, row) => (await providers()).save(row),
    'remote:removeProvider': async (link, id) => (await providers()).remove(id)
  }

  return {
    start, spotOf: terminalSpot,
    has: (method) => Object.hasOwn(own, method),
    run: (link, method, args) => own[method](link, ...args),
    leave(link) {
      hangUp(link)
      unfollow(link)
      unwatch(link)
    }
  }
}

module.exports = { createMethods }
