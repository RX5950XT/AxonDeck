/**
 * DeepSeek 鯨娘主題的動畫小女僕：每頁依版面放一個配合那頁在做的事的動作（寫程式、清點歸檔、記筆記、哼歌…）。
 *
 * 素材：開源桌寵 dsh-pet（PC2005-cloud，MIT）的透明 VP9-alpha webm；角色形象「大肥魚」為社群二創，
 * CC BY-NC-SA 4.0（原型 @上善無形、DeepSeek 版 @ZipZipPipe）。**不打包進 App**：主題開著才從 jsDelivr
 * 載（釘在某個 commit，內容不會變），離線就只少了動畫。CSP 的 media-src 只多開這一個主機。
 *
 * 每支影片 640×360、10 秒循環，人物在正中間。只在主題是 deepseek 時掛上；
 * 看不到的（那一格不是空的、頁面藏起來）就暫停，換掉主題就整個拆掉，不留解碼器。
 */

const BASE = 'https://cdn.jsdelivr.net/gh/PC2005-cloud/dsh-pet@41adc398ee51c7cd966e01f8d97a906c7a363199/dsh-pet/assets/webm/'

/**
 * host：掛在哪個「不會被重畫」的元素裡；kind：版型（main.css 的 .ds-pet--<kind>）
 * @type {{ host: string, action: string, kind: string, where?: 'prepend' | 'after' }[]}
 */
const SPOTS = [
  { host: '.header-drag-spacer', action: '', kind: 'peek' },
  { host: '#termEmpty', action: '写代码', kind: 'hero', where: 'prepend' },
  { host: '#exDetail', action: '工作状态-清点归档', kind: 'explorer', where: 'after' },
  { host: '#translateInputPane', action: '轻快记录', kind: 'pane' },
  { host: '.translate-pane:not(#translateInputPane)', action: '工作状态-思考冒泡', kind: 'pane' },
  { host: '.speech-compose', action: '悠闲哼歌', kind: 'compose' },
  { host: '.stt-column-recorder', action: '原地敲击桌面互动', kind: 'column' },
  { host: '.stt-column-live', action: '轻快记录', kind: 'column' },
  { host: '#settingsNav', action: '女仆屈膝礼仪', kind: 'nav' },
]

/** 標題列探頭每頁換一個（只看得到頭，挑頭部有表情或小特效的動作） */
const PEEK_BY_PAGE = {
  chat: '点击回应-元气挥手',
  browser: '东张西望',
  explorer: '点击回应-害羞惊讶',
  stt: '点击回应-挠痒咯咯笑',
  translate: '点击回应-傲娇生气',
  speech: '待机呼吸休闲',
  imagegen: '凭空生花',
  sysmon: '工作状态-垂头叹气冒汗',
  hfmodels: '吃Token',
  settings: '哈欠连天',
}

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
/** @type {IntersectionObserver | null} */
let observer = null

function onVisibility(entries) {
  for (const entry of entries) {
    const video = /** @type {HTMLVideoElement} */ (entry.target.firstElementChild)
    if (entry.isIntersecting && !document.hidden && !reduceMotion.matches) video.play().catch(() => {})
    else video.pause()
  }
}

function mount() {
  observer = new IntersectionObserver(onVisibility)
  const page = document.querySelector('section.page')?.id.replace(/^page-/, '') ?? ''
  for (const spot of SPOTS) {
    const host = document.querySelector(spot.host)
    const action = spot.action || PEEK_BY_PAGE[page] || '东张西望'
    if (!host) continue
    const wrap = document.createElement('div')
    wrap.className = `ds-pet ds-pet--${spot.kind}`
    wrap.setAttribute('aria-hidden', 'true')
    const video = document.createElement('video')
    Object.assign(video, { muted: true, loop: true, playsInline: true, preload: 'auto', disablePictureInPicture: true })
    video.src = BASE + encodeURIComponent(action) + '.webm'
    wrap.append(video)
    if (spot.where === 'prepend') host.prepend(wrap)
    else if (spot.where === 'after') host.after(wrap)
    else host.append(wrap)
    observer.observe(wrap)
  }
}

function unmount() {
  observer?.disconnect()
  observer = null
  for (const wrap of document.querySelectorAll('.ds-pet')) {
    const video = wrap.querySelector('video')
    video?.pause()
    video?.removeAttribute('src')
    video?.load()
    wrap.remove()
  }
}

document.addEventListener('visibilitychange', () => {
  if (!observer) return
  observer.takeRecords()
  for (const wrap of document.querySelectorAll('.ds-pet')) {
    observer.unobserve(wrap)
    observer.observe(wrap)
  }
})

/** @param {string} theme */
export function syncDeepseekPets(theme) {
  if (theme === 'deepseek') {
    if (!observer) mount()
  } else if (observer) {
    unmount()
  }
}
