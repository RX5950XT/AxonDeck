import { showToast } from './app.js'
import { toolIcon } from './ws-tool-icons.js'

/**
 * 就地二次確認，不跳視窗：第一下按鈕變紅等人再按，3 秒沒再按就收回。
 * 用在「按鈕就在眼前、一句話講得完後果」的動作；要列出一串東西給人看的才用 `askConfirm`。
 */

const ARM_MS = 3000
/** 連點兩下（double-click）不算確認過 */
const DOUBLE_CLICK_MS = 350

/** @type {WeakMap<HTMLButtonElement, { at: number, disarm: () => void }>} */
const armed = new WeakMap()

/**
 * @param {HTMLButtonElement} btn
 * @param {string} label 待確認時按鈕上的字（圖示按鈕改成打勾，這句放提示）
 * @param {string} [note] 後果；按鈕上寫不下的才給
 * @returns {boolean} 這一下算不算確認
 */
export function pressTwice(btn, label, note = '') {
  const pending = armed.get(btn)
  if (pending) {
    if (performance.now() - pending.at < DOUBLE_CLICK_MS) return false
    pending.disarm()
    return true
  }
  const saved = [...btn.childNodes]
  const { title } = btn
  const aria = btn.getAttribute('aria-label')
  const iconOnly = !btn.textContent.trim()
  // 字變短時按鈕不要縮，免得第二下點空
  btn.style.minWidth = `${btn.offsetWidth}px`
  if (iconOnly) btn.replaceChildren(toolIcon('check'))
  else btn.textContent = label
  btn.title = label
  btn.setAttribute('aria-label', label)
  btn.classList.add('is-armed')
  if (note) showToast(note, 'success', ARM_MS)
  const disarm = () => {
    clearTimeout(timer)
    armed.delete(btn)
    btn.replaceChildren(...saved)
    btn.title = title
    if (aria === null) btn.removeAttribute('aria-label')
    else btn.setAttribute('aria-label', aria)
    btn.style.minWidth = ''
    btn.classList.remove('is-armed')
  }
  const timer = setTimeout(disarm, ARM_MS)
  armed.set(btn, { at: performance.now(), disarm })
  return false
}
