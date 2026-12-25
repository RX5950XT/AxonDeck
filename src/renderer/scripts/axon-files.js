/**
 * Axon 交出來的檔案：回答裡的卡片，與點一下直接看的預覽。
 */
import { electronAPI, openInFilesPage, showToast } from './app.js'
import { baseName, el } from './axon-view.js'
import { formatBytes } from './disk-treemap.js'
import { paintDefaultFileIcon } from './explorer-icons.js'
import { isPreviewable, openPreview } from './explorer-preview.js'

const files = electronAPI.explorer

/** 檔案頁看它在哪 */
const showInFiles = (item) => void openInFilesPage(item.path, item.dir ? 'dir' : 'file')

async function openOutside(item) {
  const result = await files.openPath(item.path)
  if (!result.ok) showToast(result.error?.message || '打不開這個檔案', 'error')
}

const ACTIONS = [{ label: '在檔案頁看', run: showInFiles }, { label: '用別的程式開', run: openOutside }]

/**
 * 點一個檔案：看得了的直接在這一頁看，看不了的（壓縮檔、程式、資料夾）到檔案頁。
 * @param {string} file 完整路徑
 * @param {boolean} [dir]
 */
export function viewFile(file, dir = false) {
  const item = { path: file, name: baseName(file), dir }
  if (!openPreview({ item, list: [item], files, openPath: (path, isDir) => showInFiles({ path, dir: isDir }), actions: ACTIONS })) showInFiles(item)
}

/** @param {Array<{ path: string, name: string, size: number, dir: boolean }>} rows @param {{ onFile: (path: string, dir?: boolean) => void }} ctx */
export function fileCards(rows, ctx) {
  const box = el('div', 'axon-files')
  for (const row of rows) {
    const card = el('button', 'axon-file')
    card.type = 'button'
    card.title = row.path
    const icon = el('span', 'axon-file-icon')
    icon.setAttribute('aria-hidden', 'true')
    paintDefaultFileIcon(icon, row)
    const words = el('span', 'axon-file-words')
    words.append(el('strong', '', row.name), el('small', '', row.dir ? '資料夾' : `${isPreviewable(row) ? '點一下預覽' : '點一下到檔案頁看'} · ${formatBytes(row.size)}`))
    card.append(icon, words)
    card.addEventListener('click', () => ctx.onFile(row.path, row.dir))
    box.append(card)
  }
  return box
}
