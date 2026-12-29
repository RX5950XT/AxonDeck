/** 輸入框：附件、`@` 找檔案、`/` 指令。工作階段與 Axon 共用。 */
import { button, choose, el, haptic, toast } from './ui.js'

const MAX_FILES = 10
const MAX_BYTES = 200 * 1024 * 1024
const MAX_HINTS = 40
/** 每個對話各自的草稿 @type {Map<string, { text: string, files: any[] }>} */
const drafts = new Map()

/** 檔名對上的排前面，再來是路徑裡有的 @param {string[]} paths @param {string} query */
export function matchPaths(paths, query) {
  const need = query.toLowerCase()
  if (!need) return paths.slice(0, MAX_HINTS)
  const score = (path) => {
    const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
    return name.startsWith(need) ? 0 : name.includes(need) ? 1 : path.toLowerCase().includes(need) ? 2 : 9
  }
  return paths.map((path) => ({ path, rank: score(path) })).filter((row) => row.rank < 9)
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length).slice(0, MAX_HINTS).map((row) => row.path)
}

/**
 * @param {{ placeholder: string, send: (message: { text: string, files: Array<{ file: File, name: string, url: string }> }) => Promise<any>, stop?: () => any,
 *   paths?: () => Promise<string[]>, commands?: () => Promise<Array<{ name: string, note: string }>>, tools?: HTMLElement[], talk?: HTMLElement }} options
 */
