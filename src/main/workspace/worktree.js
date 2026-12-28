'use strict'

/**
 * git worktree（Main Process）。
 *
 * 一個 repo 可以同時攤開好幾個分支在不同資料夾裡——想在 A 分支跑測試、
 * 同時在 B 分支改東西，不必 stash 也不必 clone 第二份。
 *
 * 三條規則跟 `git.js` 完全一樣（參數走陣列、不透傳 stderr、關互動提示），
 * 另外多兩條**只屬於 worktree 的**：
 *
 * 1. **路徑一律由 main 組**：renderer 只送一個「名字」，走 `files.checkName`
 *    那套白名單，實際位置固定是 repo 的**兄弟資料夾**（`<repo>-<名字>`）。
 *    收 renderer 給的路徑等於「幫你在任意位置建一個 git 工作樹」。
 * 2. **要移除哪一個，用列舉出來的清單比對**：`git worktree list` 回什麼、
 *    才准移除什麼。這比自己驗字串可靠——那份清單就是 git 自己認得的東西。
 *
 * 建好之後會**順手加進 `workspaces.json`**，不然使用者要自己再拖一次資料夾進來。
 */

const path = require('path')
const { runProcess } = require('../proc-broker')
const store = require('./store')
const files = require('./files')
const fsp = require('../raw-fs').promises
const { fail } = require('../user-error')

/** worktree 的建立要 checkout 整棵樹，比一般 git 指令久 */
const TIMEOUT_MS = 120000
/** 最多列幾個（正常人不會超過十幾個，這只是防呆） */
const MAX_TREES = 50

/** 只有確定「沒有這個資料夾」才回 false；沒權限、讀不到都當成還在 */
const folderExists = (dir) => fsp.stat(dir).then(() => true, (error) => !['ENOENT', 'ENOTDIR'].includes(error.code))

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<{ code: number, stdout: string }>}
 */
async function run(cwd, args) {
  const res = await runProcess({
    file: 'git',
    args,
    cwd,
    timeoutMs: TIMEOUT_MS,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GCM_INTERACTIVE: 'Never',
      GIT_OPTIONAL_LOCKS: '0',
      // Linux／macOS 的 git 會照系統語言翻譯訊息，固定英文
      LANGUAGE: 'en'
    }
  })
  if (res.error === 'TIMEOUT') throw fail('TIMEOUT', 'git 沒有在時間內回應')
  // 工作資料夾不存在時系統回的錯跟「沒有這支程式」一模一樣，要自己分
  if (res.error && !await folderExists(cwd)) throw fail('NO_FOLDER', '這個資料夾已經不在了，或磁碟沒接上')
  if (res.error) throw fail('NO_GIT', '這台機器上找不到 git')
  // stderr 刻意整包丟掉：裡面有遠端網址、使用者名稱，有時候還有 token
  return { code: res.code === -1 ? 1 : res.code, stdout: res.stdout }
}

/**
 * @param {string} projectId
 * @returns {Promise<string>}
 */
async function rootOf(projectId) {
  const project = await store.get(projectId)
  if (!project) throw fail('NOT_FOUND', '找不到這個專案')
  return project.path
}

/**
 * 解析 `git worktree list --porcelain`。
 *
 * 格式是「一段一個工作樹、空行分隔」，每段的第一行一定是 `worktree <路徑>`，
 * 之後可能有 `HEAD <sha>`／`branch refs/heads/x`／`detached`／`bare`／`locked`／`prunable`。
 * **逐行看關鍵字、不要數行號**——沒有分支的那種段落會少好幾行。
 *
 * @param {string} raw
 * @returns {Array<{ path: string, branch: string, head: string, detached: boolean, bare: boolean, locked: boolean, prunable: boolean }>}
 */
