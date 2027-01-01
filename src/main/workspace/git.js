'use strict'

/**
 * 工作區的 Git 狀態（Main Process）。
 *
 * 只做三件事：看狀態、提交、推送。**沒有 git 套件**（simple-git／isomorphic-git 都不裝），
 * 直接 spawn 系統上的 `git`——本來就要有 git 才會有 repo。
 *
 * 三條規則：
 * 1. **參數一律走陣列、`shell` 不開**。commit message 是使用者輸入，
 *    串成字串丟給 shell 就是注入。
 * 2. **不透傳 git 的 stderr**：那裡面有遠端 URL、使用者名稱，有時候還有 token。
 *    回給 renderer 的一律是我們自己寫死的句子（跟雲端路徑的錯誤衛生同一條）。
 * 3. **關掉所有互動提示**：`GIT_TERMINAL_PROMPT=0` 之類的，否則要密碼時
 *    git 會安安靜靜地等一個永遠不會來的輸入，UI 看起來就是「按了沒反應」。
 */

const { runProcess } = require('../proc-broker')
const fsp = require('../raw-fs').promises
const store = require('./store')
const files = require('./files')
const { fail } = require('../user-error')

/** 單次 git 指令的逾時（push 會走網路，給寬一點） */
const TIMEOUT_MS = 60000
/** 最近提交最多列幾筆（面板展開看的清單；一次 merge 幾千檔的上限另在 MAX_LOG_FILES） */
const LOG_LIMIT = 30
/** 變更檔案最多列幾筆（幾萬筆的 repo 不要把 UI 弄死） */
const MAX_FILES = 500
/** 單筆提交展開時最多列幾個檔案（一次 merge 可以動到幾千個） */
const MAX_LOG_FILES = 200

/**
 * 執行一次 git。回 `{ code, stdout, stderr }`，**呼叫端只准看 code 與 stdout**。
 * @param {string} cwd
 * @param {string[]} args
 * @param {string} [input] 要寫進 stdin 的內容（給 `--stdin` 那類指令用）
 * @param {number} [maxChars] stdout 收到這麼多字就收工（結束 git、`truncated: true`）：
 *   幾百 MB 的檔案 diff／show 出來的字串會撐爆記憶體（V8 字串上限約 5 億字）
 * @returns {Promise<{ code: number, stdout: string, stderr: string, truncated?: boolean }>}
 */
async function run(cwd, args, input, maxChars = Infinity) {
  const res = await runProcess({
    file: 'git',
    args,
    cwd,
    input,
    maxChars,
    timeoutMs: TIMEOUT_MS,
    env: {
      // 要密碼時直接失敗，不要卡在那裡等一個沒有終端機可以輸入的提示
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GCM_INTERACTIVE: 'Never',
      GIT_OPTIONAL_LOCKS: '0',
      // Linux／macOS 的 git 會照系統語言翻譯訊息，下面靠英文字樣分辨失敗原因
      LANGUAGE: 'en'
    }
  })
  if (res.error === 'TIMEOUT') throw fail('GIT_TIMEOUT', 'git 沒有在時間內回應')
  if (res.error) throw fail('GIT_MISSING', '找不到 git，請先安裝')
  return res
}

/**
 * 這一批路徑裡，哪些被 `.gitignore` 排除（＝提交不會帶到）。
 *
 * 用 `git check-ignore` 而不是 `git status --ignored`：後者要掃整個 repo，
 * 光 `node_modules` 就幾萬筆，展開一層資料夾不值得付那個錢。
 * **不加 `--no-index`**——已經追蹤中的檔案本來就會提交，不算被排除。
 *
 * 非 git 資料夾、沒裝 git、git 出錯一律回空集合：檔案樹照常顯示，只是不變暗。
 *
 * @param {string} cwd
 * @param {string[]} rels
 * @returns {Promise<Set<string>>}
 */
async function ignoredPaths(cwd, rels) {
  if (!Array.isArray(rels) || !rels.length) return new Set()
  let result
  try {
    // `-z` 同時把**輸入**也改成 NUL 分隔，檔名裡有換行或引號都不會解錯
    result = await run(cwd, ['check-ignore', '-z', '--stdin'], rels.join('\0'))
  } catch {
    return new Set()
  }
  // 0 = 有命中、1 = 都沒命中，其餘（128：不是 repo）當作沒有
  if (result.code !== 0 && result.code !== 1) return new Set()
  return new Set(result.stdout.split('\0').filter(Boolean))
}

/**
 * 專案裡 git 認得的檔案：追蹤中的（含 submodule）＋還沒加入的新檔，扣掉已經刪掉的。
 * 被 `.gitignore` 排除的編譯產物不在裡面。搜尋與快速開檔先看這份。
 *
 * @param {string} cwd
 * @returns {Promise<string[] | null>} 相對 cwd 的路徑（`/` 分隔）；不是 git 資料夾或讀不到回 null
 */
