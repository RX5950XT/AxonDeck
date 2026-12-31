/** 文字轉語音頁「聲音」清單的每一列。 */
import { svgIcon } from './speech-wave.js'

/** @param {{ id: string, name: string, meta?: string, invalid?: boolean, listen?: boolean, remove?: string }} voice */
export function voiceRow({ id, name, meta = '', invalid = false, listen = false, remove = '' }) {
  const row = document.createElement('li')
  const pick = document.createElement('button')
  pick.type = 'button'
  pick.className = 'speech-voice-pick'
  pick.setAttribute('role', 'radio')
  pick.dataset.voice = id
  pick.disabled = invalid
  pick.innerHTML = '<span class="voice-name"></span><span class="voice-meta"></span>'
  pick.querySelector('.voice-name').textContent = name
  pick.querySelector('.voice-meta').textContent = meta
  row.append(pick)
  const tool = (className, glyph, label) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `btn-icon ${className}`
    button.title = button.ariaLabel = label
    button.innerHTML = svgIcon(glyph)
    row.append(button)
    return button
  }
  if (listen && !invalid) tool('voice-listen', 'play', `試聽${name}`).dataset.listen = id
  if (remove) tool('voice-delete', 'trash', `刪除聲音「${remove}」`).dataset.remove = remove
  return row
}

/** @param {string} title */
export function groupRow(title) {
  const row = document.createElement('li')
  row.className = 'speech-voice-group'
  row.setAttribute('role', 'presentation')
  row.textContent = title
  return row
}
