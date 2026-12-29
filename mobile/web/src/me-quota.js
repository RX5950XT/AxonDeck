/** 額度：第三頁最上面的卡片、點開的詳情，與「額度顯示」設定。顯示什麼、什麼順序都跟電腦的額度條同一份設定。 */
import {
  BAR_TOGGLES, PROVIDER_META, PROVIDERS, RESET_BLOCKED, RESET_OUTCOMES, WARM_TOGGLES, WINDOW_NAMES,
  barOf, barWindows, deriveStatus, formatExpiry, formatWindowTitle, percentage, planLabel, rowCountdown, visibleAccounts
} from '@desk/quota-format.js'
import { desk } from './bridge.js'
import { holdDrag } from './hold-drag.js'
import { askConfirm, attempt, button, card, el, icon, listRow, sheet, switchRow, toast } from './ui.js'

const SAVE_MS = 250
const labelOf = (provider) => PROVIDER_META.get(provider)?.label || provider

/** 一個視窗一行：名稱、用掉多少、什麼時候重置 */
function windowLine(window, showReset = true) {
  const node = el('div', 'quota-line')
  const percent = percentage(window)
  const track = el('span', `meter-track${percent >= 100 ? ' is-full' : percent >= 80 ? ' is-high' : ''}`)
  const fill = el('span')
  track.setAttribute('role', 'meter')
  track.setAttribute('aria-valuenow', String(percent))
  track.setAttribute('aria-label', `${formatWindowTitle(window)}已用`)
  fill.style.width = `${percent}%`
  track.append(fill)
  node.append(el('span', 'quota-name', [window.label, WINDOW_NAMES[window.kind] || '額度'].filter(Boolean).join(' ')), track, el('strong', '', `${percent}%`),
    el('span', 'quota-reset', showReset ? rowCountdown(window.resetAt, Date.now(), window.kind, window.used) : ''))
  return node
}

/** 換 Claude 帳號；正在用別的供應商時也一起換回官方，不然換了沒作用 */
async function switchProfile(profile) {
  const source = await attempt(desk('ccswitch:claudeSource'))
  if (!source) return null
  if (source.active === 'external' && !await askConfirm(`換成 ${profile.email}？`, { desc: 'Claude Code 現在接的是別的服務，換帳號會改回官方登入。', confirmText: '換' })) return null
  const next = await attempt(desk('usage:claudeSwitch', profile.id))
  if (!next) return null
  if (source.active !== 'official') await attempt(desk('ccswitch:activateClaude', 'official'))
  toast('換好了，新開的工作階段生效')
  return next.state
}

async function redeem(provider, credit, windows) {
  const scope = credit.scope || (provider === 'codex' ? windows.map((window) => WINDOW_NAMES[window.kind]).filter(Boolean).join('與') : '')
  const ok = await askConfirm(`用掉一次 ${labelOf(provider)} 重置？`, { desc: `${scope}額度會立刻歸零重算，這一次用掉就沒了。`, confirmText: '用掉一次' })
  if (!ok) return null
  const result = await attempt(desk('usage:redeemReset', provider, credit.id))
  if (!result) return null
  const [message, kind] = RESET_OUTCOMES[result.outcome] || [`${labelOf(provider)} 回了看不懂的結果`, 'error']
  toast(message, kind === 'error')
  return result.state || null
}

/** 一家的全部額度、帳號與重置次數 @param {any} account @param {(state: any) => void} apply */
function openDetail(account, apply) {
  const body = el('div', 'stack')
  const panel = sheet({ title: labelOf(account.provider), body })
  /** 做完就換上新數字；這張面板的資料舊了，直接收掉 */
  const doing = (work) => async (event) => {
    const node = /** @type {HTMLButtonElement} */ (event.currentTarget)
    node.disabled = true
    const next = await work()
    node.disabled = false
    if (next) { apply(next); panel.close() }
  }
  const plan = account.profiles?.length ? '' : planLabel(account, labelOf(account.provider))
  if (plan) body.append(el('p', 'sheet-desc', plan))
  for (const row of account.profiles?.length ? account.profiles : [account]) {
    const box = el('section', 'quota-detail')
    if (row !== account) {
      const head = el('div', 'profile')
      const words = el('span', 'row-words')
      words.append(el('span', 'row-label', row.email || '帳號'), el('span', 'row-note', planLabel({ ...row, status: 'connected' }, labelOf(account.provider))))
      head.append(words, row.active ? el('strong', '', '使用中') : button({ label: '換成這個', className: 'btn btn-small', run: doing(() => switchProfile(row)) }))
      box.append(head)
    }
    box.append(...row.windows.map((window) => windowLine(window)))
    const old = account.accuracy === 'estimated' || !row.windows.length
    if (old) box.append(el('p', 'card-note', row.notes || account.notes || '尚未取得額度資料'))
    body.append(box)
  }
  const credits = account.resetCredits
  if (!credits) return
  const rows = credits.credits.map((credit) => {
    const line = listRow({ label: [credit.scope, formatExpiry(credit.expiresAt), credit.count && `${credit.count} 次`].filter(Boolean).join(' · '), note: credit.blocked ? RESET_BLOCKED[credit.blocked] : credit.title || '' })
    const use = button({ label: '使用', className: 'btn btn-small', run: doing(() => redeem(account.provider, credit, account.windows)) })
    use.disabled = credit.blocked === 'planManagerOnly'
    line.append(use)
    return line
  })
  body.append(el('h3', 'section', `重置次數：${credits.available} 次`), ...(credits.available && rows.length ? [card(...rows)] : []))
}

