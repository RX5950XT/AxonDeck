/** App 自己更新：有新版時的入口與面板。查、下載、安裝都在外殼（`Updater.kt`）。 */
import { renderMarkdown } from '@desk/markdown.js'
import { native, on } from './bridge.js'
import { button, el, listRow, sheet, toast } from './ui.js'

/** @type {{ doing: string, percent: number, version: string, notes: string, size: number }} */
let now = { doing: 'idle', percent: 0, version: '', notes: '', size: 0 }
/** 比電腦的事件早掛上，畫面重畫時讀到的才是新的 */
on('native:update', ({ said, bad, ...next }) => {
  now = next
  document.getElementById('nav-me')?.classList.toggle('has-news', Boolean(now.version))
  if (said) toast(said, bad)
})
export const newVersion = () => now.version

const doingText = () => (now.doing === 'loading' ? `下載中 ${now.percent}%` : now.doing === 'installing' ? '安裝中' : '')

/** 有新版才有這一列 */
export const updateRow = () => now.version && listRow({ label: `有新版本 ${now.version}`, icon: 'download', value: doingText(), more: true, run: openUpdate })

/** 平常也看得到的那一列：現在的版本，點了去查 @param {string} version */
export const versionRow = (version) => updateRow() || listRow({ label: '檢查更新', icon: 'refresh', value: now.doing === 'checking' ? '正在查' : version, run: () => native('checkUpdate') })

export function openUpdate() {
  const words = el('div', 'doc md-content')
  const { version, notes, size } = now
  words.append(renderMarkdown(notes || '這版沒有寫說明。', 0, '', { openLink: (url) => native('openLink', url), image: (label) => document.createTextNode(label) }))
  const go = /** @type {HTMLButtonElement} */ (button({ label: '更新', className: 'btn btn-primary btn-wide sheet-go', run: () => native('update') }))
  const paint = () => {
    go.textContent = doingText() || `更新（${Math.ceil(size / 1024 / 1024)} MB）`
    go.disabled = now.doing !== 'idle'
  }
  const stop = on('native:update', paint)
  paint()
  sheet({ title: `AxonDeck ${version}`, body: [words, el('p', 'sheet-desc', '裝好時 App 會自己關掉，點通知就能回來。配對和設定都會留著。'), go], onClose: stop })
}
