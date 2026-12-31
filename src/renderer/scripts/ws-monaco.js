/**
 * 工作區編輯器的 Monaco 外殼（語法高亮＋真正的 diff 編輯器）。
 *
 * **走 AMD 的 `min/vs`，不是 ESM 的 `esm/vs`**：ESM 那份裡面有 98 個
 * `import './x.css'`，瀏覽器沒有 bundler 幫忙把 CSS 變成模組，一 import 就死。
 * AMD 那份自帶 `loader.js`，CSS 是獨立一支 `editor.main.css`，直接 `<link>` 就好。
 *
 * **沒有 Worker，所以沒有 IntelliSense**：打包版的 renderer 跑在 `file://` 上，
 * Chromium 預設不准 `file://` 開 Worker（要 `--allow-file-access-from-files`，
 * 那等於把整台機器的檔案交出去）。所以四個要 Worker 的語言服務
 * （TS／JSON／CSS／HTML）一律關掉診斷，`getWorker` 回一顆什麼都不做的假 Worker——
 * **不能讓它拋例外**，否則每敲一個字 console 就噴一次。
 * 語法高亮本身是 Monarch、跑在主執行緒，完全不受影響。
 *
 * 載入失敗（檔案被排掉、CSP 擋住）時整支回 null，呼叫端退回原本的 `<textarea>`。
 */

import { isLightTheme } from '../../shared/app-themes.mjs'
import { attachEditorMenu } from './ws-monaco-menu.js'

/** monaco 的 AMD 根目錄。dev 走 vite 的 http、打包版走 file://，兩邊都是相對這支檔案 */
const VS = new URL('../../../node_modules/monaco-editor/min/vs', import.meta.url).href

/** @type {Promise<any> | null} 載入只跑一次；失敗也記住（不要每開一個檔就重試一輪） */
let loading = null

/** @type {Map<string, any>} 分頁 id → ITextModel（每個檔案各自留著捲動位置與復原歷程） */
const models = new Map()
const MODEL_CACHE_MAX_COUNT = 24
const MODEL_CACHE_MAX_BYTES = 32 * 1024 * 1024

/**
 * model → 它現在裝的內容。
 *
 * 沒有這一份的話，每次切分頁都得 `model.getValue()` 才知道內容有沒有變——那是
 * 把整個檔案再複製一份出來只為了比對，大檔案切個分頁就是好幾 MB 的垃圾。
 * 這裡存的是字串**參考**（JS 字串不可變），不佔額外記憶體。
 *
 * @type {WeakMap<any, string>}
 */
const modelText = new WeakMap()

/** @type {Map<string, { original: any, modified: any, originalText: string, modifiedText: string }>} */
const diffModels = new Map()

/**
 * 載入 Monaco。**惰性**：只有真的開了編輯器分頁才會走到這裡
 * （那是 16MB 的 AMD 包，不該進開機路徑）。
 *
 * @returns {Promise<any | null>} monaco 的全域物件；載不起來回 null
 */
export function loadMonaco() {
  if (loading) return loading
  loading = new Promise((resolve, reject) => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = `${VS}/editor/editor.main.css`
    document.head.appendChild(link)

    const globals = /** @type {any} */ (window)

    const script = document.createElement('script')
    script.src = `${VS}/loader.js`
    script.onerror = () => reject(new Error('MONACO_LOADER'))
    script.onload = () => {
      const amd = globals.require
      if (!amd || typeof amd.config !== 'function') {
        reject(new Error('MONACO_AMD'))
        return
      }
      const start = (/** @type {object} */ nls) => {
        amd.config({ paths: { vs: VS }, ...nls })
        amd(['vs/editor/editor.main'], () => resolve(globals.monaco), reject)
      }
      // 中文字串：模組名自己就帶 .js，AMD 會把它當網址、找不到，所以先用 <script> 載進來登記好。
      // 載不到就用英文，不影響編輯。
      const words = document.createElement('script')
      words.src = `${VS}/nls.messages.zh-tw.js.js`
      words.onload = () => start({ 'vs/nls': { availableLanguages: { '*': 'zh-tw.js' } } })
      words.onerror = () => start({})
      document.head.appendChild(words)
    }
    document.head.appendChild(script)
  }).then((monaco) => {
    configure(monaco)
    return monaco
  }).catch(() => null)
  return loading
}