async function projectFiles(cwd) {
  const list = (args) => run(cwd, ['ls-files', '-z', ...args])
  let results
  try {
    results = await Promise.all([list(['-c', '--recurse-submodules']), list(['-o', '--exclude-standard']), list(['-d'])])
  } catch {
    return null
  }
  if (results.some((res) => res.code !== 0)) return null
  const [tracked, fresh, deleted] = results.map((res) => res.stdout.split('\0').filter(Boolean))
  const gone = new Set(deleted)
  // 合併衝突中的檔案會列好幾次；`dir/` 是裡面另一個 git 儲存庫，不是檔案
  return [...new Set([...tracked, ...fresh])].filter((rel) => !gone.has(rel) && !rel.endsWith('/'))
}

/**
 * 解析 `git status --porcelain=v2 -b -z` 的輸出。純函式，可以直接 node 測。
 *
 * 用 `-z` 是因為預設格式會把含空白／非 ASCII 的檔名加引號再跳脫，
 * 自己反解那套跳脫規則遲早會錯；NUL 分隔沒有這個問題。
 *
 * 記錄型別：`1` 一般變更、`2` 改名（**後面跟著一格原檔名**）、`u` 衝突、`?` 未追蹤、`!` 忽略。
 *
 * @param {string} raw
 * @returns {{ branch: string, upstream: string, ahead: number, behind: number, files: Array<{ path: string, index: string, worktree: string, from: string }>, truncated: boolean }}
 */
function parseStatus(raw) {
  const out = {
    branch: '',
    upstream: '',
    ahead: 0,
    behind: 0,
    files: [],
    truncated: false
  }
  const fields = String(raw || '').split('\0')
  for (let i = 0; i < fields.length; i += 1) {
    const line = fields[i]
    if (!line) continue
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length)
      // detached HEAD 時 git 寫的是字面上的 "(detached)"
      out.branch = head === '(detached)' ? '' : head
      continue
    }
    if (line.startsWith('# branch.upstream ')) {
      out.upstream = line.slice('# branch.upstream '.length)
      continue
    }
    if (line.startsWith('# branch.ab ')) {
      const m = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line)
      if (m) {
        out.ahead = Number(m[1])
        out.behind = Number(m[2])
      }
      continue
    }
    if (line.startsWith('# ')) continue

    const kind = line[0]
    if (kind === '!') continue
    if (kind === '?') {
      pushFile(out, { path: line.slice(2), index: '?', worktree: '?', from: '' })
      continue
    }
    if (kind === '1' || kind === '2' || kind === 'u') {
      const parts = line.split(' ')
      const xy = parts[1] || '..'
      // 1/u 是第 8 欄開始是路徑；2 多一個 <X><score> 欄位 → 第 9 欄
      const pathStart = kind === '2' ? 9 : kind === 'u' ? 10 : 8
      const filePath = parts.slice(pathStart).join(' ')
      let from = ''
      if (kind === '2') {
        // 改名的原檔名是**下一格**（-z 的規定）
        from = fields[i + 1] || ''
        i += 1
      }
      pushFile(out, {
        path: filePath,
        index: kind === 'u' ? 'U' : xy[0] || '.',
        worktree: kind === 'u' ? 'U' : xy[1] || '.',
        from
      })
    }
  }
  return out
}

/**
 * @param {{ files: Array<object>, truncated: boolean }} out
 * @param {object} file
 */
function pushFile(out, file) {
  if (out.files.length >= MAX_FILES) {
    out.truncated = true
    return
  }
  if (file.path) out.files.push(file)
}

/**
 * @param {string} projectId
 * @returns {Promise<string>} 專案根目錄
 */
async function rootOf(projectId) {
  const project = await store.get(projectId)
  if (!project) throw fail('NO_PROJECT', '找不到這個專案')
  if (!(await store.pathExists(project.path))) throw fail('NO_PROJECT', '找不到專案資料夾')
  return project.path
}

/**
 * @param {string} projectId
 * @returns {Promise<{ repo: boolean, branch?: string, upstream?: string, ahead?: number, behind?: number, unpushed?: number, files?: Array<object>, truncated?: boolean }>}
 */
async function status(projectId) {
  const cwd = await rootOf(projectId)
  // `-uall`：新資料夾要逐檔列出來。預設只回一筆 `newdir/`，面板上點不開、也捨棄不了
  const res = await run(cwd, ['status', '--porcelain=v2', '-b', '-z', '-uall'])
  // 不是 repo 不是錯誤，是一種正常狀態（使用者就是加了一個普通資料夾）
  if (res.code !== 0) return { repo: false }
  const parsed = parseStatus(res.stdout)
  const [, url, unpushed] = await Promise.all([
    attachLineCounts(cwd, parsed.files),
    githubUrl(cwd),
    unpushedCount(cwd, parsed)
  ])
  return { repo: true, ...parsed, githubUrl: url, unpushed }
}

/**
 * 已經提交、還沒推送的筆數。面板「↑N 未推送」那顆 chip 看這個，不是只看 ahead——
 * 沒有上游時 `branch.ab` 根本不會印（ahead 永遠是 0），但本機可能已經有一疊提交。
 * 失敗（沒有 HEAD、git 出錯）一律回 0，不讓整個 status 跟著壞掉。
 *
 * @param {string} cwd
 * @param {{ upstream?: string, ahead?: number }} parsed
 * @returns {Promise<number>}
 */