export function createComposer({ placeholder, send, stop, paths, commands, tools = [], talk }) {
  const node = el('div', 'composer')
  const hints = el('div', 'composer-hints')
  const chips = el('div', 'composer-files')
  const input = el('textarea', 'composer-input')
  const bar = el('div', 'composer-bar')
  const go = button({ icon: 'send', title: '送出', className: 'composer-send', run: () => void submit() })
  let key = ''
  let files = []
  let busy = false
  let sending = false
  let token = null

  input.rows = 1
  input.placeholder = placeholder
  input.setAttribute('aria-label', '訊息')
  hints.hidden = true
  chips.hidden = true
  go.dataset.haptic = 'confirm'
  bar.append(button({ icon: 'plus', title: '加照片或檔案', className: 'icon-btn', run: pickSource }))
  if (paths) bar.append(button({ icon: 'at', title: '指定專案裡的檔案', className: 'icon-btn', run: () => type('@') }))
  if (commands) bar.append(button({ icon: 'slash', title: '指令', className: 'icon-btn', run: () => { if (!input.value) type('/'); else { input.setSelectionRange(0, 0); type('/') } } }))
  bar.append(...tools, el('span', 'spacer'), ...(talk ? [talk] : []), go)
  node.append(hints, chips, input, bar)

  const filled = () => Boolean(input.value.trim() || files.length)
  function refresh() {
    const stopping = busy && !filled() && stop
    go.replaceChildren(button({ icon: stopping ? 'stop' : 'send' }).firstChild)
    go.setAttribute('aria-label', stopping ? '停下來' : '送出')
    go.classList.toggle('is-stop', Boolean(stopping))
    go.disabled = sending || (!stopping && !filled())
  }

  async function submit() {
    if (busy && !filled() && stop) { stop(); return }
    if (sending || !filled()) return
    const message = { text: input.value.trim(), files }
    const from = key
    sending = true
    refresh()
    try {
      await send(message)
      // 傳檔要一陣子，這段時間可能換了對話、或又打了字：只收掉送出去的那份
      if (from !== key) drafts.delete(from)
      else {
        if (input.value.trim() === message.text) input.value = ''
        files = files.filter((row) => !message.files.includes(row))
        drawFiles()
        hideHints()
      }
    } catch (error) { toast(error.message, true) }
    sending = false
    refresh()
  }

  /* ── 附件 ── */

  function pickSource() {
    choose('加進訊息', [
      { label: '拍照', icon: 'camera', run: () => pick('image/*', true) },
      { label: '相簿', icon: 'image', run: () => pick('image/*') },
      { label: '檔案', icon: 'file', run: () => pick('*/*') }
    ])
  }
  function pick(accept, camera = false) {
    const chooser = el('input')
    chooser.type = 'file'
    chooser.accept = accept
    if (camera) chooser.setAttribute('capture', 'environment')
    else chooser.multiple = true
    chooser.addEventListener('change', () => attach([...chooser.files]))
    chooser.click()
  }
  function attach(list) {
    const fit = list.filter((file) => file.size <= MAX_BYTES)
    if (fit.length < list.length) toast('超過 200 MB 的檔案沒有加進來。', true)
    const rows = fit.map((file) => ({ file, name: file.name || '檔案', url: file.type.startsWith('image/') ? URL.createObjectURL(file) : '' }))
    if (files.length + rows.length > MAX_FILES) toast(`一次最多 ${MAX_FILES} 個檔案。`, true)
    files = [...files, ...rows].slice(0, MAX_FILES)
    drawFiles()
    refresh()
  }
  function drawFiles() {
    chips.hidden = !files.length
    chips.replaceChildren(...files.map((row) => {
      const chip = el('div', `composer-file${row.url ? ' is-image' : ''}`)
      if (row.url) { const img = el('img'); img.src = row.url; img.alt = row.name; chip.append(img) } else chip.append(el('span', '', row.name))
      chip.append(button({ icon: 'close', title: `拿掉 ${row.name}`, className: 'composer-file-remove', run: () => { files = files.filter((other) => other !== row); drawFiles(); refresh() } }))
      return chip
    }))
  }

  /* ── @ 與 / ── */

  function type(text) {
    const at = input.selectionStart
    const gap = text === '@' && at && !/\s/.test(input.value[at - 1]) ? ' ' : ''
    input.setRangeText(`${gap}${text}`, at, input.selectionEnd, 'end')
    input.focus()
    changed()
  }
  function hideHints() { hints.hidden = true; token = null }
  async function changed() {
    refresh()
    const before = input.value.slice(0, input.selectionStart)
    const command = commands && /^\/(\S*)$/.exec(before)
    const mention = paths && /(?:^|\s)@([^\s@]*)$/.exec(before)
    const mine = (token = command || mention ? {} : null)
    if (!mine) { hideHints(); return }
    const query = (command || mention)[1]
    let rows
    try {
      rows = command
        ? (await commands()).filter((row) => row.name.slice(1).toLowerCase().includes(query.toLowerCase())).sort((a, b) => Number(b.name.startsWith(`/${query}`)) - Number(a.name.startsWith(`/${query}`)))
        : matchPaths(await paths(), query).map((path) => ({ name: path.slice(path.lastIndexOf('/') + 1), note: path, insert: `@${path}` }))
    } catch { rows = [] }
    if (token !== mine) return
    if (!rows.length) { hints.hidden = true; return }
    hints.replaceChildren(...rows.map((row) => {
      const hint = el('button', 'composer-hint')
      hint.type = 'button'
      hint.append(el('strong', '', row.name), el('span', '', row.note))
      hint.addEventListener('click', () => {
        input.setRangeText(`${row.insert || row.name} `, input.selectionStart - query.length - 1, input.selectionStart, 'end')
        hideHints()
        input.focus()
        refresh()
      })
      return hint
    }))
    hints.hidden = false
    hints.scrollTop = 0
  }

  input.addEventListener('input', () => void changed())
  input.addEventListener('paste', (event) => {
    const pasted = [...(event.clipboardData?.files || [])]
    if (pasted.length) { event.preventDefault(); attach(pasted) }
  })
  refresh()

  return {
    node, input, attach,
    /** 換對話：手上寫到一半的先收好 */
    use(next) {
      if (key) drafts.set(key, { text: input.value, files })
      key = next
      const back = drafts.get(next)
      input.value = back?.text || ''
      files = back?.files || []
      hideHints()
      drawFiles()
      refresh()
    },
    setBusy(next) { if (busy !== next) { busy = next; refresh() } },
    setPlaceholder(text) { input.placeholder = text },
    /** 接在已經寫的前面 */
    putBack(text) { input.value = [text, input.value].filter((part) => part.trim()).join('\n'); refresh(); haptic('tick') }
  }
}