/** @param {HTMLElement} host @param {any} state `usage:load` 的回應 @param {(state: any) => void} apply */
export function paintQuota(host, state, apply) {
  const bar = barOf(state)
  const rows = visibleAccounts(state)
  host.replaceChildren(...rows.map((account) => {
    const { label, accent } = PROVIDER_META.get(account.provider)
    const windows = barWindows(account, bar)
    const node = el('button', 'quota-card')
    const head = el('span', 'quota-head')
    node.type = 'button'
    node.style.setProperty('--provider', accent)
    head.append(el('strong', '', label), el('span', '', bar.showPlan ? planLabel(account, label) : ''))
    if (account.resetCredits?.available) head.append(el('span', 'quota-credit', `可重置 ${account.resetCredits.available} 次`))
    head.append(icon('next'))
    node.append(head, ...windows.map((window) => windowLine(window, bar.showReset)))
    if (!windows.length) node.append(el('span', 'card-note', account.windows.length ? '' : deriveStatus(account) === 'disconnected' ? '還沒登入' : '已連線，這家沒提供額度數字'))
    node.addEventListener('click', () => openDetail(account, apply))
    return node
  }))
  if (!rows.length) host.append(el('p', 'card-note', '沒有要顯示的工具，到下面「額度顯示」打開。'))
}

/* ── 額度顯示 ── */

/** 小膠囊：開著的上色 */
function toggles(items, isOn, flip) {
  const box = el('div', 'pills')
  for (const [key, label] of items) {
    const node = button({ label, className: 'pill', run: () => { flip(key); paint() } })
    const paint = () => { node.classList.toggle('is-picked', isOn(key)); node.setAttribute('aria-pressed', String(isOn(key))) }
    paint()
    box.append(node)
  }
  return box
}

/** @param {HTMLElement} box @param {any} state @param {(state: any) => void} apply */
export function quotaSettings(box, state, apply) {
  let now = { ...state.settings, bar: barOf(state) }
  let timer = 0
  /** 連點幾下只存最後一次 */
  const save = (patch) => {
    now = { ...now, ...patch }
    clearTimeout(timer)
    timer = window.setTimeout(async () => { const next = await attempt(desk('usage:saveSettings', now)); if (next) apply(next) }, SAVE_MS)
  }
  const setBar = (patch) => save({ bar: { ...now.bar, ...patch } })

  const list = el('div', 'rows is-card quota-order')
  const known = PROVIDERS.map(([id]) => id)
  const order = [...now.providerOrder.filter((id) => known.includes(id)), ...known.filter((id) => !now.providerOrder.includes(id))]
  list.append(...order.map((id) => {
    const row = switchRow({ label: labelOf(id), icon: 'menu', on: now.visibleProviders.includes(id), change: (on) => save({ visibleProviders: on ? [...now.visibleProviders, id] : now.visibleProviders.filter((item) => item !== id) }) })
    row.dataset.id = id
    return row
  }))
  holdDrag(list, {
    pick: (target) => target.closest('.row'),
    move: (node, y) => {
      const before = [...list.children].find((row) => { const area = row.getBoundingClientRect(); return row !== node && area.top + area.height / 2 > y }) || null
      if (node.nextElementSibling !== before) list.insertBefore(node, before)
    },
    drop: () => save({ providerOrder: [...list.children].map((row) => /** @type {HTMLElement} */ (row).dataset.id) })
  })

  const kinds = BAR_TOGGLES.filter(([key]) => key.startsWith('kind:')).map(([key, label]) => [key.slice(5), label])
  // 手機不顯示同步時間
  const others = BAR_TOGGLES.filter(([key]) => !key.startsWith('kind:') && key !== 'showLastSync')
  const pools = [['both', '兩種都看'], ['gemini', '只看 Gemini'], ['claude', '只看 Claude']]
  const poolBox = el('div', 'tabs')
  poolBox.append(...pools.map(([key, label]) => {
    const node = button({ label, className: 'tab', run: () => { setBar({ agyPools: key }); for (const item of poolBox.children) item.setAttribute('aria-selected', String(item === node)) } })
    node.setAttribute('aria-selected', String(now.bar.agyPools === key))
    return node
  }))
  box.replaceChildren(
    el('p', 'side-note', '跟電腦的額度條共用這份設定。'),
    el('h3', 'section', '工具，長按可以拖著排'), list,
    el('h3', 'section', '看哪幾種額度'), toggles(kinds, (key) => now.bar.kinds.includes(key), (key) => setBar({ kinds: kinds.map(([id]) => id).filter((id) => (id === key) !== now.bar.kinds.includes(id)) })),
    el('h3', 'section', '卡片上'), toggles(others, (key) => Boolean(now.bar[key]), (key) => setBar({ [key]: !now.bar[key] })),
    el('h3', 'section', 'Antigravity'), poolBox,
    el('h3', 'section', '自動'), card(
      switchRow({ label: '額度快重置時提醒', on: now.alerts?.resetReminder !== false, change: (on) => save({ alerts: { ...now.alerts, resetReminder: on } }) }),
      ...WARM_TOGGLES.map(([key, label, note]) => switchRow({ label: `${label} 自動開始 5 小時計時`, note, on: now.warmup?.[key] === true, change: (on) => save({ warmup: { ...now.warmup, [key]: on } }) }))
    )
  )
}
