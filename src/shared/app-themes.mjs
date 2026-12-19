/**
 * App 主題分兩類：淺底（light、deepseek、nailong）與深底（其餘）。
 * 原生視窗底色、編輯器、Mermaid、獨立視窗等只分得出深淺兩種，一律問這裡，別再寫死 === 'light'。
 */
const LIGHT_THEMES = new Set(['light', 'deepseek', 'nailong'])

/** @param {unknown} theme */
export function isLightTheme(theme) {
  return LIGHT_THEMES.has(String(theme))
}