function parseList(raw) {
  const out = []
  let current = null
  const flush = () => {
    if (current) out.push(current)
    current = null
  }
  for (const line of String(raw || '').split('\n')) {
    const text = line.replace(/\r$/, '')
    if (!text) {
      flush()
      continue
    }
    if (text.startsWith('worktree ')) {
      flush()
      current = {
        path: text.slice(9),
        branch: '',
        head: '',
        detached: false,
        bare: false,
        locked: false,
        prunable: false
      }
      continue
    }
    if (!current) continue
    if (text.startsWith('HEAD ')) current.head = text.slice(5).slice(0, 12)
    else if (text.startsWith('branch ')) current.branch = text.slice(7).replace(/^refs\/heads\//, '')
    else if (text === 'detached') current.detached = true
    else if (text === 'bare') current.bare = true
    else if (text === 'locked' || text.startsWith('locked ')) current.locked = true
    // 資料夾被手動刪掉，git 只剩一筆紀錄
    else if (text === 'prunable' || text.startsWith('prunable ')) current.prunable = true
  }
  flush()
  return out.slice(0, MAX_TREES)
}

/**
 * 這個專案底下有哪些工作樹。第一個一定是主工作樹（git 自己這樣排）。
 *
 * @param {string} projectId
 * @returns {Promise<{ supported: boolean, trees: Array<any> }>}
 */
async function list(projectId) {
  const cwd = await rootOf(projectId)
  const res = await run(cwd, ['worktree', 'list', '--porcelain'])
  if (res.code !== 0) return { supported: false, trees: [] }
  const trees = parseList(res.stdout)
  const here = keyOf(cwd)
  // 側欄裡已經有哪幾棵：沒有的那幾棵 UI 要給一顆「加入」，不然只看得到卻切不過去
  const known = new Map()
  try {
    for (const project of await store.list()) known.set(keyOf(project.path), project.id)
  } catch {
    // 讀不到清單就當成都沒加過
  }
  return {
    supported: true,
    trees: trees.map((tree, index) => ({
      ...tree,
      main: index === 0,
      current: keyOf(tree.path) === here,
      projectId: known.get(keyOf(tree.path)) || ''
    }))
  }
}

/**
 * 路徑比對的鍵（Windows 不分大小寫，尾巴的分隔符號也要收掉）。
 * @param {string} value
 * @returns {string}
 */
function keyOf(value) {
  const full = path.resolve(String(value || ''))
  return process.platform === 'win32' ? full.toLowerCase() : full
}

/**
 * 用列舉出來的清單當白名單，把 renderer 給的路徑對回一棵真的工作樹。
 * @param {string} projectId
 * @param {unknown} treePath
 * @returns {Promise<{ tree: object, index: number, trees: Array<object> }>}
 */
async function locate(projectId, treePath) {
  const { trees } = await list(projectId)
  const wanted = keyOf(String(treePath || ''))
  const index = trees.findIndex((tree) => keyOf(tree.path) === wanted)
  if (index < 0) throw fail('NOT_FOUND', '找不到這個工作樹')
  return { tree: trees[index], index, trees }
}

/**
 * 把一棵**已經存在**的工作樹加進側欄（`git worktree add` 是別的地方跑的、
 * 或是上一次移除專案時被拿掉了）。路徑一樣走「列舉當白名單」，
 * renderer 給的字串只能對應到 git 自己列得出來的那幾棵。
 * @param {string} projectId
 * @param {unknown} treePath
 * @returns {Promise<{ projectId: string, path: string, branch: string }>}
 */
async function adopt(projectId, treePath) {
  const { tree } = await locate(projectId, treePath)
  const source = await store.get(projectId)
  const project = await store.create({ path: tree.path, setupScript: source?.setupScript || '',
    worktreeSourceDir: source?.path || '' })
  return { projectId: project.id, path: tree.path, branch: tree.branch }
}

/**
 * 數 `git status --porcelain -z` 有幾個檔案擋著，順便挑幾個檔名講出來。
 *
 * **改名／複製是兩格**（`R  <新檔>\0<原檔>\0`）：把每一格都當成一個檔案的話，
 * 一次改名會被算成兩個，而且原檔名那一格沒有 `XY ` 前綴，`slice(3)` 會把它砍掉三個字，
 * 使用者看到的是一個被切了頭的檔名。
 *
 * @param {string} stdout
 * @returns {{ dirty: number, samples: string[] }}
 */
function parseDirty(stdout) {
  let dirty = 0
  /** @type {string[]} */
  const samples = []
  const records = String(stdout || '').split('\0')
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]
    if (!record.trim()) continue
    dirty += 1
    if (samples.length < 5) samples.push(record.slice(3))
    if (record[0] === 'R' || record[0] === 'C') i += 1
  }
  return { dirty, samples }
}

const LOCKED_REASON = '這棵樹被 git 鎖住了（先 git worktree unlock）'