async function unpushedCount(cwd, parsed) {
  if (parsed.upstream) return Number(parsed.ahead) || 0
  try {
    const res = await run(cwd, ['rev-list', '--count', 'HEAD', '--not', '--remotes', '--'])
    if (res.code !== 0) return 0
    const n = Number(res.stdout.trim())
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

/** 遠端只換成 GitHub 倉庫網址，憑證不送到 renderer 或瀏覽器。 */
function githubUrlForRemote(raw) {
  const value = String(raw || '').trim()
  let url
  try {
    url = new URL(value.replace(/^git@github\.com:/i, 'https://github.com/'))
  } catch { return '' }
  if (!['https:', 'http:', 'ssh:'].includes(url.protocol)
    || url.hostname.toLowerCase() !== 'github.com' || url.search || url.hash) return ''
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)\/?$/.exec(url.pathname)
  if (!match) return ''
  const repo = match[2].replace(/\.git$/, '')
  if (!repo || [match[1], repo].some((part) => part === '.' || part === '..')) return ''
  return `https://github.com/${match[1]}/${repo}`
}

async function githubUrl(cwd) {
  const res = await run(cwd, ['remote', '-v'])
  if (res.code !== 0) return ''
  const remotes = res.stdout.split('\n').map((line) => /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim()))
    .filter(Boolean).sort((a, b) => Number(b[1] === 'origin') - Number(a[1] === 'origin'))
  for (const remote of remotes) {
    const url = githubUrlForRemote(remote[2])
    if (url) return url
  }
  return ''
}

/**
 * 把「這個檔案改了幾行」補到 status 的每一筆上（面板每一列右邊那個 `+12 −3`）。
 *
 * **暫存區與變更要分開算**：同一個檔案可以一半已暫存、一半還沒——舊版兩列都印
 * `diff HEAD` 的總數，兩列加起來變兩倍，而且跟點進去看到的差異對不上。
 * - `stagedAdded`／`stagedRemoved`＝`diff --cached`（上一次提交 → 暫存區），給「暫存區」那列
 * - `added`／`removed`＝`diff`（暫存區 → 工作區），給「變更」那列
 * - 未追蹤的新檔整份都是新增：自己數行（git 不 diff 它）
 *
 * 全新的 repo 沒有 HEAD 也跑得動（`--cached` 會跟空樹比）；任何一條失敗都當成沒有數字，不是錯誤。
 * 暫存區那條帶 `-M`：改名列（status 的 `2`）才拿得到真正改了幾行。
 *
 * @param {string} cwd
 * @param {Array<{ path: string, index?: string, added?: number, removed?: number, binary?: boolean, stagedAdded?: number, stagedRemoved?: number, stagedBinary?: boolean }>} files
 * @returns {Promise<void>}
 */
async function attachLineCounts(cwd, files) {
  if (!files.length) return
  const [staged, worktree] = await Promise.all([
    // 暫存的改名（git mv）要跟 status 一樣偵測改名，否則新檔名只拿到「整份新增」、
    // 舊檔名的「整份刪除」沒有列可以掛，面板就只剩一大坨 +N 沒有 −N
    run(cwd, ['diff', '--cached', '--numstat', '-z', '-M', '--']),
    run(cwd, ['diff', '--numstat', '-z', '--no-renames', '--'])
  ])
  const mapOf = (res) => new Map(res.code === 0 ? parseNumstat(res.stdout).map((e) => [e.path, e]) : [])
  const stagedBy = mapOf(staged)
  const worktreeBy = mapOf(worktree)
  for (const file of files) {
    const s = stagedBy.get(file.path)
    if (s) {
      file.stagedAdded = s.additions
      file.stagedRemoved = s.deletions
      file.stagedBinary = s.binary
    }
    const w = worktreeBy.get(file.path)
    if (w) {
      file.added = w.additions
      file.removed = w.deletions
      file.binary = w.binary
    }
  }
  await countUntracked(cwd, files)
}

/** 未追蹤的檔案最多數幾個、單檔多大以內才數（每次存檔都會重跑 status） */
const MAX_UNTRACKED_COUNT = 200
const MAX_UNTRACKED_BYTES = 1024 * 1024

/**
 * 未追蹤檔案的行數＝整份的行數（跟 git 對新檔的 numstat 同一種算法）。
 * 太大、讀不到、含 NUL（二進位）的不數；資料夾（`dir/`）也不數。
 * ponytail: 逐檔循序讀，上限 200 檔 × 1MB；要更多再改成 git 的 --intent-to-add 那條。
 *
 * @param {string} cwd
 * @param {Array<{ path: string, index?: string, added?: number, removed?: number, binary?: boolean }>} list
 */
async function countUntracked(cwd, list) {
  const untracked = list.filter((f) => f.index === '?' && !f.path.endsWith('/')).slice(0, MAX_UNTRACKED_COUNT)
  for (const file of untracked) {
    try {
      const full = files.resolveIn(cwd, file.path)
      const st = await fsp.stat(full)
      if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) continue
      const buf = await fsp.readFile(full)
      if (buf.subarray(0, 8000).includes(0)) {
        file.binary = true
        continue
      }
      let lines = 0
      for (const byte of buf) if (byte === 10) lines += 1
      if (buf.length && buf[buf.length - 1] !== 10) lines += 1
      file.added = lines
      file.removed = 0
    } catch {
      // 讀不到（剛被刪、在專案外）就不給數字
    }
  }
}

