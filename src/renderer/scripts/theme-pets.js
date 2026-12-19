/**
 * App 主題的動畫角色：把透明影片掛到各頁「不會被重畫」的元素裡。哪一頁放什麼動作由各主題自己的清單決定
 * （deepseek-pets.js、nailong-pets.js），位置與大小在各主題的 CSS（`.<prefix>--<kind>`）。
 *
 * 看不到的（那一格不是空的、頁面藏起來）就暫停，換掉主題就整個拆掉，不留解碼器。
 *
 * @typedef {{ host: string, action: string, kind: string, where?: 'prepend' | 'after' }} PetSpot action 空字串＝標題列探頭，依頁挑
 * @typedef {{ prefix: string, spots: PetSpot[], peekByPage: Record<string, string>, peekDefault: string,
 *   src: (action: string) => string }} PetTheme
 */

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
/** @type {IntersectionObserver | null} */
let observer = null
/** @type {PetTheme | null} */
let mounted = null

const wraps = () => document.querySelectorAll('.theme-pet')

function onVisibility(entries) {
  for (const entry of entries) {
    const video = /** @type {HTMLVideoElement} */ (entry.target.firstElementChild)
    if (entry.isIntersecting && !document.hidden && !reduceMotion.matches) video.play().catch(() => {})
    else video.pause()
  }
}

/** @param {PetTheme} theme */
function mount(theme) {
  mounted = theme
  observer = new IntersectionObserver(onVisibility)
  const page = document.querySelector('section.page')?.id.replace(/^page-/, '') ?? ''
  for (const spot of theme.spots) {
    const host = document.querySelector(spot.host)
    if (!host) continue
    const wrap = document.createElement('div')
    wrap.className = `theme-pet ${theme.prefix} ${theme.prefix}--${spot.kind}`
    wrap.setAttribute('aria-hidden', 'true')
    const video = document.createElement('video')
    Object.assign(video, { muted: true, loop: true, playsInline: true, preload: 'auto', disablePictureInPicture: true })
    video.src = theme.src(spot.action || theme.peekByPage[page] || theme.peekDefault)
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
  mounted = null
  for (const wrap of wraps()) {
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
  for (const wrap of wraps()) {
    observer.unobserve(wrap)
    observer.observe(wrap)
  }
})

/** 換成這個主題的角色；沒有角色的主題給 null @param {PetTheme | null} theme */
export function syncThemePets(theme) {
  if (theme === mounted) return
  unmount()
  if (theme) mount(theme)
}
