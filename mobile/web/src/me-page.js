/** 第三頁：額度、用量統計、AI 與手機的設定。 */
import { desk, link, native, on } from './bridge.js'
import { aiGroups } from './me-ai.js'
import { phoneGroups } from './me-phone.js'
import { usageStats } from './usage-stats.js'
import { attempt, button, el, listRow, onBack, skeleton, toast } from './ui.js'

const KINDS = { 'rolling-5h': '5 小時', weekly: '每週', monthly: '每月' }
export const THEMES = [['dark', '暮色'], ['black', '純黑'], ['light', '日光'], ['christmas', '聖誕'], ['deepseek', 'DeepSeek'], ['nailong', '奶龍']]

export function until(time) {
  const minutes = Math.round((new Date(time).getTime() - Date.now()) / 60000)
  if (!time || !Number.isFinite(minutes)) return ''
  if (minutes <= 0) return '快重置了'
  if (minutes < 60) return `${minutes} 分鐘後重置`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小時 ${minutes % 60} 分後重置`
  return `${Math.floor(minutes / 1440)} 天 ${Math.floor((minutes % 1440) / 60)} 小時後重置`
}

export function createMePage(page, { topbar, applyTheme }) {
  const bar = topbar(page, {})
  const root = el('div', 'view me scroll')
  const quota = el('div', 'quota')
  const rest = el('div', 'stack')
  let abilities = null
  let seen = false
  let release = null
  const sub = el('div', 'view me scroll')
  sub.hidden = true
  root.append(quota, rest)
  page.append(root, sub)

  /** 換到裡面一頁 @param {string} title @param {(box: HTMLElement) => any} fill */
  function enter(title, fill) {
    release?.()
    release = onBack(leave)
    root.hidden = true
    sub.hidden = false
    sub.replaceChildren(skeleton(6))
    sub.scrollTop = 0
    bar.set({ title, back: leave, actions: [] })
    void attempt(Promise.resolve(fill(sub)))
  }
  function leave() {
    release?.()
    release = null
    root.hidden = false
    sub.hidden = true
    paintBar()
    paintRest()
  }
  const paintBar = () => { if (!release) bar.set({ title: '用量與設定', note: '', actions: [button({ icon: 'refresh', title: '更新額度', className: 'icon-btn', run: () => void sync() })] }) }

  /* ── 額度 ── */

  function windowRow({ label, kind, used, resetAt }) {
    const node = el('div', 'meter')
    const percent = Math.min(100, Math.max(0, Math.round(used)))
    const track = el('div', `meter-track${percent >= 90 ? ' is-full' : percent >= 70 ? ' is-high' : ''}`)
    track.setAttribute('role', 'meter')
    track.setAttribute('aria-valuenow', String(percent))
    track.setAttribute('aria-label', `${label} ${KINDS[kind] || ''}已用`)
    const fill = el('span')
    fill.style.width = `${percent}%`
    track.append(fill)
    const line = el('div', 'meter-line')
    line.append(el('span', '', [label, KINDS[kind] || kind].filter(Boolean).join(' ')), el('strong', '', `${percent}%`))
    node.append(line, track, el('small', '', until(resetAt) || (kind === 'rolling-5h' ? '還沒開始用' : '')))
    return node
  }
  function accountCard(account) {
    const card = el('section', 'card')
    const head = el('div', 'card-head')
    head.append(el('h3', '', { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok', 'opencode-go': 'OpenCode', ollama: 'Ollama', commandcode: 'Command Code' }[account.provider] || account.accountName), el('span', '', account.planName?.replace(/^(Antigravity|Grok|ChatGPT|OpenCode|Claude) /, '') || ''))
    card.append(head)
    for (const profile of account.profiles?.length > 1 ? account.profiles : [account]) {
      if (profile !== account) {
        const line = el('div', 'profile')
        line.append(el('span', '', profile.email || '帳號'), profile.active ? el('strong', '', '使用中') : button({ label: '換成這個', className: 'btn btn-small', run: async () => { if (await attempt(desk('usage:claudeSwitch', profile.id)) !== undefined) { toast('換好了'); await sync() } } }))
        card.append(line)
      }
      const grid = el('div', 'meters')
      grid.append(...(profile.windows || []).map(windowRow))
      if (grid.childElementCount) card.append(grid)
      else card.append(el('p', 'card-note', '連著，但它沒有提供額度數字。'))
    }
    return card
  }
  function paintQuota(data) {
    const rows = (data?.accounts || []).filter((row) => row.hasConnected).sort((a, b) => a.order - b.order)
    quota.replaceChildren(...rows.map(accountCard))
    if (!rows.length) quota.append(el('p', 'card-note', '電腦上還沒有登入任何一家。'))
  }
  async function sync() {
    const node = page.querySelector('.topbar .icon-btn')
    node?.classList.add('is-spinning')
    const data = await attempt(desk('usage:sync'))
    node?.classList.remove('is-spinning')
    if (data) paintQuota(data)
  }

  /* ── 設定 ── */

  function paintRest() {
    const theme = document.documentElement.dataset.theme
    const look = el('div', 'rows is-card')
    const picks = el('div', 'themes')
    for (const [key, label] of THEMES) {
      const node = el('button', 'theme-pick')
      node.type = 'button'
      node.dataset.theme = key
      node.setAttribute('aria-pressed', String(key === theme))
      node.append(el('span', 'theme-dot'), el('span', '', label))
      node.addEventListener('click', async () => { applyTheme(key); paintRest(); await attempt(desk('remote:theme', key)) })
      picks.append(node)
    }
    look.append(picks)
    const stats = el('div', 'rows is-card')
    stats.append(listRow({ label: '用量統計', note: '花了多少、哪個模型用最多', icon: 'activity', more: true, run: () => enter('用量統計', usageStats) }))
    const parts = [stats, ...aiGroups({ enter }), el('h3', 'section', '主題，跟電腦一起換'), look, ...phoneGroups({ enter, abilities })]
    rest.replaceChildren(...parts)
  }

  on('native:abilities', (next) => { abilities = next; if (!release) paintRest() })
  on('native:state', () => { if (!page.hidden && !release) { paintRest(); if (link.state === 'ready') void show() } })
  on('remote:theme', (theme) => { applyTheme(theme); if (!release) paintRest() })

  async function show() {
    paintBar()
    if (!seen) { quota.replaceChildren(skeleton(3)); paintRest() }
    if (link.state !== 'ready') { if (!seen) quota.replaceChildren(el('p', 'card-note', '連上電腦後會顯示額度。')); return }
    const data = await attempt(desk('usage:load'))
    if (data) { seen = true; paintQuota(data) }
  }
  paintBar()

  return { show, hide() {} }
}
