/**
 * Monaco 編輯器的右鍵選單：用 App 自己的選單（ws-menu.js）取代 Monaco 內建那個，
 * 顏色跟著主題、字是中文，只列用得到的。獨立編輯視窗與專案頁的編輯器共用。
 * 建編輯器時要給 `contextmenu: false`，不然兩個選單會疊在一起。
 */

import { showMenu } from './ws-menu.js'
import { keyHint } from './key-hint.js'

/** @param {any} editor @param {string} id */
function run(editor, id) {
  editor.focus()
  editor.trigger('axondeck', id, null)
}

/**
 * Monaco 自己的貼上指令在獨立版會丟 `unknown service 'productService'`，什麼都不會發生；
 * 剪貼簿由 main 讀（renderer 沒焦點時讀不到），獨立編輯視窗與主視窗各走自己准用的那支。
 * @param {any} editor
 */
async function paste(editor) {
  const { editorFile, terminal } = window.electronAPI
  const result = await (document.body.classList.contains('ed-body') ? editorFile : terminal).clipboardText()
  editor.focus()
  if (result?.ok && result.data) editor.trigger('axondeck', 'paste', { text: result.data })
}

/**
 * @param {any} monaco
 * @param {any} editor
 * @param {() => import('./ws-menu.js').MenuItem[]} [extra] 接在最後面的項目（例如檔案操作）
 */
function menuItems(monaco, editor, extra) {
  const readOnly = editor.getOption(monaco.editor.EditorOption.readOnly)
  const empty = editor.getSelection()?.isEmpty() !== false
  const act = (id) => () => run(editor, id)
  // 有些語言才有格式化；沒有就不列，不放按了沒反應的項目
  const format = !readOnly && editor.getAction('editor.action.formatDocument')?.isSupported()
  const more = extra?.() || []
  return [
    ...(readOnly ? [] : [{ label: '剪下', glyph: 'cut', hint: keyHint('Ctrl+X'), disabled: empty, onSelect: act('editor.action.clipboardCutAction') }]),
    { label: '複製', glyph: 'copy', hint: keyHint('Ctrl+C'), disabled: empty, onSelect: act('editor.action.clipboardCopyAction') },
    ...(readOnly ? [] : [{ label: '貼上', glyph: 'paste', hint: keyHint('Ctrl+V'), onSelect: () => paste(editor) }]),
    { label: '全選', glyph: 'select-all', hint: keyHint('Ctrl+A'), onSelect: act('editor.action.selectAll') },
    { sep: true },
    { label: '尋找', glyph: 'search', hint: keyHint('Ctrl+F'), onSelect: act('actions.find') },
    ...(readOnly ? [] : [{ label: '全部相同的字一起改', glyph: 'pencil', hint: keyHint('Ctrl+F2'), onSelect: act('editor.action.changeAll') }]),
    ...(format ? [{ label: '整理格式', glyph: 'sparkles', hint: keyHint('Shift+Alt+F'), onSelect: act('editor.action.formatDocument') }] : []),
    { label: '所有指令', glyph: 'command', hint: 'F1', onSelect: act('editor.action.quickCommand') },
    ...(more.length ? [{ sep: true }, ...more] : [])
  ]
}

/**
 * @param {any} monaco
 * @param {any} editor
 * @param {() => import('./ws-menu.js').MenuItem[]} [extra]
 */
export function attachEditorMenu(monaco, editor, extra) {
  editor.onContextMenu((/** @type {any} */ e) => {
    e.event.preventDefault()
    e.event.stopPropagation()
    const at = e.target.position
    // 在選取範圍外按右鍵：游標先移過去（貼上、改字才會落在看到的位置）
    if (at && !editor.getSelections()?.some((/** @type {any} */ s) => s.containsPosition(at))) editor.setPosition(at)
    showMenu({ x: e.event.browserEvent.clientX, y: e.event.browserEvent.clientY }, menuItems(monaco, editor, extra))
  })
}