/**
 * 提交。`stageAll` 為 true 時先 `add -A`；false 只提交已暫存的內容
 * （沒有 staged 變更會拿到 NOTHING_TO_COMMIT）。
 * @param {string} projectId
 * @param {unknown} message
 * @param {boolean} [stageAll]
 * @returns {Promise<{ committed: true }>}
 */
async function commit(projectId, message, stageAll) {
  const text = typeof message === 'string' ? message.trim() : ''
  if (!text) throw fail('NO_MESSAGE', '請先填提交訊息')
  if (text.length > 2000) throw fail('NO_MESSAGE', '提交訊息太長')
  const cwd = await rootOf(projectId)
  if (stageAll === true) {
    const staged = await run(cwd, ['add', '-A'])
    if (staged.code !== 0) throw fail('COMMIT_FAILED', '暫存變更失敗')
  }
  const res = await run(cwd, ['commit', '-m', text])
  if (res.code !== 0) {
    // git 對「沒東西可提交」也回非 0，但那不是失敗，訊息要講得不一樣
    if (/nothing to commit|no changes added/i.test(res.stdout)) {
      throw fail('NOTHING_TO_COMMIT', stageAll ? '沒有可提交的變更' : '沒有已暫存的變更（先按「全部暫存」或逐檔暫存）')
    }
    throw fail('COMMIT_FAILED', '提交失敗（可能是 pre-commit hook 擋下來了，細節看終端機）')
  }
  return { committed: true }
}

/**
 * @param {string} projectId
 * @returns {Promise<{ pushed: true }>}
 */
async function push(projectId) {
  const cwd = await rootOf(projectId)
  let args = ['push']
  const upstream = await run(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  if (upstream.code !== 0) {
    // 沒有上游＝新分支第一次推：直接幫它設上游（origin 優先），不要讓使用者去終端機打 -u
    const remotes = (await run(cwd, ['remote'])).stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    if (!remotes.length) throw fail('PUSH_FAILED', '這個儲存庫沒有遠端（先 git remote add）')
    args = ['push', '-u', remotes.includes('origin') ? 'origin' : remotes[0], 'HEAD']
  }
  const res = await run(cwd, args)
  if (res.code !== 0) throw fail('PUSH_FAILED', '推送失敗（可能是沒有權限或需要先 pull，細節看終端機）')
  return { pushed: true }
}

/**
 * 檔名守衛：這些字串來自 renderer（雖然只該是 status 回過的清單），
 * `--` 之後 git 不再吃選項，但 repo 外的相對路徑與絕對路徑照樣擋掉。
 * @param {unknown} value
 * @returns {string}
 */
function relPathOf(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text || text.length > 1024) throw fail('BAD_PATH', '檔名不合法')
  if (text.startsWith('/') || text.startsWith('\\') || /^[a-zA-Z]:/.test(text)) {
    throw fail('BAD_PATH', '只收專案內的相對路徑')
  }
  if (text.split(/[\\/]/).includes('..')) throw fail('BAD_PATH', '只收專案內的相對路徑')
  return text
}

/**
 * 解析 `git log --pretty=format:%h%x1f%at%x1f%an%x1f%s` 加上 `--numstat` 的輸出。
 * 記錄以換行分隔、欄位以 %x1f；每個 commit 後面跟著該筆的 numstat 列。
 * 純函式，可直接 node 測。**不能也用 -z**：NUL 同時是記錄與欄位的界線，整包會變成一鍋粥。
 * 舊的三欄格式（沒有作者）仍收得下來。
 *
 * numstat 那幾列同時是「這筆改了哪些檔案」（面板上展開看的就是它），所以除了加總
 * 也逐列留著。單筆上限 `MAX_LOG_FILES`——一次 merge 幾千個檔案送進 renderer 只會卡住畫面。
 *
 * @param {string} raw
 * @returns {Array<{ short: string, subject: string, at: number, author: string, added: number, removed: number, files: Array<{ path: string, added: number, removed: number, binary: boolean }>, more: number }>}
 */
function parseLog(raw) {
  const out = []
  const sep = String.fromCharCode(31)
  let current = null
  const take = () => {
    if (!current) return
    if (out.length < LOG_LIMIT) out.push(current)
    current = null
  }
  for (const line of String(raw || '').split('\n')) {
    if (!line) continue
    if (line.includes(sep)) {
      take()
      if (out.length >= LOG_LIMIT) break
      const parts = line.split(sep)
      if (parts.length < 3) continue
      const at = Number(parts[1])
      const hasAuthor = parts.length >= 4
      current = {
        short: parts[0],
        at: Number.isFinite(at) ? at : 0,
        author: hasAuthor ? parts[2] : '',
        subject: hasAuthor ? parts.slice(3).join(sep) : parts[2],
        added: 0,
        removed: 0,
        files: [],
        more: 0
      }
      continue
    }
    if (!current) continue
    const cols = line.split('\t')
    if (cols.length < 3) continue
    const binary = cols[0] === '-' && cols[1] === '-'
    const added = cols[0] === '-' ? 0 : Number(cols[0]) || 0
    const removed = cols[1] === '-' ? 0 : Number(cols[1]) || 0
    current.added += added
    current.removed += removed
    // 檔名裡可以有 tab（git 那時會加引號），所以後面全部接回來
    const file = cols.slice(2).join('\t')
    if (!file) continue
    if (current.files.length < MAX_LOG_FILES) current.files.push({ path: file, added, removed, binary })
    else current.more += 1
  }
  take()
  return out
}

