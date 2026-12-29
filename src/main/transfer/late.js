'use strict'

/**
 * 不是「抄檔案」就能搬的幾樣，匯出前由主程序收好、匯入後第一次啟動時放回去：
 * 網頁 cookie（檔案被 Chromium 鎖著，還用這台的金鑰加密過）、中繼站位址與通行碼（同樣加密過）、
 * 存在系統鑰匙圈裡的 Claude Code 與 Antigravity 登入。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')
const { promisify } = require('util')
const { PARTITIONS } = require('./catalog')
const { LATE } = require('./apply')

const run = promisify(execFile)
const claudeDir = () => path.join(os.homedir(), '.claude')

async function collectCookies(session, userData) {
  const result = {}
  for (const name of PARTITIONS) {
    if (!fs.existsSync(path.join(userData, 'Partitions', name))) continue
    const ses = session.fromPartition(`persist:${name}`)
    ses.flushStorageData()
    result[name] = await ses.cookies.get({})
  }
  return result
}

async function collectRelay() {
  const { enabled, host, port, relayKey } = await require('../remote/vault').settings()
  return host ? { enabled, address: `${host}:${port}`, relayKey } : null
}

/**
 * @param {{ session: any, userData: string, ids: string[] }} deps
 * 沒登入就是沒有；其中一樣讀不到時少那一樣，其他照搬
 */
async function collect({ session, userData, ids }) {
  const late = {}
  const add = async (key, read) => {
    try { late[key] = await read() } catch (error) { console.warn(`[transfer] ${key} 讀不到：${error?.code || error?.name}`) }
  }
  await add('relay', collectRelay)
  if (ids.includes('web')) await add('cookies', () => collectCookies(session, userData))
  if (ids.includes('cli')) {
    await add('claude', () => require('../usage/claude-auth').readCredentials(claudeDir()))
    await add('antigravity', () => require('../usage/antigravity').readAntigravityCredential())
  }
  return late
}

/** Electron 的 cookie 讀出來跟寫進去的格式不一樣 */
function toSet(cookie) {
  const { name, value, domain, hostOnly, path: at, secure, httpOnly, expirationDate, sameSite } = cookie
  return {
    url: `${secure ? 'https' : 'http'}://${String(domain).replace(/^\./, '')}${at || '/'}`,
    name, value, path: at, secure, httpOnly, sameSite,
    ...(hostOnly ? {} : { domain }),
    ...(expirationDate ? { expirationDate } : {})
  }
}

const cookieUrl = (cookie) => toSet(cookie).url

async function restoreCookies(session, all) {
  for (const name of PARTITIONS) {
    const rows = Array.isArray(all?.[name]) ? all[name] : []
    if (!rows.length) continue
    const jar = session.fromPartition(`persist:${name}`).cookies
    const domains = new Set(rows.map((row) => row.domain))
    // 同一個網站的新舊登入混在一起會壞，先清掉這台原本的
    for (const row of await jar.get({})) if (domains.has(row.domain)) await jar.remove(cookieUrl(row), row.name).catch(() => {})
    let lost = 0
    for (const row of rows) await jar.set(toSet(row)).catch(() => { lost += 1 })
    await jar.flushStore()
    if (lost) console.warn(`[transfer] ${name} 有 ${lost} 個 cookie 放不回去`)
  }
}

function writeWindowsCredential(secret) {
  const script = path.join(__dirname, 'write-windows-credential.ps1').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const task = run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, 'gemini:antigravity', 'antigravity'], { windowsHide: true, timeout: 15_000 })
  // 走標準輸入：命令列看得到的地方不能有登入憑證
  task.child.stdin.end(Buffer.from(secret, 'utf8').toString('base64'))
  return task
}

async function restoreAntigravity(secret) {
  if (process.platform === 'win32') await writeWindowsCredential(secret)
  else if (process.platform === 'darwin') require('../platform/darwin').keychainWrite('gemini', 'antigravity', secret)
  else {
    const task = run('secret-tool', ['store', '--label=gemini', 'service', 'gemini', 'username', 'antigravity'], { timeout: 8000 })
    task.child.stdin.end(secret)
    await task
  }
}

/** 匯入後第一次啟動時叫一次；沒有東西要放就什麼都不做 */
async function restore({ session, userData }) {
  const file = path.join(userData, LATE)
  if (!fs.existsSync(file)) return
  const late = JSON.parse(fs.readFileSync(file, 'utf8'))
  // 裡面是登入憑證，讀進來就刪
  fs.unlinkSync(file)
  const put = async (key, write) => {
    try { if (late[key]) await write(late[key]) } catch (error) { console.warn(`[transfer] ${key} 放不回去：${error?.code || error?.name}`) }
  }
  await put('relay', (relay) => require('../remote/vault').configure(relay))
  await put('cookies', (cookies) => restoreCookies(session, cookies))
  // 其他系統讀的是檔案，匯入時已經放好了（unpack.js）
  if (process.platform === 'darwin') await put('claude', (creds) => require('../usage/claude-auth').writeKeychain(creds, ''))
  await put('antigravity', restoreAntigravity)
}

module.exports = { collect, restore }