/**
 * 關掉會去要 Worker 的東西，並定義兩套跟 App 主題對齊的佈景。
 * @param {any} monaco
 */
function configure(monaco) {
  const langs = monaco.languages
  const off = { noSemanticValidation: true, noSyntaxValidation: true, noSuggestionDiagnostics: true }
  try {
    langs.typescript?.typescriptDefaults?.setDiagnosticsOptions(off)
    langs.typescript?.javascriptDefaults?.setDiagnosticsOptions(off)
    langs.json?.jsonDefaults?.setDiagnosticsOptions({ validate: false, schemaValidation: 'ignore' })
    langs.css?.cssDefaults?.setOptions({ validate: false })
    langs.css?.scssDefaults?.setOptions({ validate: false })
    langs.css?.lessDefaults?.setOptions({ validate: false })
  } catch {
    // 某個語言沒被打包進來就算了，高亮不受影響
  }

  applyTheme(monaco)
  // 主題是改 <html> 的 data-theme，沒有事件可以聽——盯著那個屬性就好
  new MutationObserver(() => applyTheme(monaco))
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
}

/** Monaco 顏色 → themes.css 代幣；`extendThemes` 可以替單一視窗補色（例如獨立編輯視窗的縮圖地圖） */
let themeTokens = {
  'editor.selectionBackground': '--selection-bg',
  'editor.foreground': '--text-primary',
  'editorCursor.foreground': '--accent-primary',
  'editorLineNumber.foreground': '--text-tertiary',
  'editorLineNumber.activeForeground': '--text-primary',
  // 尋找列、右鍵選單、建議清單
  'editorWidget.background': '--surface-solid',
  'editorWidget.foreground': '--text-primary',
  'editorWidget.border': '--glass-border-strong',
  'input.background': '--app-bg',
  'input.foreground': '--text-primary',
  'focusBorder': '--accent-primary',
  'menu.background': '--surface-solid',
  'menu.foreground': '--text-primary',
  'menu.selectionBackground': '--select-option-selected',
  'menu.selectionForeground': '--select-option-selected-text'
}

/** Monaco 只收 #rrggbbaa，代幣有 hex 也有 rgba() @param {string} color */
function toHex(color) {
  const parts = /^rgba?\(([^)]+)\)$/.exec(color)?.[1].split(',').map(Number)
  if (!parts) return color
  const [r, g, b, a = 1] = parts
  return `#${[r, g, b, Math.round(a * 255)].map((n) => n.toString(16).padStart(2, '0')).join('')}`
}

/**
 * 替這個視窗的佈景補幾個顏色（不影響其他視窗：每扇窗各有一份 monaco）。
 * @param {any} monaco
 * @param {Record<string, string>} extra Monaco 顏色 → CSS 代幣
 */
export function extendThemes(monaco, extra) {
  themeTokens = { ...themeTokens, ...extra }
  applyTheme(monaco)
}

/**
 * 跟著 App 的 `data-theme` 換佈景。
 * @param {any} monaco
 */
function applyTheme(monaco) {
  if (!monaco) return
  const light = isLightTheme(document.documentElement.getAttribute('data-theme'))
  const css = getComputedStyle(document.documentElement)
  const colors = Object.fromEntries(Object.entries(themeTokens).map(([key, token]) => [key, toHex(css.getPropertyValue(token).trim())]))
  monaco.editor.defineTheme('axondeck', {
    base: light ? 'vs' : 'vs-dark',
    inherit: true,
    rules: [],
    // 背景給全透明讓底下的玻璃面板透出來，寫死的話一換主題就看到一塊突兀的方塊
    colors: { 'editor.background': '#00000000', 'editorGutter.background': '#00000000', ...colors }
  })
  monaco.editor.setTheme('axondeck')
}

/**
 * 檔名 → monaco 的語言 id。**問 monaco 自己的註冊表**，不要自己維護一張對照表
 * （那張表一定會跟它的 90 幾種語言脫節）。
 *
 * @param {any} monaco
 * @param {string} relPath
 * @returns {string}
 */
