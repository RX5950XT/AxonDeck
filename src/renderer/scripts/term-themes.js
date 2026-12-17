/**
 * 終端機配色表與桌布的套用。
 *
 * **key 要跟 `main.js` 的 `TERM_THEME_VALUES` 對齊**（那邊只驗 key，色碼只有這裡有）。
 *
 * 桌布的作法：把 xterm 的底色改成透明（`#00000000` ＋ `allowTransparency`），
 * 圖片鋪在 `.term-host` 自己的一層上，用 `opacity` 壓暗。這樣**只有底被換掉，
 * 文字那一層一個字都沒動**——前景色、選取反白、輸入法組字方塊照常。
 *
 * 沒有桌布時底色維持不透明：xterm 自己一格一格畫，半透明的底會讓捲動殘影疊在一起
 * （CLAUDE.md 的地雷，這裡刻意只在有圖時才開透明）。
 */

/**
 * 16 色 ANSI 調色盤，依 xterm 的順序：black red green yellow blue magenta cyan white，再來是 bright 版。
 * 沒給的主題用 xterm 內建那組（切主題時 `options.theme` 整份換掉，不會殘留上一個主題的顏色）。
 * @param {string} list 16 個色碼，空白分隔
 */
function ansi(list) {
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
  const colors = list.trim().split(/\s+/)
  return Object.fromEntries(colors.map((color, i) => [i < 8 ? names[i] : `bright${names[i - 8][0].toUpperCase()}${names[i - 8].slice(1)}`, color]))
}

const BLACK = { background: '#000000', foreground: '#e6e6e6', cursor: '#e6e6e6', selectionBackground: 'rgba(255, 255, 255, 0.25)' }

/**
 * 主題色。`app` 是跟著 App 主題走（＝這個功能加進來之前的樣子）；
 * `custom` 是全黑底加上使用者自己的背景圖——**背景圖只在 `custom` 顯示**，其他主題就是純色底。
 */
