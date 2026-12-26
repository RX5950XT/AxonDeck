/**
 * App 主題分兩類：淺底（light、deepseek、nailong）與深底（其餘）。
 * 原生視窗底色、編輯器、Mermaid、獨立視窗等只分得出深淺兩種，一律問這裡，別再寫死 === 'light'。
 */
const LIGHT_THEMES = new Set(['light', 'deepseek', 'nailong'])

/** @param {unknown} theme */
export function isLightTheme(theme) {
  return LIGHT_THEMES.has(String(theme))
}

/**
 * 原生視窗要的實色（標題列、開窗底色與上面的字），跟 themes.css 的 --app-bg／--text-primary 一致。
 * `window` 只有背景另外畫了場景的主題才給（聖誕節的夜空），沒給就用 background。
 * 新增主題的檢查清單在 AGENTS.md「主題一致」。
 * @type {Record<string, { background: string, text: string, window?: string }>}
 */
const FRAMES = {
  dark: { background: '#111417', text: '#f4f1e8' },
  black: { background: '#000000', text: '#ececec' },
  light: { background: '#e9eeec', text: '#1e2528' },
  christmas: { background: '#10201a', text: '#fbf6ec', window: '#160e30' },
  deepseek: { background: '#eef2ff', text: '#17204a' },
  nailong: { background: '#fff8e4', text: '#3a2810' }
}

export const THEMES = Object.keys(FRAMES)

/** 認不得的一律當深色 @param {unknown} theme */
export function normalizeTheme(theme) {
  return THEMES.includes(String(theme)) ? String(theme) : 'dark'
}

/** @param {unknown} theme @returns {{ background: string, text: string, window: string }} */
export function themeFrame(theme) {
  const frame = FRAMES[normalizeTheme(theme)]
  return { window: frame.background, ...frame }
}
