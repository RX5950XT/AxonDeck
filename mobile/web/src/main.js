/** 手機 App 的進入點：三大頁、主題、連線狀態。 */
import 'virtual:desk.css'
import '../../../src/renderer/styles/codeusage.css'
import '../../../src/renderer/styles/range-calendar.css'
import './styles/base.css'
import './styles/parts.css'
import './styles/pages.css'
import './styles/me.css'
import { isLightTheme, normalizeTheme } from '@shared/app-themes.mjs'
import { createAgentPage } from './agent-page.js'
import { createAxonPage } from './axon-page.js'
import { link, native, on, openBridge } from './bridge.js'
import { bindDesk } from './desk.js'
import { createMePage } from './me-page.js'
import { createPairing } from './pairing.js'
import { bindHaptics, button, choose, el, toast } from './ui.js'

const THEME = 'axon.theme'
const TABS = [['agent', 'Agent', 'terminal'], ['axon', 'Axon', 'axon'], ['me', '用量與設定', 'gauge']]
const LINK_TEXT = { connecting: '正在連電腦', waiting: '電腦的 AxonDeck 沒有開著，開了會自動接上', offline: '連不上，正在重試' }
/** 剛切換網路、剛打開 App 時會斷個一兩秒，不必馬上嚇人 */
const NOTICE_AFTER_MS = 1800

const pages = {}
let now = localStorage.getItem('axon.tab') || 'agent'

function applyTheme(next) {
  const theme = normalizeTheme(next)
  document.documentElement.dataset.theme = theme
  localStorage.setItem(THEME, theme)
  setBars()
  pages.agent?.repaint()
}

/** 配對畫面固定是深藍底，狀態列一律用白字 */
function setBars() {
  native('bars', !document.body.classList.contains('is-pairing') && isLightTheme(document.documentElement.dataset.theme))
}

/** 每一頁自己的頁首 */
function topbar(page, { menu }) {
  const node = el('header', 'topbar')
  const lead = el('div', 'topbar-lead')
  const words = el('div', 'topbar-words')
  const tools = el('div', 'topbar-tools')
  node.append(lead, words, tools)
  page.prepend(node)
  return {
    /** @param {{ title: string, note?: string, back?: () => void, actions: HTMLElement[] }} next */
    set({ title, note = '', back, actions }) {
      lead.replaceChildren(...(back ? [button({ icon: 'back', title: '返回', className: 'icon-btn', run: back })] : menu ? [button({ icon: 'menu', title: '打開側欄', className: 'icon-btn', run: menu })] : []))
      words.replaceChildren(el('h1', '', title), ...(note ? [el('span', '', note)] : []))
      tools.replaceChildren(...actions)
      node.classList.toggle('has-lead', Boolean(lead.childElementCount))
    }
  }
}

function goto(name) {
  if (now !== name) pages[now].hide()
  now = name
  localStorage.setItem('axon.tab', name)
  for (const [key] of TABS) {
    document.getElementById(`page-${key}`).hidden = key !== name
    document.getElementById(`nav-${key}`).setAttribute('aria-current', key === name ? 'page' : 'false')
  }
  pages[name].show()
}

function buildNav() {
  const nav = document.getElementById('nav')
  for (const [key, label, name] of TABS) {
    const node = button({ icon: name, label, className: 'nav-btn', run: () => { if (now !== key) goto(key) } })
    node.id = `nav-${key}`
    nav.append(node)
  }
}

const banner = el('div', 'link-banner')
let bannerTimer = 0
function showLink() {
  clearTimeout(bannerTimer)
  pairing.show(link.state)
  setBars()
  const text = LINK_TEXT[link.state]
  if (!text) { banner.remove(); return }
  bannerTimer = window.setTimeout(() => {
    banner.replaceChildren(el('span', 'pulse'), el('span', '', text), button({ label: '重試', className: 'btn btn-small', run: () => native('retry') }))
    document.getElementById('nav').before(banner)
  }, banner.isConnected ? 0 : NOTICE_AFTER_MS)
}

const section = (name) => document.getElementById(`page-${name}`)
buildNav()
const pairing = createPairing()
applyTheme(localStorage.getItem(THEME) || 'dark')
bindHaptics()
bindDesk()
pages.agent = createAgentPage(section('agent'), { topbar, goto })
pages.axon = createAxonPage(section('axon'), { topbar })
pages.me = createMePage(section('me'), { topbar, applyTheme })

on('native:state', () => { if (link.welcome?.theme) applyTheme(link.welcome.theme); showLink() })
on('native:insets', ({ top, bottom, keyboard }) => {
  document.documentElement.style.setProperty('--safe-top', `${top}px`)
  document.documentElement.style.setProperty('--safe-bottom', `${bottom}px`)
  document.body.classList.toggle('has-keyboard', keyboard)
})
on('native:visible', (visible) => { if (visible) pages[now].show(); else pages[now].hide() })
on('native:target', ({ kind, spot }) => {
  if (kind === 'done' || kind === 'waiting') { pages.agent.openTerminal({ id: spot }); return }
  goto('axon')
  if (spot) pages.axon.open(spot)
})
on('native:shared', async ({ text, files, lost }) => {
  if (lost) toast(`有 ${lost} 個檔案讀不到，從那個 App 再分享一次。`, true)
  if (!text && !files.length) return
  const list = await Promise.all(files.map(async (row) => new File([await (await fetch(row.url)).blob()], row.name, { type: row.type })))
  const share = { text, files: list }
  choose('交給誰？', [
    { label: 'Axon', icon: 'axon', run: () => { goto('axon'); pages.axon.share(share) } },
    { label: '工作階段', icon: 'terminal', run: () => { goto('agent'); pages.agent.share(share) } }
  ])
})
goto(TABS.some(([key]) => key === now) ? now : 'agent')
openBridge()