export const TERM_THEMES = {
  black: { label: '全黑', colors: BLACK },
  app: { label: '跟著 App 主題', colors: null },
  dracula: {
    label: 'Dracula',
    colors: { background: '#282a36', foreground: '#f8f8f2', cursor: '#ff79c6', selectionBackground: 'rgba(98, 114, 164, 0.5)',
      ...ansi('#21222c #ff5555 #50fa7b #f1fa8c #bd93f9 #ff79c6 #8be9fd #f8f8f2 #6272a4 #ff6e6e #69ff94 #ffffa5 #d6acff #ff92df #a4ffff #ffffff') }
  },
  onedark: {
    label: 'One Dark',
    colors: { background: '#282c34', foreground: '#abb2bf', cursor: '#528bff', selectionBackground: 'rgba(97, 175, 239, 0.28)',
      ...ansi('#3f4451 #e06c75 #98c379 #e5c07b #61afef #c678dd #56b6c2 #d7dae0 #5c6370 #ef7b84 #a9d18a #f0cc8c #74bdf5 #d38ae8 #67c5d1 #ffffff') }
  },
  monokai: {
    label: 'Monokai',
    colors: { background: '#272822', foreground: '#f8f8f2', cursor: '#f8f8f0', selectionBackground: 'rgba(248, 248, 242, 0.2)',
      ...ansi('#3e3d32 #f92672 #a6e22e #f4bf75 #66d9ef #ae81ff #a1efe4 #f8f8f2 #75715e #ff4f8f #b8f04a #ffd28c #85e4f5 #c4a3ff #b8f6ed #f9f8f5') }
  },
  nord: {
    label: 'Nord',
    colors: { background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', selectionBackground: 'rgba(136, 192, 208, 0.25)',
      ...ansi('#3b4252 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0 #e5e9f0 #4c566a #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #8fbcbb #eceff4') }
  },
  gruvbox: {
    label: 'Gruvbox Dark',
    colors: { background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', selectionBackground: 'rgba(235, 219, 178, 0.2)',
      ...ansi('#3c3836 #cc241d #98971a #d79921 #458588 #b16286 #689d6a #a89984 #928374 #fb4934 #b8bb26 #fabd2f #83a598 #d3869b #8ec07c #ebdbb2') }
  },
  tokyonight: {
    label: 'Tokyo Night',
    colors: { background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', selectionBackground: 'rgba(122, 162, 247, 0.3)',
      ...ansi('#15161e #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #a9b1d6 #414868 #ff8ea2 #b0db80 #eebf7c #8db2ff #c9acfc #95d8ff #c0caf5') }
  },
  catppuccin: {
    label: 'Catppuccin Mocha',
    colors: { background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', selectionBackground: 'rgba(147, 153, 178, 0.35)',
      ...ansi('#45475a #f38ba8 #a6e3a1 #f9e2af #89b4fa #f5c2e7 #94e2d5 #bac2de #585b70 #f38ba8 #a6e3a1 #f9e2af #89b4fa #f5c2e7 #94e2d5 #a6adc8') }
  },
  githubdark: {
    label: 'GitHub Dark',
    colors: { background: '#0d1117', foreground: '#e6edf3', cursor: '#2f81f7', selectionBackground: 'rgba(56, 139, 253, 0.3)',
      ...ansi('#484f58 #ff7b72 #3fb950 #d29922 #58a6ff #bc8cff #39c5cf #b1bac4 #6e7681 #ffa198 #56d364 #e3b341 #79c0ff #d2a8ff #56d4dd #ffffff') }
  },
  solarized: {
    label: 'Solarized Dark',
    colors: { background: '#002b36', foreground: '#93a1a1', cursor: '#b58900', selectionBackground: 'rgba(147, 161, 161, 0.28)',
      ...ansi('#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #eee8d5 #586e75 #cb4b16 #93a1a1 #b58900 #839496 #6c71c4 #2aa198 #fdf6e3') }
  },
  solarizedlight: {
    label: 'Solarized Light',
    colors: { background: '#fdf6e3', foreground: '#586e75', cursor: '#586e75', selectionBackground: 'rgba(7, 54, 66, 0.15)',
      ...ansi('#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #93a1a1 #002b36 #cb4b16 #586e75 #657b83 #839496 #6c71c4 #2aa198 #657b83') }
  },
  githublight: {
    label: 'GitHub Light',
    colors: { background: '#ffffff', foreground: '#1f2328', cursor: '#0969da', selectionBackground: 'rgba(9, 105, 218, 0.2)',
      ...ansi('#24292f #cf222e #116329 #4d2d00 #0969da #8250df #1b7c83 #6e7781 #57606a #a40e26 #1a7f37 #633c01 #218bff #a475f9 #3192aa #8c959f') }
  },
  christmas: {
    label: '聖誕夜',
    colors: { background: '#0c1814', foreground: '#f3ecdc', cursor: '#e8bb62', selectionBackground: 'rgba(232, 187, 98, 0.3)',
      ...ansi('#1f342b #e5545c #6fc98a #e8c06a #7fb0d8 #e58fb0 #7fd0c4 #e8e2d4 #5d7368 #ff7880 #8fe0a6 #f5d38a #9cc6ea #f2aac6 #9fe2d8 #fffaf0') }
  },
  custom: { label: '自訂', colors: BLACK }
}

/** 只有這個主題會顯示背景圖 */
export const CUSTOM_TERM_THEME = 'custom'

/** 沒設定過就是全黑（使用者要的預設） */
export const DEFAULT_TERM_THEME = 'black'

/** 背景圖強度的預設值。20% 疊在全黑上幾乎看不出來，選了圖會以為功能壞掉。 */
export const DEFAULT_TERM_BG_OPACITY = 45

/**
 * 背景圖強度的下限。**不可以是 0**：圖還在、`opacity: 0` 只是整張沒畫出來，
 * 使用者看到的就是「選了圖卻什麼都沒有」（實測使用者把滑桿拉到 0 之後回報功能壞掉）。
 * 真的不要圖是換成別的主題，不是把強度歸零。
 */
export const MIN_TERM_BG_OPACITY = 10

/**
 * `app` 主題要從 CSS 變數讀（深／淺色各一組），其餘直接查表。
 * @param {string} key
 * @returns {{ background: string, foreground: string, cursor: string, selectionBackground: string }}
 */