/**
 * 移除前先問「有沒有東西擋著」。git 自己會擋，但那時只回一個非 0，
 * 使用者看到的是「移不掉」——講不出是**哪幾個檔案**還沒提交。
 *
 * @param {string} projectId
 * @param {unknown} treePath
 * 資料夾已經不在的（`missing`）沒有東西可以檢查，直接准許清掉那筆紀錄。
 *
 * @returns {Promise<{ path: string, branch: string, main: boolean, locked: boolean, missing?: boolean, dirty: number, samples: string[], removable: boolean, reason: string }>}
 */
async function check(projectId, treePath) {
  const { tree, index } = await locate(projectId, treePath)
  if (index > 0 && !await folderExists(tree.path)) {
    return {
      path: tree.path, branch: tree.branch, main: false, locked: tree.locked, missing: true,
      dirty: 0, samples: [], ignored: null, runningTerminals: [], unpushed: null,
      removable: !tree.locked, reason: tree.locked ? LOCKED_REASON : ''
    }
  }
  const res = await run(tree.path, ['status', '--porcelain', '-z'])
  if (res.code !== 0) throw fail('CHECK_FAILED', '讀不到工作樹狀態，暫時無法移除')
  const { dirty, samples } = parseDirty(res.stdout)
  const ignored = await ignoredEntries(tree.path)
  const runningTerminals = await require('../terminal/service').listRunningUnder({ path: tree.path })
  const unpushed = await unpushedCount(tree)
  const main = index === 0
  const reason = main
    ? '這是主工作樹，不能從這裡移除'
    : tree.locked
      ? LOCKED_REASON
      : dirty
        ? `裡面有 ${dirty} 個還沒提交的變更，移掉就沒了`
        : runningTerminals.length
          ? '這個工作樹還有終端機在使用，請先關閉這些終端機'
          : ''
  return {
    path: tree.path,
    branch: tree.branch,
    main,
    locked: Boolean(tree.locked),
    dirty,
    samples,
    ignored,
    runningTerminals,
    unpushed,
    removable: !main && !tree.locked && dirty === 0 && runningTerminals.length === 0,
    reason
  }
}

/**
 * 被 .gitignore 忽略的東西（`.env`、`node_modules/`、建置產物）。
 * `git worktree remove` 不把它們當「沒提交的變更」，**會不問一聲直接刪掉**；
 * 擋下來不合理（幾乎每棵樹都有 node_modules），所以列出來讓使用者確認時看得到。
 * 資料夾整個被忽略時 `--directory` 只回一格，不會把 node_modules 逐檔列出。
 *
 * @param {string} treePath
 * @returns {Promise<{ count: number, samples: string[] } | null>} 讀不到回 null
 */