export function languageFor(monaco, relPath) {
  const name = (String(relPath || '').split('/').pop() || '').toLowerCase()
  const dot = name.lastIndexOf('.')
  const ext = dot < 0 ? '' : name.slice(dot)
  for (const lang of monaco.languages.getLanguages()) {
    if (lang.filenames?.some((one) => String(one).toLowerCase() === name)) return lang.id
    if (ext && lang.extensions?.some((one) => String(one).toLowerCase() === ext)) return lang.id
  }
  return 'plaintext'
}

/** 兩種編輯器都只有一顆，切分頁時換 model（跟其他四種內容同一個「單一擁有者」規則） */
let editor = null
let diffEditor = null

/** 超過這個長度的 model 改成停手才交出內容（見 `ensureEditor`） */
const LAZY_VALUE_CHARS = 1024 * 1024
/** @type {(value: string | null) => void} */
let changeListener = () => {}
/** 還沒交出去的那次變動 @type {{ model: any, timer: number }} */
let pending = { model: null, timer: 0 }

/**
 * 換掉畫面上的 model 時丟掉還沒交出去的那次：晚到的內容會被記到別的分頁上。
 * 丟掉不會掉字——內容還在 model 裡，`modelText` 與分頁那份一起停在舊值，
 * 切回來時 `showTab` 不會拿舊值蓋它；存檔一律直接讀 model。
 */
function dropPending() {
  if (pending.timer) window.clearTimeout(pending.timer)
  pending = { model: null, timer: 0 }
}

/** @param {any} model */
function emitChange(model) {
  const value = model.getValue()
  modelText.set(model, value)
  changeListener(value)
}

/**
 * 把還沒交出去的變動立刻交出去。**切分頁／換 model 之前一定要先叫**：
 * 晚到的那一次會被記到「當下作用中」的分頁上，那時可能已經是別的檔案了。
 */
export function flushChange() {
  const { model } = pending
  dropPending()
  // model 已經不在畫面上（被收掉或換走）就不交：切走時 `stash()` 已經直接讀過它
  if (model && !model.isDisposed() && editor?.getModel() === model) emitChange(model)
}

/** 共用的編輯器選項 */
const OPTIONS = {
  automaticLayout: true,
  fontSize: 13,
  lineHeight: 20,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderLineHighlight: 'line',
  smoothScrolling: true,
  // Ctrl+滾輪縮放字級（monaco 自己就有，不必自己算倍率）
  mouseWheelZoom: true,
  fontLigatures: false,
  fixedOverflowWidgets: true,
  // 右鍵選單用 App 自己的（ws-monaco-menu.js）
  contextmenu: false,
  // 全形標點（：，）會被當成「長得像英文的可疑字元」一個個框起來
  unicodeHighlight: { ambiguousCharacters: false },
  tabSize: 2
}

/**
 * 建（或取回）那顆編輯器。
 *
 * @param {any} monaco
 * @param {HTMLElement} host
 * @param {(value: string | null) => void} onChange 內容變動（同步回 textarea，其餘流程照舊）；
 *   大檔打字中給 null（內容停手後才給，見 `flushChange`）
 * @param {() => void} onCursor 游標／選取變動（餵狀態列）
 * @returns {any}
 */
export function ensureEditor(monaco, host, onChange, onCursor) {
  if (editor) return editor
  editor = monaco.editor.create(host, { ...OPTIONS, value: '', language: 'plaintext' })
  attachEditorMenu(monaco, editor)
  changeListener = onChange
  editor.onDidChangeModelContent(() => {
    const model = editor.getModel()
    if (!model) return
    // 大檔：`getValue()` 是整份複製一次，每個字都做的話 12MB 的檔連打 40 個字就是
    // 近 500MB 的垃圾，停下來時被 GC 卡上半秒。停手之後再交出去就好。
    if (model.getValueLength() > LAZY_VALUE_CHARS) {
      dropPending()
      pending = { model, timer: window.setTimeout(flushChange, 300) }
      // null＝「改了，內容晚點給」：分頁要當場標成未存（外部變更偵測看的是它）
      onChange(null)
      return
    }
    emitChange(model)
  })
  editor.onDidChangeCursorSelection(() => onCursor())
  return editor
}

/**
 * 把某個分頁的內容掛上去。每個分頁一份 model，所以切回來時
 * 捲動位置、選取與復原歷程都還在（`setValue` 會全部洗掉）。
 *
 * @param {any} monaco
 * @param {{ id: string, relPath?: string, content?: string, readonly?: string }} tab
 */
