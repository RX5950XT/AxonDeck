/**
 * 按鍵：畫面上的提示一律照 Windows 寫（`Ctrl+T`、`F5`、`Alt+←`），Mac 由這裡換成 ⌘T、⌘R、⌘[。
 * index.html 與各視窗頁的 title／placeholder／文字開頁時一次換好（`applyKeyHints`）；
 * JS 產生的字串自己包一層 `keyHint()`。Windows、Linux 原樣。
 *
 * 不 import 任何東西：彈出的瀏覽器視窗、擴充功能管理頁也要用，那兩頁沒有 electronAPI。
 */

export const IS_MAC = typeof navigator !== 'undefined' && /^Mac/.test(navigator.platform || '')

/** 主要的修飾鍵：Mac 是 ⌘，其他是 Ctrl @param {KeyboardEvent | MouseEvent} event */
export const primaryKey = (event) => (IS_MAC ? event.metaKey : event.ctrlKey)

/** Ctrl+滾輪縮放；Mac 多收 ⌘+滾輪（觸控板兩指開合送來的本來就是 ctrlKey） @param {WheelEvent} event */
export const zoomKey = (event) => event.ctrlKey || (IS_MAC && event.metaKey)

/** 拖放時強制複製：Mac 照 Finder 用 ⌥ @param {DragEvent} event */
export const copyDragKey = (event) => (IS_MAC ? event.altKey : event.ctrlKey)

/** 換了修飾鍵也對不上的組合：Mac 上本來就是另一顆 */
const MAC_ONLY = {
  'Ctrl+Tab': '⌃Tab',
  'Ctrl+G': '⌃G',
  'Ctrl+H': '⌥⌘F',
  'Alt+←': '⌘[',
  'Alt+→': '⌘]',
  'Alt+Enter': '⌘I',
  F3: '⌘G',
  F5: '⌘R',
  F12: '⌥⌘I'
}
/** 蘋果選單的排列順序 */
const GLYPHS = [['Alt', '⌥'], ['Shift', '⇧'], ['Ctrl', '⌘']]
const COMBO = /(?:(?:Ctrl|Alt|Shift)\s*[+＋]\s*)+(?:F\d{1,2}|[A-Za-z]+|\d|[^\s\w])|\bF(?:3|5|12)\b/g

/** @param {string} combo */
function macCombo(combo) {
  const parts = combo.split(/\s*[+＋]\s*/)
  const known = MAC_ONLY[parts.join('+')]
  if (known) return known
  const key = parts[parts.length - 1]
  return GLYPHS.filter(([name]) => parts.slice(0, -1).includes(name)).map(([, glyph]) => glyph).join('') + key
}

/** 只換名稱、不碰按鍵：訊息裡可能有檔名，不能把「F3 報表」換成 ⌘G @param {string} text @param {boolean} [mac] */
export function platformWords(text, mac = IS_MAC) {
  return mac ? String(text).replace(/系統匣/g, '選單列').replace(/資源回收筒/g, '垃圾桶') : text
}

/** Windows 寫法的提示 → 這台電腦的寫法 @param {string} text @param {boolean} [mac] */
export function keyHint(text, mac = IS_MAC) {
  if (!mac) return text
  return platformWords(text, mac).replace('Ctrl+R / F5', 'F5').replace(/右\s?Alt/g, '右 ⌥').replace(COMBO, macCombo)
}

/**
 * 一行用法：`[Enter] 送出　[Shift+Enter] 換行`，方括號裡的畫成按鍵膠囊。
 * @param {Element} el @param {string} text
 */
export function setKeyLine(el, text) {
  el.replaceChildren(...text.split(/\[([^\]]+)\]/).map((part, i) => {
    if (i % 2 === 0) return part // 有括號的都落在奇數位
    const kbd = document.createElement('kbd')
    kbd.className = 'keycap'
    kbd.textContent = keyHint(part)
    return kbd
  }))
}

/** 把頁面上寫死的提示換成 Mac 的寫法；開頁時叫一次 @param {Document} [doc] */
export function applyKeyHints(doc = typeof document !== 'undefined' ? document : undefined) {
  if (!IS_MAC || !doc?.body) return
  for (const attr of ['title', 'placeholder', 'aria-label']) {
    for (const el of doc.querySelectorAll(`[${attr}]`)) {
      const text = el.getAttribute(attr) || ''
      const next = keyHint(text)
      if (next !== text) el.setAttribute(attr, next)
    }
  }
  for (const kbd of doc.querySelectorAll('kbd')) {
    if (kbd.textContent === '右 Alt') kbd.textContent = '右 ⌥ Option'
  }
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */)
  while (walker.nextNode()) {
    const node = walker.currentNode
    if (/^(?:SCRIPT|STYLE|TEXTAREA)$/.test(node.parentElement?.tagName || '')) continue
    const next = keyHint(node.nodeValue || '')
    if (next !== node.nodeValue) node.nodeValue = next
  }
}
