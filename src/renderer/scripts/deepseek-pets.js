/**
 * DeepSeek 鯨娘主題的動畫角色：每頁依版面放一個配合那頁在做的事的動作（寫程式、抱資料夾、唱歌、搧風、吃 Token…）。
 *
 * 素材：同人精緻重繪版，以固定角色設定生關鍵格＋RIFE 補幀（首尾同一格，無縫循環），綠底去背成透明 VP9 webm，
 * 裁到剛好貼齊角色（框的底邊＝腳底／手緣，能自然坐在分隔線與標題列花邊後）。隨 App 打包，離線可用。
 * 角色形象「大肥魚」為社群二創（CC BY-NC-SA 4.0，原型 @上善無形、DeepSeek 版 @ZipZipPipe），僅供非商業同人使用。
 * 掛上、暫停、拆掉都在 theme-pets.js。
 */

const CLIPS = import.meta.glob('../assets/deepseek/*.webm', { eager: true, query: '?url', import: 'default' })

/** @type {import('./theme-pets.js').PetSpot[]} */
const SPOTS = [
  { host: '.header-drag-spacer', action: '', kind: 'peek' },
  { host: '#termEmpty', action: 'code', kind: 'hero', where: 'prepend' },
  { host: '#chatMessages', action: 'wave', kind: 'chat', where: 'after' },
  { host: '#browserPanel', action: 'look', kind: 'browser' },
  { host: '#exDetail', action: 'files', kind: 'explorer', where: 'after' },
  { host: '#exEmpty', action: 'think', kind: 'folder', where: 'after' },
  { host: '.stt-column-file', action: 'note', kind: 'column' },
  { host: '.stt-column-recorder', action: 'sing', kind: 'column' },
  { host: '.stt-column-live', action: 'listen', kind: 'column' },
  { host: '#translateInputPane', action: 'note', kind: 'pane' },
  { host: '.translate-pane:not(#translateInputPane)', action: 'think', kind: 'pane' },
  { host: '.speech-compose', action: 'sing', kind: 'compose' },
  { host: '#imagegenEmpty', action: 'paint', kind: 'hero', where: 'prepend' },
  { host: '#sysmonRail', action: 'fan', kind: 'rail' },
  { host: '#diskMapHost', action: 'look', kind: 'disk' },
  { host: '#hfSubtabs', action: 'token', kind: 'tabs' },
  { host: '#hfDetail', action: 'look', kind: 'model', where: 'after' },
  { host: '#settingsNav', action: 'sleep', kind: 'nav' },
]

/** 標題列探頭每頁換一個表情 */
const PEEK_BY_PAGE = {
  chat: 'peek-hi',
  browser: 'peek-side',
  explorer: 'peek-shy',
  stt: 'peek-huh',
  translate: 'peek-pout',
  speech: 'peek-laugh',
  imagegen: 'peek-love',
  sysmon: 'peek-sweat',
  hfmodels: 'peek-smug',
  settings: 'peek-sleepy',
}

export default {
  prefix: 'ds-pet',
  spots: SPOTS,
  peekByPage: PEEK_BY_PAGE,
  peekDefault: 'peek-hi',
  src: (action) => CLIPS[`../assets/deepseek/${action}.webm`],
}