export function showTab(monaco, tab) {
  if (!editor) return
  let model = models.get(tab.id)
  const language = languageFor(monaco, tab.relPath || '')
  const content = tab.content || ''
  if (!model || model.isDisposed()) {
    model = monaco.editor.createModel(content, language)
    models.set(tab.id, model)
    modelText.set(model, content)
  } else {
    // 比對走 `modelText`（見上面）：`getValue()` 會把整份檔案再複製一次
    if (modelText.get(model) !== content) {
      model.setValue(content)
      modelText.set(model, content)
    }
    if (model.getLanguageId() !== language) monaco.editor.setModelLanguage(model, language)
  }
  if (editor.getModel() !== model) {
    dropPending()
    editor.setModel(model)
  }
  models.delete(tab.id)
  models.set(tab.id, model)
  editor.updateOptions({ readOnly: Boolean(tab.readonly) })
}

/**
 * 分頁 id 換了（檔案改名／搬家）→ model 也要跟著換鍵。
 *
 * 不換的話舊 model 永遠留在 map 裡沒人收（每改一次名漏一份），而分頁再點回來時
 * 會用新 id 重建一份新的——**復原歷程就這樣安靜消失**。
 *
 * @param {string} oldId
 * @param {string} newId
 */
export function retargetModel(oldId, newId) {
  if (oldId === newId) return
  const model = models.get(oldId)
  const pair = diffModels.get(oldId)
  if (model) {
    models.delete(oldId)
    models.set(newId, model)
  }
  if (pair) {
    diffModels.delete(oldId)
    diffModels.set(newId, pair)
  }
}

/**
 * 分頁關掉了 → 把它的 model 收掉（不收的話開一整天會愈積愈多）。
 * @param {string} tabId
 */
export function disposeModel(tabId) {
  const model = models.get(tabId)
  models.delete(tabId)
  // **先讓編輯器放手再 dispose**：dispose 只是把 model 標成死的，
  // 它那份 PieceTree（1.4MB 的檔就是 1.4MB）要等沒人參考才會被回收——
  // 而編輯器切到別的分頁時不會自己把上一顆放掉，等於每關一個大檔就漏一份。
  if (model && pending.model === model) dropPending()
  if (editor && editor.getModel() === model) editor.setModel(null)
  if (model && !model.isDisposed()) model.dispose()
  const pair = diffModels.get(tabId)
  diffModels.delete(tabId)
  if (pair) {
    const shown = diffEditor?.getModel()
    if (shown && (shown.original === pair.original || shown.modified === pair.modified)) {
      diffEditor.setModel(null)
    }
    if (!pair.original.isDisposed()) pair.original.dispose()
    if (!pair.modified.isDisposed()) pair.modified.dispose()
    // 這兩份字串是 diff 的來源（各一整份檔案），留著就是白佔
    pair.originalText = ''
    pair.modifiedText = ''
  }
}

/**
 * 切專案保留最近的文字 model（最多 24 份／32 MiB 文字）；清空工作區時全收。
 *
 * @param {Iterable<string>} keepIds
 * @param {boolean} [cacheInactive]
 */
export function disposeModelsExcept(keepIds, cacheInactive = false) {
  const keep = new Set(keepIds)
  let bytes = [...models.values()].reduce((sum, model) => sum + model.getValueLength() * 2, 0)
  for (const [id, model] of models) {
    if (keep.has(id)) continue
    if (cacheInactive && models.size <= MODEL_CACHE_MAX_COUNT && bytes <= MODEL_CACHE_MAX_BYTES) continue
    bytes -= model.getValueLength() * 2
    disposeModel(id)
  }
  for (const id of diffModels.keys()) {
    if (!keep.has(id)) disposeModel(id)
  }
  // 顯示中的那份被收掉的話，兩顆編輯器都要放手（不然它們抓著 disposed model）
  if (editor && editor.getModel()?.isDisposed()) editor.setModel(null)
  const shown = diffEditor?.getModel()
  if (shown && (shown.original?.isDisposed() || shown.modified?.isDisposed())) diffEditor.setModel(null)
}

