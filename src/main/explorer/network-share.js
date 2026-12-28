'use strict'

/**
 * macOS／Linux 連網路磁碟：把位置交給系統（Finder／檔案管理員）開，帳密由系統問、AxonDeck 不經手，
 * 這裡只等它掛上來再回報掛載點。Windows 走 net use（見 index.js 的 connectShare）。
 */

const fs = require('../raw-fs')
const path = require('path')
const { execFile } = require('../proc-broker')
const paths = require('./paths')

const WAIT_MS = 60_000
const POLL_MS = 1000

/**
 * 收 `\\nas\share`、`//nas/share`、`smb://nas/share`。帳號密碼不收，留給系統問。
 * @param {unknown} raw
 */
function parseShare(raw) {
  const text = String(raw || '').trim().replace(/\\/g, '/').replace(/^smb:/i, '')
  const match = /^\/\/([A-Za-z0-9](?:[A-Za-z0-9._-]{0,250}[A-Za-z0-9])?)\/([^/\0-\x1f?#:*"<>|]{1,80})\/?$/.exec(text)
  if (!match) throw paths.fail('BAD_PATH', '網路位置寫法：smb://電腦名稱/資料夾')
  const [, host, share] = match
  return { host, share, url: `smb://${host}/${encodeURIComponent(share)}` }
}

const same = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0
/** Finder 會把 `nas` 寫成 `nas.local` 或 `nas._smb._tcp.local` */
const bareHost = (host) => host.replace(/(\._smb\._tcp)?\.local$/i, '')

/** `mount` 的一行：`//me@nas._smb._tcp.local/My%20Files on /Volumes/My Files (smbfs, nodev, …)` */
function findMacMount(text, { host, share }) {
  for (const line of String(text).split('\n')) {
    const match = /^\/\/(?:[^@/]*@)?([^/]+)\/(.+?) on (\/.+) \(smbfs[,)]/.exec(line)
    if (!match) continue
    let name = match[2]
    try { name = decodeURIComponent(name) } catch { /* 原樣比 */ }
    if (same(bareHost(match[1]), bareHost(host)) && same(name, share)) return match[3]
  }
  return ''
}

/** gvfs 的資料夾名：`smb-share:server=nas,share=my%20files`（順序不保證，可能夾 user=） */
function findGvfsMount(names, { host, share }) {
  return names.find((name) => {
    if (!name.startsWith('smb-share:')) return false
    const fields = new Map(name.slice(10).split(',').map((part) => /** @type {[string, string]} */ (part.split('=', 2))))
    let mounted = fields.get('share') || ''
    try { mounted = decodeURIComponent(mounted) } catch { /* 原樣比 */ }
    return same(bareHost(fields.get('server') || ''), bareHost(host)) && same(mounted, share)
  }) || ''
}

async function mountedAt(target) {
  if (process.platform === 'darwin') {
    const text = await new Promise((resolve) => {
      execFile('/sbin/mount', [], { timeout: 5000 }, (error, stdout) => resolve(error ? '' : stdout))
    })
    return findMacMount(text, target)
  }
  const root = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'gvfs')
  const names = await fs.promises.readdir(root).catch(() => [])
  const name = findGvfsMount(names, target)
  return name && path.join(root, name)
}

/**
 * @param {unknown} raw
 * @param {(url: string) => Promise<void>} openExternal
 * @returns {Promise<{ path: string, label: string }>}
 */
async function connect(raw, openExternal) {
  const target = parseShare(raw)
  let found = await mountedAt(target)
  if (!found) {
    try { await openExternal(target.url) } catch { throw paths.fail('NET_USE', '系統沒有能連網路磁碟的程式') }
    const deadline = Date.now() + WAIT_MS
    while (!found && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
      found = await mountedAt(target)
    }
  }
  if (!found) throw paths.fail('NET_USE', '還沒連上；在系統視窗登入後再按一次「連線」')
  return { path: found, label: target.share.slice(0, 40) }
}

module.exports = { connect, parseShare, findMacMount, findGvfsMount }
