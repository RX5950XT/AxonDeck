'use strict'

/**
 * 處理程序頁的分類與保護：哪些屬於系統、哪些不准結束。
 * 畫面拿 `locked` 把按鈕關掉，`killProcess` 另外再驗一次。
 */

/** 結束了會藍畫面、登出，或讓一整批 Windows 服務一起停掉 */
const WINDOWS_CORE = new Set([
  'system', 'registry', 'memory compression', 'secure system', 'smss', 'csrss', 'wininit', 'winlogon',
  'services', 'lsass', 'lsaiso', 'svchost', 'fontdrvhost'
])
const MAC_CORE = new Set(['launchd', 'kernel_task', 'windowserver', 'loginwindow'])
const MAC_SYSTEM = /^\/(?:System|usr\/libexec|usr\/sbin|sbin)\//

function rulesFor(platform, windowsRoot) {
  const root = `${String(windowsRoot || 'C:\\Windows').toLowerCase().replace(/\\+$/, '')}\\`
  if (platform === 'win32') {
    const system = (p) => !p.exePath || p.exePath.toLowerCase().startsWith(root)
    // 只認系統資料夾裡的（或連路徑都讀不到的）：別的地方有同名程式，多半正是使用者想砍的
    return { system, core: (p) => WINDOWS_CORE.has(p.name.toLowerCase()) && system(p) }
  }
  if (platform === 'darwin') {
    return { system: (p) => MAC_SYSTEM.test(p.exePath || ''), core: (p) => p.pid === 1 || MAC_CORE.has(p.name.toLowerCase()) }
  }
  // Linux：沒有執行檔路徑的是核心執行緒，或別的使用者的程序
  return { system: (p) => !p.exePath, core: (p) => p.pid === 1 }
}

/** 父程序比子程序晚開＝那個 pid 是後來被別人拿去用的，不是真的父程序 */
function parentOf(byPid, p) {
  const parent = byPid.get(p.parentPid)
  if (!parent || parent.pid === p.pid) return null
  return parent.startedAt && p.startedAt && parent.startedAt > p.startedAt ? null : parent
}

/** @param {any[]} list @param {number[]} pids @returns {number[]} pids 自己＋所有子孫 */
function withDescendants(list, pids) {
  const byPid = new Map(list.map((p) => [p.pid, p]))
  const children = new Map()
  for (const p of list) {
    const parent = parentOf(byPid, p)
    if (parent) children.set(parent.pid, [...(children.get(parent.pid) || []), p.pid])
  }
  const out = new Set(pids)
  for (const pid of out) for (const child of children.get(pid) || []) out.add(child)
  return [...out]
}

/**
 * @param {any[]} list
 * @param {{ selfPid: number, platform?: string, windowsRoot?: string }} opts
 * @returns {any[]} 每筆多 `system` 與 `locked`（''｜'core'｜'self'）
 */
function annotate(list, { selfPid, platform = process.platform, windowsRoot = process.env.SystemRoot }) {
  const rules = rulesFor(platform, windowsRoot)
  return list.map((p) => ({ ...p, system: rules.system(p), locked: p.pid === selfPid ? 'self' : rules.core(p) ? 'core' : '' }))
}

/**
 * @param {any[]} list annotate 過的清單
 * @param {number[]} pids @param {boolean} tree 連子程序 @param {number} selfPid
 * @returns {string} 不准的原因；空字串＝可以
 */
function blockReason(list, pids, tree, selfPid) {
  const hit = new Set(tree ? withDescendants(list, pids) : pids)
  if (hit.has(selfPid)) {
    return pids.includes(selfPid) ? '不能從這裡結束 AxonDeck 自己' : 'AxonDeck 就是它開的，連子程序一起結束會把自己關掉'
  }
  const core = list.find((p) => hit.has(p.pid) && p.locked === 'core')
  return core ? `「${core.name}」是系統核心，結束會讓電腦當機或登出` : ''
}

module.exports = { annotate, blockReason, withDescendants }