/**
 * 一個編輯器分頁都不剩了 → 把兩顆編輯器本身也收掉。
 *
 * model 收掉之後，編輯器空殼還抓著自己那份檢視狀態、裝飾、行高快取與 DOM
 * （並排 diff 更貴，它有兩份）。下次要用時 `ensureEditor`／`showDiff` 會重建，
 * 那是幾十毫秒的事——換掉「開著一整天只增不減」划得來。
 *
 * Monaco 的**程式碼本身**（那 16MB 的 AMD 包）不在這裡面，它載了就一直在。
 */
export function releaseEditors(keep = false) {
  dropPending()
  if (editor) {
    editor.setModel(null)
    if (!keep) {
      editor.dispose()
      editor = null
    }
  }
  if (diffEditor) {
    diffEditor.setModel(null)
    if (!keep) {
      diffEditor.dispose()
      diffEditor = null
    }
  }
}

/**
 * @param {number} line 1 起算
 */
export function revealLine(line) {
  if (!editor || line <= 0) return
  editor.revealLineInCenter(line)
  editor.setPosition({ lineNumber: line, column: 1 })
  editor.focus()
}

/**
 * 狀態列要的三個數字。沒有編輯器時回 null，呼叫端就退回 textarea 那一套。
 * @returns {{ line: number, column: number, selected: number, lines: number } | null}
 */
export function cursorInfo() {
  const model = editor?.getModel()
  if (!editor || !model) return null
  const pos = editor.getPosition()
  const sel = editor.getSelection()
  return {
    line: pos?.lineNumber || 1,
    column: pos?.column || 1,
    selected: sel && !sel.isEmpty() ? model.getValueLengthInRange(sel) : 0,
    lines: model.getLineCount()
  }
}

/**
 * 現在選了哪一段（「把這段帶進聊天」用）。沒有選取時回 `null`——
 * 沒選就把整份檔案塞進聊天不是使用者要的。
 * @returns {{ text: string, startLine: number, endLine: number } | null}
 */
export function selectionInfo() {
  const model = editor?.getModel()
  const sel = editor?.getSelection()
  if (!model || !sel || sel.isEmpty()) return null
  return {
    text: model.getValueInRange(sel),
    startLine: sel.startLineNumber,
    endLine: sel.endLineNumber
  }
}

/** 目前顯示中的內容（存檔前用，避免 textarea 還沒同步到） */
export function currentValue() {
  return editor?.getModel() ? editor.getValue() : null
}

/**
 * 從外面把內容推進來（有人直接改了那份 `<textarea>` 影子）。
 *
 * 走 `executeEdits` 不走 `setValue`：後者會把復原歷程整個清掉，
 * 使用者按 Ctrl+Z 就回不去了。
 *
 * @param {string} value
 */
export function pushValue(value) {
  const model = editor?.getModel()
  if (!model || model.getValue() === value) return
  editor.executeEdits('external', [{ range: model.getFullModelRange(), text: value }])
}

/**
 * 真正的並排 diff 編輯器。
 *
 * @param {any} monaco
 * @param {HTMLElement} host
 * @param {{ original: string, modified: string, relPath: string }} data
 */
export function showDiff(monaco, host, data) {
  if (!diffEditor) {
    diffEditor = monaco.editor.createDiffEditor(host, {
      ...OPTIONS,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      ignoreTrimWhitespace: false
    })
    for (const side of [diffEditor.getOriginalEditor(), diffEditor.getModifiedEditor()]) attachEditorMenu(monaco, side)
  }
  const language = languageFor(monaco, data.relPath)
  const original = data.original || ''
  const modified = data.modified || ''
  // 每個 diff 分頁留自己那兩顆 model。以前是每次切回來就重建一對，
  // Monaco 得把兩份檔案重新斷行、重新算一次差異——大檔案切分頁就是這樣卡住的。
  let pair = diffModels.get(data.id)
  if (pair && (pair.original.isDisposed() || pair.modified.isDisposed())) pair = undefined
  if (!pair) {
    pair = {
      original: monaco.editor.createModel(original, language),
      modified: monaco.editor.createModel(modified, language),
      originalText: original,
      modifiedText: modified
    }
    diffModels.set(data.id, pair)
  } else {
    if (pair.originalText !== original) {
      pair.original.setValue(original)
      pair.originalText = original
    }
    if (pair.modifiedText !== modified) {
      pair.modified.setValue(modified)
      pair.modifiedText = modified
    }
    if (pair.original.getLanguageId() !== language) {
      monaco.editor.setModelLanguage(pair.original, language)
      monaco.editor.setModelLanguage(pair.modified, language)
    }
  }
  const shown = diffEditor.getModel()
  if (shown?.original !== pair.original || shown?.modified !== pair.modified) {
    diffEditor.setModel({ original: pair.original, modified: pair.modified })
  }
}


