/** 第三頁的「這支手機」：連線、通知、鎖、Axon 能用手機的哪些功能。這些只存在手機上。 */
import { native, on } from './bridge.js'
import { card, el, listRow, switchRow } from './ui.js'

const ABOUT = {
  basic: '看電量、響鈴找手機、設鬧鐘', clipboard: '電腦跟手機互相貼東西', apps: '在手機上打開 App 或網頁', files: '電腦傳來的檔案存進「下載」',
  notices: '讓 Axon 幫你看漏掉的通知', location: '問「我現在在哪附近」才會用', control: '看畫面、幫你點和打字，隨時能按停止'
}
const set = (name, on) => native('set', name, on)

/** @param {HTMLElement} box @param {(title: string, fill: (box: HTMLElement) => any) => void} enter @param {() => any} abilitiesNow 手機說它能做什麼 */
export function phonePage(box, enter, abilitiesNow) {
  const draw = () => {
    if (!box.isConnected) { stop(); return }
    const abilities = abilitiesNow()
    const { settings: now } = abilities
    const open = abilities.groups.filter((row) => row.on && row.ready).length
    box.replaceChildren(
      card(listRow({ label: 'Axon 能用這支手機做什麼', value: `${open} 項`, more: true, run: () => enter('Axon 能用的手機功能', (next) => powers(next, abilitiesNow())) })),
      el('h3', 'section', '通知'),
      card(
        switchRow({ label: '做完、等我回答時通知', on: now.noticeWork, change: (next) => set('noticeWork', next) }),
        switchRow({ label: 'Axon 的訊息與提醒', on: now.noticeAxon, change: (next) => set('noticeAxon', next) }),
        !abilities.notify && listRow({ label: '允許跳通知', note: '系統還沒給權限，現在收不到', more: true, run: () => native('permit', 'notify') })
      ),
      el('h3', 'section', '連線與手感'),
      card(
        switchRow({ label: '在背景保持連線', note: '關掉就只有打開 App 才連', on: now.keepLink, change: (next) => set('keepLink', next) }),
        now.keepLink && !abilities.battery && listRow({ label: '不要讓系統省電關掉它', note: '通知才會準時', more: true, run: () => native('permit', 'battery') }),
        switchRow({ label: '按了會震動', on: now.haptics, change: (next) => set('haptics', next) })
      ),
      el('h3', 'section', '隱私'),
      card(
        abilities.canLock && switchRow({ label: '打開 App 要指紋或臉', on: now.lock, change: (next) => set('lock', next) }),
        switchRow({ label: '不讓截圖與最近畫面看到', on: now.secure, change: (next) => set('secure', next) })
      ),
      el('p', 'about', `AxonDeck ${abilities.version} · ${abilities.device}`)
    )
  }
  const stop = on('native:abilities', draw)
  draw()
}

/** 正開著的那一頁；系統權限給了或被拒，開關要跟著變 */
let shown = null
on('native:abilities', (next) => {
  if (!shown?.isConnected) return
  const same = next.groups.every((row, index) => shown.querySelectorAll('input')[index]?.checked === (row.on && row.ready))
  if (!same || noteKey(next) !== shown.dataset.notes) drawPowers(shown, next)
})
const noteOf = (row) => (row.on && !row.ready ? '還要在系統設定裡允許' : ABOUT[row.id])
const noteKey = ({ groups }) => groups.map(noteOf).join()

function powers(box, abilities) {
  shown = el('div', 'stack')
  box.replaceChildren(shown)
  drawPowers(shown, abilities)
}

function drawPowers(box, abilities) {
  box.dataset.notes = noteKey(abilities)
  box.replaceChildren(
    el('p', 'side-note', '在 Axon 裡說「幫我用手機…」時，它只能用打開的這幾項。'),
    card(...abilities.groups.map((row) => switchRow({
      label: row.name, note: noteOf(row), on: row.on && row.ready,
      change: (next) => { set(`allow.${row.id}`, next); if (next && !row.ready) native('permit', row.id) }
    }))),
    // 不是從商店裝的 App，Android 會先鎖住「讀通知」與「操作手機」
    ...(abilities.groups.some((row) => ['notices', 'control'].includes(row.id) && !row.ready) ? [
      el('p', 'side-note', '系統說「受限制的設定」打不開時：進應用程式資訊，按右上角 ⋮，選「允許受限制的設定」，再回來打開。'),
      card(listRow({ label: 'AxonDeck 應用程式資訊', more: true, run: () => native('permit', 'app') }))
    ] : [])
  )
}
