/** 第三頁的「這支手機」：連線、通知、鎖、Axon 能用手機的哪些功能。這些只存在手機上。 */
import { native, on } from './bridge.js'
import { card, el, listRow, switchRow } from './ui.js'
import { versionRow } from './update.js'

const ABOUT = {
  basic: '看電量、響鈴找手機、設鬧鐘', clipboard: '電腦跟手機互相貼東西', apps: '在手機上打開 App 或網頁', files: '電腦傳來的檔案存進「下載」',
  media: '找照片、影片、檔案，拿到電腦上', camera: '用手機鏡頭拍一張，畫面看得到', contacts: '查電話、新增聯絡人', calendar: '看行程、加行程', sms: '看簡訊（含驗證碼）、幫你傳', calls: '看通話紀錄、幫你打',
  notices: '看漏掉的通知、直接回訊息', location: '問「我現在在哪附近」才會用', usage: '哪個 App 用了多久', steps: '今天和這週走了幾步', bluetooth: '耳機、手錶連著沒、剩多少電，找附近的', system: '調亮度、響鈴、震動、勿擾', control: '看畫面、幫你點和打字，隨時能按停止'
}
/** 標題放在哪一項前面；順序照手機說的 */
const SECTIONS = { media: '看得到你的資料', system: '動到手機' }
const set = (name, on) => native('set', name, on)

/** @param {HTMLElement} box @param {(title: string, fill: (box: HTMLElement) => any) => void} enter @param {() => any} abilitiesNow 手機說它能做什麼 */
export function phonePage(box, enter, abilitiesNow) {
  const draw = () => {
    if (!box.isConnected) { stop.forEach((run) => run()); return }
    const abilities = abilitiesNow()
    const { settings: now } = abilities
    const open = abilities.groups.filter((row) => row.on && row.ready).length
    box.replaceChildren(
      card(listRow({ label: 'Axon 能用這支手機做什麼', value: `${open} 項`, more: true, run: () => enter('Axon 能用的手機功能', (next) => powers(next, abilitiesNow())) })),
      el('h3', 'section', '手機助理'),
      card(
        listRow({ label: '取代 Google 助理', note: abilities.assistant ? '從左下角或右下角往中間滑，就叫出 Axon' : '在系統的「預設數位助理應用程式」選 AxonDeck', value: abilities.assistant ? '已設定' : '', more: true, run: () => native('permit', 'assistant') }),
        abilities.assistant && switchRow({ label: '說「Hey Axon」叫它', note: now.heyAxon && !abilities.canHear ? '還要允許麥克風' : '螢幕亮著、沒鎖時聽', on: now.heyAxon, change: (next) => set('heyAxon', next) }),
        abilities.assistant && now.heyAxon && switchRow({ label: '鎖著時也聽', note: '聽到會亮螢幕請你解鎖', on: now.heyLocked, change: (next) => set('heyLocked', next) }),
        abilities.assistant && now.heyAxon && now.heyLocked && switchRow({ label: '鎖著時只在充電才聽', note: '關掉就整天都聽，明顯比較耗電', on: now.heyCharging, change: (next) => set('heyCharging', next) })
      ),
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
      el('h3', 'section', '版本'),
      card(versionRow(abilities.version)),
      el('p', 'about', abilities.device)
    )
  }
  const stop = [on('native:abilities', draw), on('native:update', draw)]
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
const noteKey = ({ groups, locationAlways }) => `${groups.map(noteOf).join()}${locationAlways}`
/** 按打開，系統會直接問的；其他的要自己到系統設定頁打開 */
const ASKED = new Set(['camera', 'contacts', 'calendar', 'sms', 'calls', 'location', 'steps', 'bluetooth'])
const switchOf = (row) => switchRow({
  label: row.name, note: noteOf(row), on: row.on && row.ready,
  change: (next) => { set(`allow.${row.id}`, next); if (next && !row.ready) native('permit', row.id) }
})

/** 一段一張卡片 */
function cardsOf({ groups, locationAlways }) {
  const parts = [[]]
  for (const row of groups) {
    if (SECTIONS[row.id]) parts.push([])
    parts.at(-1).push(row)
  }
  return parts.flatMap((rows) => [
    SECTIONS[rows[0].id] && el('h3', 'section', SECTIONS[rows[0].id]),
    card(...rows.flatMap((row) => [
      switchOf(row),
      row.id === 'location' && row.on && row.ready && !locationAlways && listRow({ label: '收起來也能定位', note: '在系統頁選「一律允許」', more: true, run: () => native('permit', 'locationAlways') })
    ]))
  ]).filter(Boolean)
}

function powers(box, abilities) {
  shown = el('div', 'stack')
  box.replaceChildren(shown)
  drawPowers(shown, abilities)
}

function drawPowers(box, abilities) {
  box.dataset.notes = noteKey(abilities)
  box.replaceChildren(
    el('p', 'side-note', '在 Axon 裡說「幫我用手機…」時，它只能用打開的這幾項。'),
    ...cardsOf(abilities),
    // 不是從商店裝的 App，Android 會先鎖住通知、操作手機與簡訊；按過「不允許」的，系統也不會再問
    ...(abilities.groups.some((row) => !row.ready && (row.on || !ASKED.has(row.id))) ? [
      el('p', 'side-note', '系統說「受限制的設定」打不開時：進應用程式資訊，按右上角 ⋮，選「允許受限制的設定」，再回來打開。'),
      card(listRow({ label: 'AxonDeck 應用程式資訊', more: true, run: () => native('permit', 'app') }))
    ] : [])
  )
}
