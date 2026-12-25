'use strict'

const fs = require('fs/promises')
const path = require('path')
const { fail } = require('../user-error')

/**
 * 使用者要 Axon 記住的事：文件資料夾裡的一個純文字檔，一行一句，每次對話都帶上。
 * 有三個地方會改它：Axon 自己（remember）、Axon 設定、使用者直接開檔案改。所以每次都重讀，只動要改的那一行。
 */

const MAX_CHARS = 6000
const SECRET_RE = /\b(?:sk|pk|ghp|gho|xox[bp]|AIza|hf)[-_][A-Za-z0-9_-]{12,}|(?:密碼|密码|金鑰|password|passwd|api[ _-]?key|token|secret)\s*(?:是|為|[:：=])/i
const BULLET = /^\s*(?:[-*+]\s+)?/

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim()
const clean = (raw) => String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
const bare = (row) => row.replace(BULLET, '').trim()

/** 設定畫面開著時檔案被別人改過：只套用這次刪掉與加上的那幾行 */
function mergeLines(now, base, text) {
  const [had, has] = [base, text].map((part) => new Set(part.split('\n')))
  const kept = now.split('\n').filter((row) => !row.trim() || !had.has(row) || has.has(row))
  const seen = new Set(kept)
  return [...kept, ...text.split('\n').filter((row) => row.trim() && !had.has(row) && !seen.has(row))].join('\n')
}

/** @param {string} file */
function createMemory(file) {
  let queue = Promise.resolve()
  /** 讀了再寫要排隊，兩段對話同時記才不會蓋掉彼此 */
  const inOrder = (work) => {
    const run = queue.then(work)
    queue = run.then(() => {}, () => {})
    return run
  }

  /** 只有「還沒有這個檔」才算空的；打不開就當空的話，下一次存會把整份蓋掉 */
  async function read() {
    try {
      return clean(await fs.readFile(file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return ''
      throw fail('MEMORY_LOCKED', '記憶檔打不開，可能正被別的程式用著')
    }
  }

  /** 只檢查這次改的：使用者自己在檔案裡寫了什麼是他的事，不能因為那樣就什麼都改不了 */
  async function write(raw, now = '') {
    const text = clean(raw)
    const had = new Set(now.split('\n'))
    if (text.length > MAX_CHARS && text.length > now.length) throw fail('MEMORY_FULL', `記得太多了（上限 ${MAX_CHARS} 字），先合併或刪掉一些`)
    if (text.split('\n').some((row) => !had.has(row) && SECRET_RE.test(row))) throw fail('MEMORY_SECRET', '看起來像密碼或金鑰，不能記在這裡')
    await fs.mkdir(path.dirname(file), { recursive: true })
    try {
      await fs.writeFile(`${file}.tmp`, text ? `${text}\n` : '')
      await fs.rename(`${file}.tmp`, file)
    } catch {
      await fs.rm(`${file}.tmp`, { force: true }).catch(() => {})
      throw fail('MEMORY_LOCKED', '記憶檔存不進去，可能正被別的程式用著')
    }
    return text
  }

  /** 模型叫的：加一句、換掉一句、刪掉一句。回一句話讓它知道結果 */
  async function change({ action, text, old }) {
    const line = bare(oneLine(text))
    const target = bare(oneLine(action === 'forget' ? text : old))
    if (!line || (action === 'replace' && !target)) return '沒有內容，什麼都沒改。'
    const now = await read()
    const rows = now ? now.split('\n') : []
    if (action !== 'add') {
      const hits = rows.filter((row) => row.includes(target))
      if (!hits.length) return `沒有記過「${target}」。`
      // 字給得太短會對到好幾句，不猜是哪一句
      if (hits.length > 1) return `有 ${hits.length} 句都含「${target}」，寫長一點：\n${hits.join('\n')}`
      await write(rows.flatMap((row) => (row !== hits[0] ? [row] : action === 'replace' ? [`${row.match(BULLET)[0]}${line}`] : [])).join('\n'), now)
      return action === 'replace' ? '改好了。' : '忘掉了。'
    }
    if (rows.some((row) => bare(row) === line)) return '早就記著了。'
    await write([...rows, `- ${line}`].join('\n'), now)
    return '記住了。'
  }

  return {
    file,
    read,
    /** 給模型看的；使用者自己改到超長時只帶前面一段 */
    forPrompt: () => read().then((text) => (text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n（太長了，後面沒帶上）` : text), () => '（記憶檔現在打不開，這次看不到以前記住的事）'),
    apply: (request) => inOrder(() => change(request)),
    /** @param {string} text 改好的 @param {string} base 打開設定時看到的 */
    save: (text, base) => inOrder(async () => {
      const now = await read()
      return write(now === clean(base) ? text : mergeLines(now, clean(base), clean(text)), now)
    }),
    /** 要用記事本打開它之前，先確定有這個檔 */
    ensure: () => inOrder(async () => { if (!await read()) await write('') })
  }
}

module.exports = { createMemory }