async function ignoredEntries(treePath) {
  const res = await run(treePath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
  if (res.code !== 0) return null
  const entries = String(res.stdout || '').split('\0').filter(Boolean)
  return { count: entries.length, samples: entries.slice(0, 5) }
}

async function unpushedCount(tree) {
  try {
    const upstream = await run(tree.path, ['rev-parse', '--verify', '@{u}'])
    let base = '@{u}'
    if (upstream.code !== 0) {
      const project = (await store.list()).find((item) => keyOf(item.path) === keyOf(tree.path))
      base = project?.worktreeBase || ''
      if (!base) {
        const remote = await run(tree.path, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
        base = remote.code === 0 ? remote.stdout.trim() : ''
      }
      if (!base) {
        for (const branch of ['main', 'master']) {
          if ((await run(tree.path, ['rev-parse', '--verify', `refs/heads/${branch}`])).code === 0) {
            base = `refs/heads/${branch}`
            break
          }
        }
      }
      if (!base) return null
      const merge = await run(tree.path, ['merge-base', base, 'HEAD'])
      if (merge.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(merge.stdout.trim())) return null
      base = merge.stdout.trim()
    }
    const result = await run(tree.path, ['rev-list', '--count', `${base}..HEAD`])
    return result.code === 0 && /^\d+$/.test(result.stdout.trim()) ? Number(result.stdout.trim()) : null
  } catch {
    return null
  }
}

/** 跟 `store.normalizeSetupScript` 收的副檔名一致 */
function scriptKinds() {
  const { isWindows, isDarwin } = require('../platform')
  if (isWindows) return '.ps1、.cmd 或 .bat'
  return isDarwin ? '.sh、.zsh 或 .command' : '.sh 或 .desktop'
}

async function setSetupScript(projectId, raw) {
  const root = await rootOf(projectId)
  const rel = raw === '' ? '' : store.normalizeSetupScript(raw)
  if (raw !== '' && !rel) throw fail('BAD_SCRIPT', `初始化腳本只接受專案內的 ${scriptKinds()} 檔案`)
  if (rel) {
    const full = files.resolveIn(root, rel)
    const stat = await require('../raw-fs').promises.stat(full).catch(() => null)
    if (!stat?.isFile()) throw fail('BAD_SCRIPT', '找不到初始化腳本')
  }
  return store.setSetupScript(projectId, rel)
}

async function setupCommand(projectId, terminalId) {
  const project = await store.get(projectId)
  if (!project) throw fail('NOT_FOUND', '找不到這個專案')
  const rel = store.normalizeSetupScript(project.setupScript)
  if (!rel) throw fail('NO_SCRIPT', '這個專案尚未設定初始化腳本')
  const full = files.resolveIn(project.path, rel)
  const stat = await require('../raw-fs').promises.stat(full).catch(() => null)
  if (!stat?.isFile()) throw fail('BAD_SCRIPT', '在新工作樹找不到初始化腳本')
  const terminal = await require('../terminal/store').get(terminalId)
  if (!terminal || terminal.projectId !== projectId || keyOf(terminal.cwd) !== keyOf(project.path)) {
    throw fail('FORBIDDEN', '終端機不屬於這個工作樹')
  }
  const branch = await run(project.path, ['branch', '--show-current'])
  if (branch.code !== 0) throw fail('SETUP_FAILED', '讀取工作樹分支失敗')
  try {
    const { terminalCommand, shellAssign } = require('../script-launch')
    const command = await terminalCommand(full, projectId, terminalId)
    const env = { AXONDECK_SOURCE_DIR: project.worktreeSourceDir || project.path,
      AXONDECK_WORKTREE_DIR: project.path, AXONDECK_BRANCH: branch.stdout.trim() }
    // Windows：PowerShell 的 $env:K='v'；Linux：bash 的 export K='v'
    const assignments = Object.entries(env).map(([key, value]) => shellAssign(key, value))
    return `${assignments.join('; ')}; ${command}`
  } catch {
    throw fail('SETUP_FAILED', '準備初始化腳本失敗，已建立的工作樹會保留')
  }
}

/**
 * 分支名的白名單。那個字串會變成 `git worktree add -b <名字>` 的參數，
 * 雖然走陣列不會被 shell 吃掉，但 `-` 開頭會被 git 當成選項。
 *
 * @param {string} raw
 * @returns {string}
 */
function checkBranch(raw) {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name || name.length > 100) throw fail('BAD_BRANCH', '分支名稱不合法')
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) {
    throw fail('BAD_BRANCH', '分支名稱不合法')
  }
  if (name.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(name)) {
    throw fail('BAD_BRANCH', '分支名稱只能用英數字與 . _ / -')
  }
  return name
}

/**
 * 開一個新的工作樹。
 *
 * 位置固定在 repo 的**兄弟資料夾**（`<repo 名>-<名字>`）——放在 repo 裡面的話
 * 那棵樹會出現在自己的檔案清單、被搜尋掃到、還可能被誤 commit 進去。
 *
 * `base` 留空就從目前 HEAD 開新分支；填了就從那個 ref 開。
 *
 * @param {string} projectId
 * @param {string} rawName 新分支與資料夾的名字（同一個）
 * @param {string} [base] 從哪個 ref 開（空＝目前 HEAD）
 * @returns {Promise<{ path: string, branch: string }>}
 */
