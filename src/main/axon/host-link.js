'use strict'

const path = require('path')
const { utilityProcess } = require('electron')
const { withPathLinux } = require('../ccswitch/cli-install-linux')
const { isLinux, isWindows } = require('../platform')
const { fail } = require('../user-error')

/** 閒這麼久就收掉代理程序，還 112 MB；對話都在檔案裡，下次再開 */
const IDLE_MS = 5 * 60 * 1000

/**
 * 從桌面圖示開的 App 環境比終端機少：Linux 補 nvm／volta／~/.local/bin（macOS 在 main.js 開頭補過了），
 * 沒有語系時中文會變亂碼（例如 macOS 的 pbcopy），跟內建終端機用同一個預設。
 */
function hostEnv() {
  if (isWindows) return process.env
  const env = isLinux ? withPathLinux(process.env) : process.env
  return env.LANG ? env : { ...env, LANG: 'en_US.UTF-8' }
}

/**
 * 代理程序（host.mjs）的連線：要用才開、閒置收掉、當掉通知。
 * @param {{ agentDir: string, onEvent: (event: any) => void, onRpc: (request: any) => Promise<any>, onCrash: () => void, isBusy: () => boolean }} deps
 */
function createHostLink({ agentDir, onEvent, onRpc, onCrash, isBusy }) {
  let child = null
  let nextId = 0
  let idleTimer = null
  /** @type {Map<number, { resolve: Function, reject: Function }>} */
  const waiting = new Map()

  function rest() {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => { if (isBusy()) rest(); else stop() }, IDLE_MS)
    idleTimer.unref?.()
  }

  async function onMessage(from, data) {
    if (data.event) return onEvent(data)
    if (data.rpc) {
      const reply = await Promise.resolve().then(() => onRpc(data)).then((result) => ({ result }), (error) => {
        if (!error?.userMessage) console.error('[axon]', data.method, error?.message || error)
        return { error: error?.userMessage || '做不到，電腦那邊出錯了' }
      })
      if (child === from) child.postMessage({ rpc: data.rpc, ...reply })
      return undefined
    }
    const wait = waiting.get(data.id)
    waiting.delete(data.id)
    return data.error ? wait?.reject(fail('AXON_HOST', data.error)) : wait?.resolve(data.result)
  }

  function start() {
    const next = utilityProcess.fork(path.join(__dirname, 'host.mjs'), [agentDir], { serviceName: 'Axon', env: hostEnv(), stdio: ['ignore', 'ignore', 'pipe'] })
    next.stderr?.on('data', (chunk) => console.error(String(chunk).trimEnd().slice(0, 2000)))
    next.on('message', (data) => { void onMessage(next, data) })
    next.once('exit', () => {
      if (child !== next) return
      child = null
      for (const { reject } of waiting.values()) reject(fail('AXON_HOST', '助手程式突然關掉了，再送一次就會接著做'))
      waiting.clear()
      onCrash()
    })
    child = next
  }

  function request(op, payload) {
    if (!child) start()
    rest()
    return new Promise((resolve, reject) => {
      const id = ++nextId
      waiting.set(id, { resolve, reject })
      child.postMessage({ id, op, ...payload })
    })
  }

  function stop() {
    clearTimeout(idleTimer)
    const old = child
    child = null
    old?.kill()
  }

  return { request, stop, running: () => Boolean(child) }
}

module.exports = { createHostLink }
