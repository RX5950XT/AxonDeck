'use strict'

/** 跟檔案有關的兩個工具：讀檔案（Pi 的 `read` 加上 PDF、Word、Excel、簡報），以及把做好的檔案交給使用者。 */

const crypto = require('crypto')
const fs = require('fs/promises')
const path = require('path')
const { READERS } = require('./office-text')
const { readPdf } = require('./pdf-text')
const { resolvePath } = require('./scope')
const { params, string, text } = require('./tool-kit')

/** 一次給模型看這麼多字，其餘存成文字檔讓它自己翻 */
const SHOW_CHARS = 20 * 1000
const MAX_BYTES = 200 * 1024 * 1024
const MAX_FILES = 12
/** 舊格式要先請電腦裡的 Office 或 LibreOffice 轉 */
const OLD = new Set(['doc', 'ppt', 'xls'])

const extOf = (file) => path.extname(file).slice(1).toLowerCase()
/** 這種檔案直接讀只會看到亂碼 */
const isDocument = (file) => extOf(file) === 'pdf' || OLD.has(extOf(file)) || Object.hasOwn(READERS, extOf(file))

async function statOf(file, shown) {
  return fs.stat(file).catch(() => { throw new Error(`找不到「${shown}」`) })
}

/** @returns {Promise<{ text: string, about?: string, pictures?: any[] }>} */
async function readAny(file, options) {
  const ext = extOf(file)
  if (ext === 'pdf') return readPdf(file, options)
  if (OLD.has(ext)) return readAny(await options.convert(file), options)
  try {
    return { text: await READERS[ext](file) }
  } catch (error) {
    throw new Error(error?.code === 'BAD_ZIP' ? '這份檔案打不開，可能有密碼或壞掉了。' : error?.userMessage || '這份檔案讀不了。')
  }
}

/**
 * @param {{ cwd: string, tmpDir: string, convert: (file: string, signal?: AbortSignal) => Promise<string>, baseRead: any }} deps `baseRead`＝Pi 內建的讀檔工具
 */
function createFileTools({ cwd, tmpDir, convert, baseRead }) {
  const { name, label, promptSnippet, promptGuidelines } = baseRead
  const read = {
    name, label, promptSnippet, promptGuidelines,
    description: `${baseRead.description} PDF、Word、Excel、簡報、LibreOffice 文件也直接用它讀（回字與表格，掃描的 PDF 會給你看那幾頁），不要自己寫程式讀。`,
    parameters: { ...baseRead.parameters, properties: { ...baseRead.parameters.properties, pages: string('只有 PDF 能用：要看哪幾頁，像「3-5」。不給就是全部') } },
    async execute(id, args, signal, ...more) {
      const { path: shown, pages = '' } = args
      const file = resolvePath(cwd, shown)
      if (!isDocument(file)) return baseRead.execute(id, args, signal, ...more)
      const { size } = await statOf(file, shown)
      if (size > MAX_BYTES) throw new Error('這份檔案太大了（超過 200 MB）。')
      const { text: whole, about = '', pictures = [] } = await readAny(file, { pages, signal, convert: (old) => convert(old, signal) })
      const name = path.basename(file)
      if (!whole.trim() && !pictures.length) return text(`「${name}」裡面沒有字。${about}`)
      let rest = ''
      if (whole.length > SHOW_CHARS) {
        // 不同資料夾的同名檔案、同一份的不同頁數都要分開存
        const mark = crypto.createHash('sha256').update(`${file}\n${pages}`).digest('hex').slice(0, 8)
        const saved = path.join(tmpDir, `${name}-${mark}.md`)
        await fs.writeFile(saved, whole)
        rest = `\n\n…（後面還有 ${whole.length - SHOW_CHARS} 字。全文在 ${saved}，用 read 從第 ${whole.slice(0, SHOW_CHARS).split('\n').length} 行接著看，或用指令找關鍵字。）`
      }
      return { content: [{ type: 'text', text: `「${name}」${about}\n\n${whole.slice(0, SHOW_CHARS)}${rest}` }, ...pictures], details: {} }
    }
  }
  const showFile = {
    name: 'show_file',
    label: '交付檔案',
    description: '把檔案交給使用者：在回答裡放一張檔案卡片，點一下就能直接預覽（PDF、Word、Excel、簡報、md、文字、程式碼、json、csv、網頁、圖片、音訊、影片）。只要你做出使用者要的檔案，最後一定要用它交出來，不要只寫路徑。暫存的中間檔不用交。',
    parameters: params({ paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_FILES, description: '檔案路徑，最重要的放前面' } }),
    async execute(_id, { paths }) {
      const files = await Promise.all([paths].flat().slice(0, MAX_FILES).map(async (shown) => {
        const file = resolvePath(cwd, shown)
        const info = await statOf(file, shown)
        return { path: file, name: path.basename(file), size: info.isDirectory() ? 0 : info.size, dir: info.isDirectory() }
      }))
      return text(`使用者看到卡片了：${files.map((file) => file.name).join('、')}。回答裡不用再寫路徑，也不用重貼內容。`, { files })
    }
  }
  return [read, showFile]
}

module.exports = { createFileTools }
