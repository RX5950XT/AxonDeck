/** 配對過的電腦：一次連一台，隨時可以換。每台自己的東西（清單、上次看到哪）分開記。 */
import { link, native, on } from './bridge.js'
import { askConfirm, askInput, button, card, choose, el, listRow, sheet } from './ui.js'

const NOW = 'axon.computer'
/** 跟著電腦走的；其他像字的大小、主題就大家共用 */
const OWN = ['axon.desk', 'axon.spot', 'axon.folders', 'axon.lastThread', 'axon.brains']
const STATES = { ready: '已連上', waiting: '電腦沒開 AxonDeck', connecting: '連線中', offline: '連不上，自己重試中', refused: '要重新配對' }

const keyOf = (name) => { const id = localStorage.getItem(NOW); return id ? `${name}@${id}` : name }
export const kept = {
  get: (name) => localStorage.getItem(keyOf(name)),
  set: (name, value) => localStorage.setItem(keyOf(name), value),
  remove: (name) => localStorage.removeItem(keyOf(name))
}

export const computers = {
  /** @type {Array<{ id: string, name: string }>} */
  list: [],
  now: '',
  nameNow: () => computers.list.find((row) => row.id === computers.now)?.name || link.welcome?.name || '電腦'
}

on('native:computers', ({ list, now }) => {
  Object.assign(computers, { list, now })
  const before = localStorage.getItem(NOW)
  if (!now || now === before) return
  if (!before) {
    // 以前只能配對一台，那時候記的就是這一台的
    const old = OWN.map((name) => [name, localStorage.getItem(name)]).filter(([, value]) => value !== null)
    localStorage.setItem(NOW, now)
    for (const [name, value] of old) { kept.set(name, value); localStorage.removeItem(name) }
    return
  }
  localStorage.setItem(NOW, now)
  // 畫面上全是上一台的東西，整頁重來最乾淨
  native('back', false)
  native('voice', false)
  native('watching', '')
  location.reload()
})

export const scanCode = () => native('scan')
export async function pasteCode() {
  const code = await askInput('配對碼', { desc: '在電腦上按「複製配對碼」，傳到手機再貼上。', placeholder: 'axondeck://pair?d=…', confirmText: '配對' })
  if (code) native('pair', code)
}

/** 一台一列：點了就換過去 @param {(row: { id: string, name: string }) => void} [picked] */
export const computerRows = (picked) => computers.list.map((row) => {
  const using = row.id === computers.now
  return listRow({ label: row.name, note: using ? STATES[link.state] || '' : '', icon: 'desktop', on: using, run: () => { picked?.(row); if (!using) native('use', row.id) } })
})

/** 側欄上面那塊：換電腦、加一台 */
export function pickComputer() {
  const list = el('div', 'rows')
  const panel = sheet({ title: '電腦', body: list })
  list.append(...computerRows(() => panel.close()), listRow({ label: '加一台電腦', icon: 'qr', run: () => { panel.close(); addComputer() } }))
}

export function addComputer() {
  choose('加一台電腦', [
    { label: '掃描配對', note: '電腦的「設定 › 手機連線」按「配對新手機」', icon: 'qr', run: scanCode },
    { label: '貼上配對碼', icon: 'copy', run: () => void pasteCode() }
  ])
}


function manage(row) {
  choose(row.name, [
    row.id !== computers.now && { label: '換到這台', icon: 'desktop', run: () => native('use', row.id) },
    { label: '改名字', note: '只改手機上看到的', icon: 'pencil', run: async () => { const name = await askInput('電腦名稱', { value: row.name }); if (name) native('rename', row.id, name) } },
    { label: '解除配對', icon: 'trash', danger: true, run: async () => { if (await askConfirm(`解除跟「${row.name}」的配對？`, { desc: '手機上的連線金鑰會刪掉，要再用得重新掃一次。', confirmText: '解除', danger: true })) native('forget', row.id) } }
  ].filter(Boolean))
}

/** 「電腦」那一頁 @param {HTMLElement} box */
export function computersPage(box) {
  const draw = () => {
    if (!box.isConnected) { stop.forEach((run) => run()); return }
    box.replaceChildren(
      card(...computers.list.map((row) => {
        const using = row.id === computers.now
        const line = el('div', 'row-pair')
        const version = using && link.welcome ? ` · AxonDeck ${link.welcome.version}` : ''
        line.append(listRow({ label: row.name, note: using ? `${STATES[link.state] || ''}${version}` : '點一下換過去', icon: 'desktop', on: using, run: () => { if (!using) native('use', row.id) } }),
          button({ icon: 'more', title: `${row.name} 的選項`, className: 'icon-btn', run: () => manage(row) }))
        return line
      }), listRow({ label: '加一台電腦', icon: 'qr', run: addComputer })),
      card(listRow({ label: '重新連線', icon: 'refresh', run: () => native('retry') })),
      el('p', 'side-note', '一次連一台，通知也只收這一台的。手機與電腦之間全程加密，中繼站只負責搬，看不到內容。')
    )
  }
  const stop = [on('native:computers', draw), on('native:state', draw)]
  draw()
}