async function add(projectId, rawName, base = '') {
  const cwd = await rootOf(projectId)
  // 資料夾名走跟「新增檔案」同一套白名單（擋掉路徑分隔、Windows 保留字…）
  const name = files.checkName(rawName)
  const branch = checkBranch(name)
  const target = path.join(path.dirname(path.resolve(cwd)), `${path.basename(path.resolve(cwd))}-${name}`)

  const args = ['worktree', 'add', '-b', branch, target]
  if (base) args.push(checkBranch(base))
  const source = await store.get(projectId)
  const resolvedBase = await run(cwd, ['rev-parse', '--verify', base || 'HEAD'])
  const res = await run(cwd, args)
  if (res.code !== 0) {
    throw fail('ADD_FAILED', '建不出工作樹（名字重複，或這個資料夾已經有東西了）')
  }
  // 順手加進側欄，不然使用者還要自己再拖一次資料夾進來。
  // **id 要回給 renderer**：建完馬上切過去，不必再重載一次清單去猜是哪一個。
  let addedId = ''
  try {
    addedId = (await store.create({ path: target, setupScript: source?.setupScript || '',
      worktreeSourceDir: cwd, worktreeBase: resolvedBase.code === 0 ? resolvedBase.stdout.trim() : base })).id
  } catch {
    // 超過上限：工作樹本身建好了就算成功，只是側欄裡沒有
  }
  return { path: target, branch, projectId: addedId,
    ...(addedId ? {} : { warning: '工作樹已建立，但加入專案清單失敗；工作樹已保留' }) }
}

/**
 * 移掉一個工作樹。**只准移 `git worktree list` 列得出來的**（用列舉當白名單），
 * 而且不准移主工作樹——那是 repo 本身。
 *
 * 有未提交的變更時 git 自己會擋下來（我們不加 `--force`）：
 * 那些改動只存在那個資料夾裡，強制刪掉就沒了。
 *
 * @param {string} projectId
 * @param {string} treePath
 * @returns {Promise<{ path: string, leftover: string, mainProjectId: string }>}
 *   leftover＝git 已經移除、但資料夾清不乾淨的原因；mainProjectId＝主工作樹在側欄的編號（移掉目前這棵時要切過去）
 */
async function remove(projectId, treePath) {
  const { trees } = await locate(projectId, treePath)
  const state = await check(projectId, treePath)
  // 先講清楚是什麼擋著（git 只會回一個非 0，使用者看到的是「移不掉」三個字）
  if (!state.removable) throw fail('BLOCKED', state.reason || '這個工作樹現在移不掉')

  // 一定從主工作樹下指令：要移的可能就是目前這棵，站在裡面 Windows 刪不掉那個資料夾
  const cwd = trees[0].path
  const project = await projectAt(state.path)
  // App 自己正監看著這個資料夾的話，Windows 會留下刪不掉的空殼：先放手，沒移成再接回去
  const resume = [project && require('./watch').stopProject(project.id), require('../explorer/watch').release(state.path)]
  const res = await run(cwd, ['worktree', 'remove', state.path])
  // git 刪到一半有檔案被占用時會回失敗，但紀錄已經拿掉、內容也刪了，不能跟使用者說「沒移掉」
  if (res.code !== 0 && await stillListed(cwd, state.path)) {
    for (const again of resume) again?.()
    const inUse = await require('../delete-reason').whoIsUsing(state.path)
    throw inUse || fail('REMOVE_FAILED', '移不掉（git 拒絕了，細節看終端機）')
  }
  const leftover = res.code === 0 ? '' : await sweepShell(state.path)
  try {
    if (project) await store.remove(project.id)
  } catch (error) {
    // 側欄沒清掉不影響工作樹本身已經移除
    console.error('[worktree] 側欄沒清掉:', error?.code || error)
  }
  return { path: state.path, leftover, mainProjectId: trees[0].projectId }
}

/** 這棵工作樹在側欄的那一筆；讀不到清單就當作沒有 */
async function projectAt(treePath) {
  const list = await store.list().catch(() => [])
  return list.find((one) => keyOf(one.path) === keyOf(treePath)) || null
}

/** 讀不到清單就當成還在，寧可回報失敗 */
async function stillListed(cwd, treePath) {
  const res = await run(cwd, ['worktree', 'list', '--porcelain'])
  return res.code !== 0 || parseList(res.stdout).some((tree) => keyOf(tree.path) === keyOf(treePath))
}

/** 只收空殼（rmdir 不碰還有東西的資料夾）；收不掉就回一句原因 */
async function sweepShell(dir) {
  try {
    await fsp.rmdir(dir)
    return ''
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    const inUse = await require('../delete-reason').whoIsUsing(dir)
    return inUse?.userMessage || '裡面有東西刪不掉，或有程式正在用它。關掉那個程式，再到檔案頁刪除這個資料夾。'
  }
}

module.exports = {
  TIMEOUT_MS,
  run,
  locate,
  parseList,
  parseDirty,
  checkBranch,
  keyOf,
  setSetupScript,
  setupCommand,
  list,
  adopt,
  check,
  add,
  remove
}