/**
 * @param {string} projectId
 * @returns {Promise<Array<{ short: string, subject: string, at: number, author: string, added: number, removed: number }>>}
 */
async function log(projectId) {
  const cwd = await rootOf(projectId)
  const res = await run(cwd, [
    '-c',
    'core.quotepath=false',
    'log',
    '--pretty=format:%h%x1f%at%x1f%an%x1f%s',
    '--numstat',
    // 改名那型的 numstat 會印成 `path{old => new}`，展開時點不開那個檔案
    '--no-renames',
    '-n',
    String(LOG_LIMIT)
  ])
  // 空 repo（還沒有 commit）不是錯誤，回空清單
  if (res.code !== 0) return []
  return parseLog(res.stdout)
}

/**
 * @param {string} projectId
 * @param {string} relPath
 * @returns {Promise<{ staged: true }>}
 */
async function stage(projectId, relPath) {
  const path = relPathOf(relPath)
  const cwd = await rootOf(projectId)
  // 單檔操作都加 --literal-pathspecs：`--` 只隔開參數，`a[1].js` 仍會被當萬用字元連 `a1.js` 一起動
  const res = await run(cwd, ['--literal-pathspecs', 'add', '--', path])
  if (res.code !== 0) throw fail('STAGE_FAILED', '暫存失敗（細節看終端機）')
  return { staged: true }
}