export function themeColorsOf(key) {
  const preset = TERM_THEMES[key] || TERM_THEMES[DEFAULT_TERM_THEME]
  if (preset.colors) return { ...preset.colors }
  const css = getComputedStyle(document.documentElement)
  const pick = (name, fallback) => (css.getPropertyValue(name).trim() || fallback)
  return {
    background: pick('--term-bg', '#0d1012'),
    foreground: pick('--term-fg', '#f4f1e8'),
    cursor: pick('--accent-primary', '#78a3b5'),
    selectionBackground: pick('--term-selection', 'rgba(120, 163, 181, 0.35)')
  }
}

/**
 * 目前的外觀設定。壞值一律退回預設（store 那邊已經驗過一次，這裡是第二道）。
 * @param {{ theme?: unknown, image?: unknown, opacity?: unknown }} raw
 * @returns {{ theme: string, image: string, opacity: number }}
 */
export function normalizeAppearance(raw) {
  const theme = typeof raw?.theme === 'string' && TERM_THEMES[raw.theme] ? raw.theme : DEFAULT_TERM_THEME
  // 背景圖只屬於「自訂」：其他主題就算 store 裡還留著檔名也不畫（切回自訂時圖還在）
  const image = theme === CUSTOM_TERM_THEME && typeof raw?.image === 'string' ? raw.image : ''
  // 低於下限（含舊設定裡的 0）一律當成「沒設定過」回預設：滑桿已經拉不到那裡了，
  // 留在 store 裡的只會是舊值，照著畫就是使用者回報的「選了圖卻什麼都沒有」。
  const raw0 = Math.round(Number(raw?.opacity))
  const opacity = Number.isFinite(raw0) && raw0 >= MIN_TERM_BG_OPACITY
    ? Math.min(100, raw0)
    : DEFAULT_TERM_BG_OPACITY
  return { theme, image, opacity }
}

const blobUrls = new Map()

/**
 * Chromium 會直接丟掉超過 2MB 的 CSS 自訂屬性值：3MB 的桌布 base64 後 4MB+，
 * 整張圖無聲消失（變數是空的、背景是 none）。所以大圖改轉成 blob: URL 再交給 CSS。
 * @param {string} dataUri
 * @returns {string}
 */
function cssImageUrl(dataUri) {
  // 終端機頁自己已經換成 blob: 了（terminal-page.js toBlobUrl），再 atob 一次會丟例外
  if (!dataUri.startsWith('data:')) return dataUri
  let url = blobUrls.get(dataUri)
  if (url) return url
  const comma = dataUri.indexOf(',')
  const type = /^data:([^;,]+)/.exec(dataUri)?.[1] || 'image/png'
  const binary = atob(dataUri.slice(comma + 1))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  url = URL.createObjectURL(new Blob([bytes], { type }))
  if (blobUrls.size >= 4) {
    const [oldest] = blobUrls.keys()
    URL.revokeObjectURL(blobUrls.get(oldest))
    blobUrls.delete(oldest)
  }
  blobUrls.set(dataUri, url)
  return url
}

/**
 * 把外觀套到畫面上：CSS 變數給桌布那一層，回傳的物件給 xterm。
 *
 * @param {HTMLElement | null} host `.term-host`
 * @param {{ theme: string, image: string, opacity: number }} appearance
 * @param {string} dataUri 桌布的 data: URI（空字串＝沒有桌布）
 * @returns {{ theme: object, allowTransparency: boolean }} 要塞進 xterm 的兩個選項
 */
export function applyAppearance(host, appearance, dataUri) {
  const colors = themeColorsOf(appearance.theme)
  const hasImage = Boolean(dataUri)
  if (host) {
    host.classList.toggle('has-term-bg', hasImage)
    host.style.setProperty('--term-theme-bg', colors.background)
    host.style.setProperty('--term-bg-image', hasImage ? `url("${cssImageUrl(dataUri)}")` : 'none')
    host.style.setProperty('--term-bg-opacity', String(appearance.opacity / 100))
  }
  return {
    // 有桌布才讓 xterm 的底透出去；沒有的話維持不透明（避免捲動殘影）
    theme: { ...colors, background: hasImage ? '#00000000' : colors.background },
    allowTransparency: hasImage
  }
}
