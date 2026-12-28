/**
 * 內建瀏覽器的快捷鍵表。焦點在網頁裡時由 main 用（`before-input-event` 的 input）、
 * 在外殼（網址列、分頁列）時由畫面用（KeyboardEvent 先過 `inputOfEvent`），兩邊同一張表才不會各走各的。
 *
 * Mac 刻意不收 ⌥←／→、⌘←／→、⌥D：那是移動游標與打字用的鍵，收了在網頁裡就不能好好編輯文字；
 * 上一頁／下一頁走 ⌘[／⌘]。
 */

/** @param {KeyboardEvent} event */
export const inputOfEvent = (event) => ({
  type: 'keyDown', key: event.key, code: event.code, isAutoRepeat: event.repeat,
  control: event.ctrlKey, meta: event.metaKey, alt: event.altKey, shift: event.shiftKey
})

/** @param {any} input @param {string} plat process.platform 的值 */
export function matchBrowserShortcut(input, plat) {
  if (!input || input.type !== 'keyDown') return null
  const isMac = plat === 'darwin'
  // AltGr 會同時帶 control + alt，兩者互斥避免誤觸；macOS 主修飾鍵為 Command (meta)
  const ctrl = Boolean(input.control) && !input.alt && !input.meta
  const meta = Boolean(input.meta) && !input.control && !input.alt
  const primary = isMac ? meta : ctrl
  const alt = Boolean(input.alt) && !input.control && !input.meta
  const metaAlt = isMac && Boolean(input.meta) && Boolean(input.alt) && !input.control
  const plain = !input.control && !input.alt && !input.meta
  const shift = Boolean(input.shift)
  const key = String(input.key || '')
  const lower = key.toLowerCase()
  const code = String(input.code || '')

  if (primary && (code === 'Equal' || code === 'NumpadAdd' || key === '+' || key === '=')) return { scope: 'page', action: 'zoom-in' }
  if (primary && !shift && (code === 'Minus' || code === 'NumpadSubtract' || key === '-')) return { scope: 'page', action: 'zoom-out' }
  if (input.isAutoRepeat) return null

  if (primary && !shift && (code === 'Digit0' || code === 'Numpad0')) return { scope: 'page', action: 'zoom-reset' }
  if (key === 'F5' && !alt && !input.meta) return { scope: 'page', action: (shift || input.control) ? 'reload-hard' : 'reload' }
  if (primary && (code === 'KeyR' || lower === 'r')) return { scope: 'page', action: shift ? 'reload-hard' : 'reload' }
  if ((!isMac && alt && !shift && key === 'ArrowLeft') || (isMac && meta && !shift && code === 'BracketLeft')) {
    return { scope: 'page', action: 'back' }
  }
  if ((!isMac && alt && !shift && key === 'ArrowRight') || (isMac && meta && !shift && code === 'BracketRight')) {
    return { scope: 'page', action: 'forward' }
  }
  if ((plain && !shift && key === 'F12')
    || (primary && shift && (code === 'KeyI' || lower === 'i'))
    || (metaAlt && !shift && (code === 'KeyI' || lower === 'i'))) {
    return { scope: 'page', action: 'devtools' }
  }

  if ((primary && !shift && (code === 'KeyL' || lower === 'l')) || (!isMac && alt && !shift && (code === 'KeyD' || lower === 'd'))) {
    return { scope: 'host', action: 'focus-url', focusHost: true }
  }
  if (primary && !shift && (code === 'KeyF' || lower === 'f')) return { scope: 'host', action: 'find', focusHost: true }
  if ((plain && key === 'F3') || (isMac && meta && (code === 'KeyG' || lower === 'g'))) return { scope: 'host', action: shift ? 'find-prev' : 'find-next' }
  if (primary && !shift && (code === 'KeyT' || lower === 't')) return { scope: 'host', action: 'new-tab', focusHost: true }
  if (primary && shift && (code === 'KeyT' || lower === 't')) return { scope: 'host', action: 'new-terminal', focusHost: true }
  if (primary && (code === 'KeyW' || lower === 'w')) return { scope: 'host', action: 'close-tab' }
  if (primary && shift && (code === 'KeyP' || lower === 'p')) return { scope: 'host', action: 'command-palette', focusHost: true }
  if (ctrl && (key === 'Tab' || code === 'Tab')) return { scope: 'host', action: shift ? 'prev-tab' : 'next-tab' }
  if (metaAlt && !shift && key === 'ArrowRight') return { scope: 'host', action: 'next-tab' }
  if (metaAlt && !shift && key === 'ArrowLeft') return { scope: 'host', action: 'prev-tab' }
  if (ctrl && !shift && key === 'PageDown') return { scope: 'host', action: 'next-tab' }
  if (ctrl && !shift && key === 'PageUp') return { scope: 'host', action: 'prev-tab' }
  if (primary && !shift && (/^Digit([1-9])$/.test(code) || /^Numpad([1-9])$/.test(code))) {
    return { scope: 'host', action: `tab-${code.slice(-1)}` }
  }
  return null
}