/** @param {string} cwd */
async function hasHead(cwd) {
  return (await run(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0
}

/**
 * @param {string} projectId
 * @param {string} relPath
 * @returns {Promise<{ unstaged: true }>}
 */
async function unstage(projectId, relPath) {
  const path = relPathOf(relPath)
  const cwd = await rootOf(projectId)
  // `restore` 要 git 2.23+；`reset` 相容性最好。還沒有第一筆 commit 時沒有 HEAD，只能從 index 拿掉
  const res = await hasHead(cwd)
    ? await run(cwd, ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', path])
    : await run(cwd, ['--literal-pathspecs', 'rm', '-q', '-r', '--cached', '--', path])
  if (res.code !== 0) throw fail('STAGE_FAILED', '取消暫存失敗')
  return { unstaged: true }
}

/**
 * 全部暫存
 * @param {string} projectId
 * @returns {Promise<{ stagedAll: true }>}
 */
async function stageAll(projectId) {
  const cwd = await rootOf(projectId)
  const res = await run(cwd, ['add', '-A'])
  if (res.code !== 0) throw fail('STAGE_FAILED', '全部暫存失敗')
  return { stagedAll: true }
}

/**
 * 捨棄一個檔案的變更：已追蹤退回 HEAD 版本、未追蹤直接刪掉。**救不回來**，
 * renderer 那層要做二次確認。
 * @param {string} projectId
 * @param {string} relPath
 * @returns {Promise<{ discarded: true }>}
 */
async function discard(projectId, relPath) {
  const path = relPathOf(relPath)
  const cwd = await rootOf(projectId)
  const stat = await run(cwd, ['--literal-pathspecs', 'status', '--porcelain=v2', '-z', '-uall', '--', path])
  const wanted = path.replace(/\\/g, '/')
  const entry = parseStatus(stat.stdout).files.find((file) => file.path.replace(/\\/g, '/') === wanted)
  if (!entry) throw fail('BAD_PATH', '找不到這個檔案的變更')
  const untracked = entry.index === '?' && entry.worktree === '?'
  const res = untracked
    ? await run(cwd, ['--literal-pathspecs', 'clean', '-f', '--', path])
    : await run(cwd, ['--literal-pathspecs', 'checkout', '--', path])
  if (res.code !== 0) throw fail('DISCARD_FAILED', '捨棄變更失敗')
  return { discarded: true }
}

/**
 * @param {string} projectId
 * @returns {Promise<{ pulled: true }>}
 */
async function pull(projectId) {
  const cwd = await rootOf(projectId)
  const res = await run(cwd, ['pull', '--ff-only'])
  if (res.code !== 0) throw fail('PULL_FAILED', pullFailMessage(res.stderr))
  return { pulled: true }
}

/**
 * 把 pull 的 stderr 對到我們自己寫死的句子（stderr 本身不外送）。
 * 最常見的是分支合併後遠端被刪掉：本機還追著它，每次拉都失敗。
 * @param {string} stderr
 * @returns {string}
 */
function pullFailMessage(stderr) {
  const text = String(stderr || '')
  if (/no such ref was fetched|couldn't find remote ref/i.test(text)) {
    return '遠端已經沒有這個分支（可能合併後被刪了），請切回主分支再拉取'
  }
  if (/no tracking information/i.test(text)) return '這個分支沒有對應的遠端分支，無法拉取'
  if (/would be overwritten|commit your changes or stash/i.test(text)) {
    return '本機有未提交的變更會被覆蓋，請先提交或捨棄再拉取'
  }
  if (/not possible to fast-forward|diverg/i.test(text)) {
    return '本機與遠端各有新的提交，無法直接快轉，請在終端機處理合併'
  }
  if (/could not read from remote|unable to access|authentication failed|could not resolve host/i.test(text)) {
    return '連不上遠端（網路或權限問題）'
  }
  return '拉取失敗（細節請在終端機執行 git pull 查看）'
}

/** diff 單邊（以及逐行檢視的 diff 文字）最多讀多少 */
const MAX_DIFF_BYTES = 2 * 1024 * 1024

/**
 * 取得指定檔案的變更 diff。太大只回前面一段，`truncated: true`。
 * @param {string} projectId
 * @param {string} relPath
 * @param {boolean} [staged]
 * @returns {Promise<{ path: string, diff: string, staged: boolean, additions: number, deletions: number, truncated: boolean }>}
 */
async function diff(projectId, relPath, staged = false) {
  const path = relPathOf(relPath)
  const cwd = await rootOf(projectId)
  const args = staged ? ['--literal-pathspecs', 'diff', '--cached', '--', path] : ['--literal-pathspecs', 'diff', '--', path]
  // 逐行檢視一列一個 DOM，太長畫不動：只收前 MAX_DIFF_BYTES，切在完整的一行
  const res = await run(cwd, args, undefined, MAX_DIFF_BYTES)
  let truncated = Boolean(res.truncated)
  let diffText = truncated ? res.stdout.slice(0, res.stdout.lastIndexOf('\n') + 1) : res.stdout || ''
  if (!diffText && !staged) {
    // 檢查是否為未追蹤檔案（untracked）
    const stat = await run(cwd, ['--literal-pathspecs', 'status', '--porcelain=v2', '-z', '-uall', '--', path])
    const wanted = path.replace(/\\/g, '/')
    const entry = parseStatus(stat.stdout).files.find((f) => f.path.replace(/\\/g, '/') === wanted)
    if (entry && entry.index === '?' && entry.worktree === '?') {
      try {
        // 讀磁碟一律走 files.resolveIn（它會連資料夾連結一起解開再比）
        const full = files.resolveIn(cwd, path)
        const head = await readHead(full)
        truncated = head.truncated
        const lines = head.text.split('\n')
        diffText = `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n` +
          lines.map((l) => `+${l}`).join('\n')
      } catch {
        diffText = ''
      }
    }
  }
  let additions = 0
  let deletions = 0
  // 只數 hunk 內的行：內容本身是 `-- x`／`++i` 時開頭也是 `---`／`+++`
  let inHunk = false
  for (const line of diffText.split('\n')) {
    if (line.startsWith('@@')) inHunk = true
    else if (!inHunk) continue
    else if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { path, diff: diffText, staged: Boolean(staged), additions, deletions, truncated }
}

/**
 * 只讀檔案開頭 MAX_DIFF_BYTES，切在最後一個完整的行（不會把中文字切一半）。
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
async function readHead(full) {
  const handle = await fsp.open(full, 'r')
  try {
    const { size } = await handle.stat()
    if (size <= MAX_DIFF_BYTES) return { text: (await handle.readFile()).toString('utf8'), truncated: false }
    const buf = Buffer.alloc(MAX_DIFF_BYTES)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    return { text: buf.subarray(0, buf.lastIndexOf(10, bytesRead - 1) + 1).toString('utf8'), truncated: true }
  } finally {
    await handle.close()
  }
}

/**
 * diff 編輯器的「磁碟上那一邊」。太大就不讀（只看大小），不在了＝空的。
 * 其他錯誤（權限、路徑被擋）不可以畫成空檔——那會看起來像「整份被刪光」，往上丟。
 */
async function readWorking(cwd, rel) {
  try {
    // 走 files.resolveIn，不自己 path.resolve（資料夾連結那條也要擋）
    const full = files.resolveIn(cwd, rel)
    if ((await fsp.stat(full)).size > MAX_DIFF_BYTES) return { text: '', truncated: true }
    return { text: (await fsp.readFile(full)).toString('utf8'), truncated: false }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return { text: '', truncated: false }
  }
}

/**
 * 那個版本裡**確定沒有**這個檔案（新檔、刪掉的檔、還沒有任何提交）。
 * 列得出來卻讀不出來（衝突中的檔案、repo 壞了）回 false。
 * @param {string} cwd
 * @param {string} rev
 * @param {string} spec 已轉成 `/` 的相對路徑
 */
async function missingAt(cwd, rev, spec) {
  if (rev === 'HEAD' && !(await hasHead(cwd))) return true
  const args = rev ? ['ls-tree', '-z', rev, '--', spec] : ['ls-files', '-z', '--', spec]
  const res = await run(cwd, ['--literal-pathspecs', ...args])
  return res.code === 0 && !res.stdout
}

/**
 * 拿某個版本的檔案內容。`git cat-file blob <rev>:<path>` 在檔案不存在於那個版本時
 * 會回非 0（新檔案就是這樣），那不是錯誤——回空字串就好。
 * **其他失敗要往上丟**：畫成空檔會看起來像「整份被刪光／整份新增」，
 * 呼叫端讀不到兩份內容時會退回 unified diff。
 *
 * @param {string} cwd
 * @param {string} rev 例如 `HEAD` 或 `''`（空＝暫存區，也就是 `:path`）
 * @param {string} relPath
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
async function showAt(cwd, rev, relPath) {
  const spec = relPath.replace(/\\/g, '/')
  // 不用 `git show`：`:路徑` 對不到 blob（衝突中的檔案）時它會改當路徑篩選，
  // 回 HEAD 的提交訊息＋diff 而且 exit 0，那堆文字會被當成檔案內容畫出來
  const res = await run(cwd, ['cat-file', 'blob', `${rev}:${spec}`], undefined, MAX_DIFF_BYTES)
  if (res.code !== 0) {
    if (await missingAt(cwd, rev, spec)) return { text: '', truncated: false }
    throw fail('SHOW_FAILED', '讀不到這個版本的檔案內容')
  }
  // 截斷過的內容不可以直接拿去並排：後面那一大段會被畫成「整段刪掉」
  if (res.truncated || Buffer.byteLength(res.stdout, 'utf8') > MAX_DIFF_BYTES) {
    return { text: '', truncated: true }
  }
  return { text: res.stdout, truncated: false }
}

/**
 * diff 編輯器要的是**兩份完整內容**，不是一段 unified diff。
 *
 * 兩種比較的兩端不一樣，不能混：
 * - 工作區（未暫存）＝ 暫存區 → 磁碟上的檔案
 * - 已暫存　　　　　＝ HEAD　 → 暫存區
 *
 * 二進位檔（含 NUL）不回內容——把一堆亂碼餵進編輯器只會卡住。
 *
 * @param {string} projectId
 * @param {string} relPath
 * @param {boolean} [staged]
 * @returns {Promise<{ original: string, modified: string, binary: boolean }>}
 */
async function fileVersions(projectId, relPath, staged = false) {
  const rel = relPathOf(relPath)
  const cwd = await rootOf(projectId)
  const left = await showAt(cwd, staged ? 'HEAD' : '', rel)
  let right
  if (staged) {
    right = await showAt(cwd, '', rel)
  } else {
    // 檔案不在了（刪除／改名）＝工作區那一邊是空的，這是正常的一種 diff
    right = await readWorking(cwd, rel)
  }
  const truncated = left.truncated || right.truncated
  const binary = left.text.includes('\u0000') || right.text.includes('\u0000')
  return (binary || truncated)
    ? { original: '', modified: '', binary, truncated }
    : { original: left.text, modified: right.text, binary: false, truncated: false }
}

// ===== 跟某個分支整體比較（審閱）=====

/** 分支清單最多幾筆 */
const MAX_BRANCHES = 100

/**
 * ref 的白名單。那個字串會變成 `git merge-base <ref> HEAD` 的參數——走陣列不會被 shell
 * 吃掉，但 `-` 開頭會被 git 當成選項，`..` 會變成範圍語法。
 * @param {unknown} raw
 * @returns {string}
 */
function checkRef(raw) {
  const ref = typeof raw === 'string' ? raw.trim() : ''
  if (!ref || ref.length > 200) throw fail('BAD_REF', '分支名稱不合法')
  if (ref.startsWith('-') || ref.endsWith('/') || ref.includes('..')) {
    throw fail('BAD_REF', '分支名稱不合法')
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(ref)) throw fail('BAD_REF', '分支名稱只能用英數字與 . _ / -')
  return ref
}

/**
 * 本機與遠端分支清單（給「跟哪個分支比」的下拉）。依最後提交時間排，
 * 常用的那幾個會在最前面。
 * @param {string} projectId
 * @returns {Promise<{ current: string, branches: Array<{ name: string, remote: boolean }> }>}
 */
async function branches(projectId) {
  const cwd = await rootOf(projectId)
  // **`for-each-ref` 不吃 `%x1f`**（那是 `git log` 的 pretty-format）——寫了只會
  // 原樣留在字串裡，分支名整條變成「name%x1frefs/heads/name」。只要 refname，
  // 短名自己剝前綴就好。
  const res = await run(cwd, [
    'for-each-ref',
    '--sort=-committerdate',
    `--count=${MAX_BRANCHES}`,
    '--format=%(refname)',
    'refs/heads',
    'refs/remotes'
  ])
  if (res.code !== 0) return { current: '', branches: [] }
  const head = await run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const out = []
  for (const line of res.stdout.split('\n')) {
    const full = line.trim()
    if (!full) continue
    const remote = full.startsWith('refs/remotes/')
    const name = full.replace(/^refs\/(heads|remotes)\//, '')
    // `origin/HEAD` 只是個指標，列出來按下去會很困惑
    if (!name || name.endsWith('/HEAD')) continue
    out.push({ name, remote })
  }
  return {
    current: head.code === 0 ? head.stdout.trim() : '',
    branches: out
  }
}

/**
 * 解析 `git diff --numstat -z`：每筆是 `新增	刪除	路徑\0`；二進位檔的兩個數字是 `-`。
 * 帶改名偵測（`-M`）時改名那筆路徑欄是空的，後面跟兩格 `原檔名\0新檔名\0`。
 * 純函式，可直接 node 測。
 *
 * @param {string} raw
 * @returns {Array<{ path: string, from?: string, additions: number, deletions: number, binary: boolean }>}
 */
function parseNumstat(raw) {
  const out = []
  const fields = String(raw || '').split('\0')
  for (let i = 0; i < fields.length && out.length < MAX_FILES; i += 1) {
    const parts = fields[i].split('	')
    if (parts.length < 3) continue
    const binary = parts[0] === '-' || parts[1] === '-'
    const row = {
      path: parts.slice(2).join('	'),
      additions: binary ? 0 : Number(parts[0]) || 0,
      deletions: binary ? 0 : Number(parts[1]) || 0,
      binary
    }
    if (!row.path) {
      row.from = fields[i + 1] || ''
      row.path = fields[i + 2] || ''
      i += 2
    }
    if (row.path) out.push(row)
  }
  return out
}

/**
 * 「我這條分支跟 <ref> 差在哪」——審閱整包變更用的。
 *
 * 比的基準是**合併基準點**（`merge-base`），不是那個分支的最新一筆：
 * 直接跟分支頂端比的話，對方後來的提交會被算成「我刪掉的」。
 * 右邊是**工作區**（含還沒提交的改動），因為要審的就是手上這份。
 *
 * @param {string} projectId
 * @param {string} ref
 * @returns {Promise<{ base: string, ref: string, files: Array<object>, truncated: boolean }>}
 */
async function compareBranch(projectId, ref) {
  const target = checkRef(ref)
  const cwd = await rootOf(projectId)
  const merge = await run(cwd, ['merge-base', target, 'HEAD'])
  if (merge.code !== 0) throw fail('NO_BASE', '這兩條分支沒有共同的起點（或分支不存在）')
  const base = merge.stdout.trim()
  const res = await run(cwd, ['diff', '--numstat', '-z', '--no-renames', base, '--'])
  if (res.code !== 0) throw fail('DIFF_FAILED', '比較失敗')
  const files = parseNumstat(res.stdout)
  return {
    base: base.slice(0, 12),
    ref: target,
    files,
    truncated: files.length >= MAX_FILES
  }
}

/**
 * 審閱用的兩份完整內容：左邊是合併基準點那一版，右邊是工作區現在的樣子。
 * 跟 `fileVersions` 的差別只在左邊是哪一版，其餘規則（二進位、截斷）完全一樣。
 *
 * @param {string} projectId
 * @param {string} relPath
 * @param {string} ref
 * @returns {Promise<{ original: string, modified: string, binary: boolean, truncated: boolean }>}
 */
async function fileVersionsAgainst(projectId, relPath, ref) {
  const rel = relPathOf(relPath)
  const target = checkRef(ref)
  const cwd = await rootOf(projectId)
  const merge = await run(cwd, ['merge-base', target, 'HEAD'])
  if (merge.code !== 0) throw fail('NO_BASE', '這兩條分支沒有共同的起點（或分支不存在）')
  const left = await showAt(cwd, merge.stdout.trim(), rel)
  // 檔案在這條分支上被刪掉了＝右邊是空的
  const right = await readWorking(cwd, rel)
  const truncated = left.truncated || right.truncated
  const binary = left.text.includes('\u0000') || right.text.includes('\u0000')
  return (binary || truncated)
    ? { original: '', modified: '', binary, truncated }
    : { original: left.text, modified: right.text, binary: false, truncated: false }
}

/**
 * 某一筆提交裡，一個檔案「改之前 → 改之後」的兩份內容（點「最近提交」底下的檔案看的就是它）。
 *
 * @param {string} projectId
 * @param {string} relPath
 * @param {unknown} hash 只收 git 自己印出來的那種十六進位 hash
 * @returns {Promise<{ original: string, modified: string, binary: boolean, truncated: boolean }>}
 */
async function fileVersionsInCommit(projectId, relPath, hash) {
  const rel = relPathOf(relPath)
  if (typeof hash !== 'string' || !/^[0-9a-f]{4,64}$/.test(hash)) throw fail('BAD_REF', '提交編號不合法')
  const cwd = await rootOf(projectId)
  // 第一筆提交沒有上一版：左邊就是空的
  const parent = await run(cwd, ['rev-parse', '--verify', '-q', `${hash}^`])
  const left = parent.code === 0 ? await showAt(cwd, parent.stdout.trim(), rel) : { text: '', truncated: false }
  const right = await showAt(cwd, hash, rel)
  const truncated = left.truncated || right.truncated
  const binary = left.text.includes('\u0000') || right.text.includes('\u0000')
  return (binary || truncated)
    ? { original: '', modified: '', binary, truncated }
    : { original: left.text, modified: right.text, binary: false, truncated: false }
}

module.exports = {
  githubUrlForRemote,
  githubUrl,
  MAX_FILES,
  MAX_LOG_FILES,
  TIMEOUT_MS,
  LOG_LIMIT,
  unpushedCount,
  checkRef,
  relPathOf,
  readWorking,
  ignoredPaths,
  projectFiles,
  parseNumstat,
  attachLineCounts,
  branches,
  compareBranch,
  fileVersionsAgainst,
  fileVersionsInCommit,
  fileVersions,
  parseStatus,
  parseLog,
  status,
  log,
  stage,
  unstage,
  stageAll,
  discard,
  commit,
  push,
  pull,
  pullFailMessage,
  diff
}
