/** 匯入文字檔的解碼：先當 UTF-8（或 UTF-16），不合法再當 Big5。 @param {ArrayBuffer} buffer */
export function decodeText(buffer) {
  const [a, b] = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength))
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(buffer)
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(buffer)
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer) } catch { return new TextDecoder('big5').decode(buffer) }
}

/**
 * 把檔案拖進頁面就匯入；拖著的時候 `target` 會有 `is-drop`。
 * @param {HTMLElement} page
 * @param {HTMLElement} target
 * @param {() => boolean} ready
 * @param {(file: File) => void} onFile
 */
export function bindDrop(page, target, ready, onFile) {
  const files = (event) => event.dataTransfer?.types.includes('Files') && ready()
  let depth = 0
  const mark = (value) => { depth = Math.max(0, value); target.classList.toggle('is-drop', depth > 0) }
  page.addEventListener('dragenter', (event) => { if (files(event)) mark(depth + 1) })
  page.addEventListener('dragleave', (event) => { if (files(event)) mark(depth - 1) })
  page.addEventListener('dragover', (event) => { if (files(event)) event.preventDefault() })
  page.addEventListener('drop', (event) => {
    if (!files(event)) return
    event.preventDefault()
    mark(0)
    if (event.dataTransfer.files[0]) onFile(event.dataTransfer.files[0])
  })
}
