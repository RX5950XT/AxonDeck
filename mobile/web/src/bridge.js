/**
 * 跟手機外殼、跟電腦講話的唯一出入口。
 * - `desk(方法, ...參數)`：叫電腦做事，失敗丟出看得懂的錯誤。
 * - `native(名稱, ...參數)`：叫手機做事（震動、掃碼、權限），不等結果。
 * - `on(事件, 函式)`：電腦的事件與 `native:*`（外殼的事件）。
 */
const port = window.axonNative
const TIMEOUT_MS = 90 * 1000
const LOST = '跟電腦的連線斷了，連上後再試一次。'

/** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void, timer: number }>} */
const waiting = new Map()
/** @type {Map<string, Set<(payload: any) => void>>} */
const listeners = new Map()
/** App 本體與助理面板共用一條連線，回覆兩頁都收得到：編號錯開才不會認錯 */
let serial = location.pathname.endsWith('assist.html') ? 1e9 : 0

export const link = { state: 'off', welcome: null }

const problem = (message, code = '') => Object.assign(new Error(message), { code })

function finish(id, use) {
  const row = waiting.get(id)
  if (!row) return
  waiting.delete(id)
  clearTimeout(row.timer)
  use(row)
}

export function on(name, run) {
  if (!listeners.has(name)) listeners.set(name, new Set())
  listeners.get(name).add(run)
  return () => listeners.get(name).delete(run)
}

function emit(name, payload) {
  for (const run of listeners.get(name) || []) {
    try { run(payload) } catch (error) { console.error(name, error) }
  }
}

export function native(call, ...args) {
  port?.postMessage(JSON.stringify({ call, args }))
}

export function desk(method, ...args) {
  if (link.state !== 'ready') return Promise.reject(problem(link.state === 'waiting' ? '電腦的 AxonDeck 沒有開著。' : '還沒連上電腦。', 'OFFLINE'))
  const id = ++serial
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(id, () => reject(problem('電腦太久沒有回應，再試一次。', 'TIMEOUT'))), TIMEOUT_MS)
    waiting.set(id, { resolve, reject, timer })
    port.postMessage(JSON.stringify({ i: id, m: method, a: args }))
  }).then((value) => {
    // 走電腦畫面那批 IPC 的都包成 { ok, data | error }
    if (typeof value?.ok !== 'boolean') return value
    if (value.ok) return Object.hasOwn(value, 'data') ? value.data : value
    throw problem(value.error?.message || (typeof value.error === 'string' ? value.error : '') || value.message || '電腦沒有做成。', value.error?.code)
  })
}

/** 位元組在訊息裡是 `{ $b64 }` */
export function bytesOf(value) {
  const text = atob(value?.$b64 ?? value)
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index)
  return bytes
}

function setState({ state, welcome }) {
  const lost = link.state === 'ready' && state !== 'ready'
  Object.assign(link, { state, welcome: welcome || link.welcome })
  if (lost) for (const id of [...waiting.keys()]) finish(id, ({ reject }) => reject(problem(LOST, 'OFFLINE')))
}

function receive(event) {
  const message = JSON.parse(event.data)
  if (Object.hasOwn(message, 'i')) {
    finish(message.i, ({ resolve, reject }) => (message.x ? reject(problem(message.x.message, message.x.code)) : resolve(message.v)))
    return
  }
  if (message.e === 'native:state') setState(message.p)
  emit(message.e, message.p)
}

/** 所有頁面都掛好監聽之後才叫，外殼會把目前狀態補送一次 */
export function openBridge() {
  if (!port) return
  port.addEventListener('message', receive)
  native('ready')
}