/**
 * 並排 diff 的「上一個／下一個變更」。0.55 的 standalone diff editor 有
 * `goToDiff`，用不了時退回自己算（`getLineChanges` 仍在，只是標了 deprecated）。
 *
 * @param {'next' | 'previous'} dir
 * @returns {boolean} 有沒有真的跳
 */
export function diffGoTo(dir) {
  if (!diffEditor) return false
  const target = dir === 'previous' ? 'previous' : 'next'
  if (typeof diffEditor.goToDiff === 'function') {
    diffEditor.goToDiff(target)
    diffEditor.getModifiedEditor?.()?.focus()
    return true
  }
  const changes = diffEditor.getLineChanges?.() || []
  if (!changes.length) return false
  const modified = diffEditor.getModifiedEditor?.()
  if (!modified) return false
  const here = modified.getPosition()?.lineNumber || 1
  const lines = changes.map((c) => c.modifiedStartLineNumber || 1)
  const next = target === 'next'
    ? lines.find((line) => line > here) ?? lines[0]
    : [...lines].reverse().find((line) => line < here) ?? lines[lines.length - 1]
  modified.revealLineInCenter(next)
  modified.setPosition({ lineNumber: next, column: 1 })
  modified.focus()
  return true
}

/** 這份 diff 有幾塊變更（畫在標題列上，讓人知道還有沒有下一個） */
export function diffChangeCount() {
  return diffEditor?.getLineChanges?.()?.length || 0
}

/**
 * 並排 diff 右邊（修改後那一側）現在的游標與選取——「逐行意見」要釘在哪一行。
 * @returns {{ line: number, endLine: number, text: string } | null}
 */
export function diffCursor() {
  const modified = diffEditor?.getModifiedEditor?.()
  const model = modified?.getModel?.()
  if (!modified || !model) return null
  const sel = modified.getSelection()
  const line = sel?.startLineNumber || modified.getPosition()?.lineNumber || 1
  const endLine = sel?.endLineNumber || line
  const text = sel && !sel.isEmpty()
    ? model.getValueInRange(sel)
    : model.getLineContent(line)
  return { line, endLine, text }
}

/**
 * 在並排 diff 右邊的某一行底下掛一塊 DOM（逐行意見的輸入格）。
 * @param {number} line
 * @param {HTMLElement} node
 * @returns {() => void} 收掉
 */
export function mountDiffNote(line, node) {
  const modified = diffEditor?.getModifiedEditor?.()
  if (!modified) return () => {}
  const widget = {
    getId: () => 'axondeck.diff-note',
    getDomNode: () => node,
    // 1＝行的上面、2＝行的下面（ContentWidgetPositionPreference）
    getPosition: () => ({ position: { lineNumber: line, column: 1 }, preference: [2, 1] })
  }
  modified.revealLineInCenterIfOutsideViewport(line)
  modified.addContentWidget(widget)
  // 立刻排好位置，裡面的輸入格才接得到焦點
  modified.render(true)
  return () => modified.removeContentWidget(widget)
}

/**
 * 跑一個 Monaco 內建動作（尋找、取代…）。編輯器還沒起來就回 false，
 * 呼叫端可以退回自己那套。
 *
 * @param {string} id 例如 `actions.find`／`editor.action.startFindReplaceAction`
 * @returns {boolean}
 */
export function runAction(id) {
  if (!editor) return false
  const action = editor.getAction(id)
  if (action) {
    editor.focus()
    void action.run()
    return true
  }
  // 有些是「命令」不是「動作」（`closeFindWidget` 就是），`getAction` 找不到，
  // 要用 `trigger` 送進去。
  editor.trigger('axondeck', id, null)
  return true
}
