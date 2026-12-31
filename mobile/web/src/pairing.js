/** 第一次打開、或配對失效時的畫面。 */
import { on } from './bridge.js'
import { computerRows, computers, pasteCode, scanCode } from './computers.js'
import { button, el, toast } from './ui.js'
import { newVersion, openUpdate } from './update.js'
import mark from './mark.svg?raw'

const TEXT = {
  off: ['接上你的電腦', '在電腦的 AxonDeck 打開「設定 → 手機連線」，按「配對新手機」，再掃出現的方塊碼。'],
  refused: ['要重新配對', '電腦不認得這支手機了，可能是在電腦上移除了它。重新掃一次就好。']
}

export function createPairing() {
  const node = el('div', 'pairing')
  const art = el('div', 'pairing-mark')
  art.append(new DOMParser().parseFromString(mark, 'image/svg+xml').documentElement)
  const title = el('h1')
  const text = el('p')
  const actions = el('div', 'pairing-actions')
  const update = button({ label: '更新 AxonDeck', className: 'btn btn-quiet btn-wide', run: openUpdate })
  update.hidden = true
  const others = el('div', 'rows is-card')
  actions.append(button({ icon: 'qr', label: '掃描配對', className: 'btn btn-primary btn-wide', run: scanCode }), button({ label: '貼上配對碼', className: 'btn btn-quiet btn-wide', run: () => void pasteCode() }), update)
  node.append(art, title, text, others, actions)
  node.hidden = true
  document.body.append(node)
  on('native:update', () => { update.hidden = !newVersion() })
  on('native:pairFailed', (reason) => toast(reason, true))
  return {
    show(state) {
      const words = TEXT[state]
      node.hidden = !words
      document.body.classList.toggle('is-pairing', Boolean(words))
      if (!words) return
      title.textContent = words[0]
      text.textContent = words[1]
      // 這台不認得了，還有別台可以用
      others.hidden = computers.list.length < 2
      others.replaceChildren(...computerRows())
    }
  }
}
