/**
 * AxonDeck - 語音輸入桌面指示器（Renderer）
 *
 * 只做兩件事：把 main 送來的狀態畫成波形／訊息，以及把 ✕ ✓ 與翻譯語言轉成一則 IPC。
 * 這裡沒有麥克風、沒有模型、沒有金鑰——錄音在主視窗，其餘都在 main。
 */

const BAR_COUNT = 17
/** 音量歷史：新的從右邊進來，整排往左推，看起來就是「正在講」 */
const history = new Array(BAR_COUNT).fill(0)

const pill = document.getElementById('pill')
const wave = document.getElementById('hudWave')
const msg = document.getElementById('hudMsg')
const langBtn = document.getElementById('hudLang')
const langLabel = document.getElementById('hudLangLabel')
const menu = document.getElementById('hudLangMenu')
/** 游標離開多久就收起選單（這扇拿不到焦點，收不到「點到別處」） */
const MENU_CLOSE_MS = 700
const IS_LINUX = window.electronAPI?.platform === 'linux'
/** @type {number | undefined} */
let menuTimer
let translateKey = ''

/** @type {HTMLElement[]} */
const bars = []
for (let i = 0; i < BAR_COUNT; i++) {
  const bar = document.createElement('span')
  wave.appendChild(bar)
  bars.push(bar)
}

/**
 * 兩端壓低、中間放大的包絡。沒有它整排等高，看起來像進度條而不是波形。
 * @param {number} i
 * @returns {number}
 */
function envelope(i) {
  const t = (i / (BAR_COUNT - 1)) * 2 - 1 // -1…1
  return 0.35 + 0.65 * Math.cos((t * Math.PI) / 2) ** 2
}

/**
 * 峰值 → 條高。人耳是對數的，線性映射會讓正常說話只動一點點。
 * @param {number} level 0…1
 * @returns {number}
 */
function toHeight(level) {
  const shaped = Math.sqrt(Math.min(1, Math.max(0, level)))
  return 3 + shaped * 23
}

function paint() {
  for (let i = 0; i < BAR_COUNT; i++) {
    bars[i].style.height = `${Math.round(3 + (toHeight(history[i]) - 3) * envelope(i))}px`
  }
}

function reset() {
  history.fill(0)
  paint()
}

/** @param {boolean} open */
function toggleMenu(open) {
  menu.hidden = !open
  langBtn.setAttribute('aria-expanded', String(open))
}

/**
 * 每個音量 frame 都會帶一份，內容沒變就不重畫。
 * @param {{ lang: string, ready: boolean, options: Array<{ value: string, label: string }> } | null} translate
 */
function renderTranslate(translate) {
  const key = JSON.stringify(translate || null)
  if (key === translateKey) return
  translateKey = key
  const { lang = '', ready = false, options = [] } = translate || {}
  const active = ready && lang !== ''
  langBtn.classList.toggle('is-on', active)
  langLabel.textContent = active ? options.find((o) => o.value === lang)?.label || '' : ''
  if (!ready) {
    const note = document.createElement('p')
    note.textContent = '要翻譯，請先到「語音輸入」頁選整理模型'
    menu.replaceChildren(note)
    return
  }
  menu.replaceChildren(...options.map((o) => {
    const item = document.createElement('button')
    item.type = 'button'
    item.setAttribute('role', 'radio')
    item.setAttribute('aria-checked', String(o.value === lang))
    item.textContent = o.label
    item.addEventListener('click', () => {
      toggleMenu(false)
      fire(`translate:${o.value}`)
    })
    return item
  }))
}

/**
 * @param {{ state?: string, level?: number, message?: string, translate?: any }} payload
 */
function render(payload) {
  const state = payload?.state || 'idle'
  pill.classList.toggle('is-processing', state === 'processing')
  pill.classList.toggle('is-error', state === 'error')
  pill.classList.add('is-shown')
  renderTranslate(payload?.translate)
  if (state !== 'recording') toggleMenu(false)

  if (state === 'recording') {
    history.shift()
    history.push(Number(payload?.level) || 0)
    paint()
  } else if (state === 'error') {
    msg.textContent = payload?.message || '語音輸入失敗'
    msg.title = msg.textContent
    reset()
  } else {
    // 處理中：交給 CSS 的脈動，行內高度會蓋掉 keyframes，要清掉
    for (const bar of bars) bar.style.height = ''
  }
}

/** @param {'cancel'|'stop'|`translate:${string}`|`area:${string}`} action */
function fire(action) {
  window.electronAPI?.dictation?.hudAction(action)
}

document.getElementById('hudCancel').addEventListener('click', () => fire('cancel'))
document.getElementById('hudStop').addEventListener('click', () => fire('stop'))
// 視窗平常整片讓滑鼠穿過去（main 的 setIgnoreMouseEvents），只有游標進到藥丸才收回來，
// 錄音中使用者才點得到底下的輸入框、換位置填字。
for (const el of [pill, menu]) {
  el.addEventListener('mouseenter', () => {
    clearTimeout(menuTimer)
    window.electronAPI?.dictation?.hudAction('pointerIn')
  })
  el.addEventListener('mouseleave', () => {
    menuTimer = setTimeout(() => toggleMenu(false), MENU_CLOSE_MS)
    window.electronAPI?.dictation?.hudAction('pointerOut')
  })
}
langBtn.addEventListener('click', () => toggleMenu(menu.hidden))

// Linux 沒有「穿透但仍收得到滑鼠移動」，改由 main 把視窗剪成只剩藥丸與選單這塊
const AREA_PAD = 8
const areaWatcher = new ResizeObserver(() => {
  const boxes = [pill, menu].map((el) => el.getBoundingClientRect()).filter((box) => box.width > 0)
  if (!boxes.length) return
  const left = Math.min(...boxes.map((box) => box.left)) - AREA_PAD
  const top = Math.min(...boxes.map((box) => box.top)) - AREA_PAD
  const right = Math.max(...boxes.map((box) => box.right)) + AREA_PAD
  const bottom = Math.max(...boxes.map((box) => box.bottom)) + AREA_PAD
  fire(`area:${[left, top, right - left, bottom - top].map(Math.round).join(',')}`)
})
if (IS_LINUX) for (const el of [pill, menu]) areaWatcher.observe(el)

window.electronAPI?.dictation?.onHud(render)
reset()

// 測試用：CDP 可以直接驅動畫面，不必真的錄音
window.__hudRender = render
