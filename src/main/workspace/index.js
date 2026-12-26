'use strict'

/**
 * 專案工作區的門面（Main Process）。
 *
 * 把 `projectId` 換成絕對路徑這件事**只在這裡做一次**，底下的 `files.js` 只收根目錄。
 * renderer 從頭到尾看不到絕對路徑以外的東西（除了顯示用的專案路徑本身）。
 */

const { shell } = require('electron')
const store = require('./store')
const files = require('./files')
const media = require('./media')
const officeConvert = require('./office-convert')
const git = require('./git')
const worktree = require('./worktree')
const worktreeOverviews = require('./worktree-overview')
const agents = require('./agents')
const search = require('./search')
const ports = require('./ports')
const watch = require('./watch')
const mediaPlayer = require('../media-player')
const bigText = require('../big-text')
const fsp = require('../raw-fs').promises
const { fail } = require('../user-error')

/**
 * @param {unknown} projectId
 * @returns {Promise<string>} 專案根目錄
 */
async function rootOf(projectId) {
  if (typeof projectId !== 'string' || !projectId) throw fail('NO_PROJECT', '請先選一個專案')
  const project = await store.get(projectId)
  if (!project) throw fail('NO_PROJECT', '找不到這個專案')
  if (!(await store.pathExists(project.path))) throw fail('NO_PROJECT', '找不到專案資料夾')
  return project.path
}

// ===== 專案 =====

const listProjects = () => store.list()
const addProject = (req) => store.create(req)
const addDropped = (paths) => store.addDropped(paths)
const renameProject = (id, name) => store.rename(id, name)

/**
 * 從清單移除，並放掉 App 自己抓著的東西（資料夾監看、大檔索引），使用者才刪得掉那個資料夾。
 * 終端機由 renderer 先問過再關。
 */
async function removeProject(id) {
  const project = await store.get(id)
  await store.remove(id)
  watch.stopProject(id)
  if (project) require('../explorer/watch').release(project.path)
  for (const key of [...bigIndexes.keys()]) if (key.startsWith(`${id}\0`)) bigIndexes.delete(key)
  return true
}

const reorderProjects = (ids) => store.reorder(ids)
const listFolders = () => store.listFolders()
const createFolder = (name) => store.createFolder(name)
const updateFolder = (id, patch) => store.updateFolder(id, patch)
const removeFolder = (id) => store.removeFolder(id)
const reorderFolders = (ids) => store.reorderFolders(ids)

// ===== 檔案 =====

async function listDir(projectId, relPath) {
  const root = await rootOf(projectId)
  const listed = await files.listDir(root, relPath)
  // 被 .gitignore 排除的在樹上要看得出來（renderer 把它變暗）
  const ignored = await git.ignoredPaths(root, listed.entries.map((entry) => entry.rel))
  for (const entry of listed.entries) {
    if (ignored.has(entry.rel)) entry.ignored = true
    const kind = entry.dir ? '' : files.mediaKind(entry.rel)
    if (kind === 'image' || kind === 'video') entry.media = kind
  }
  return listed
}

async function readFile(projectId, relPath) {
  const root = await rootOf(projectId)
  const full = files.resolveExisting(root, relPath)
  const nativeMedia = mediaPlayer.mediaKind(full)
  // 專案裡盡量開在分頁：Chromium 播得了的圖片／影音走分頁串流；只有它解不了的（HEIC、RAW、AVI…）才交給獨立播放器
  const inlineMedia = ['image', 'video', 'audio'].includes(files.mediaKind(full))
  if (nativeMedia && !inlineMedia) {
    const stats = await fsp.stat(full)
    return { nativeMedia, rel: relPath, size: stats.size, mtimeMs: stats.mtimeMs, binary: true }
  }
  const file = await files.readFile(root, relPath)
  // 圖片／PDF／影音不讀內容，給一個串流網址（`image`／`pdf`／`audio`／`video` 其中一個欄位）
  if (file.media) return { ...file, [file.media]: media.urlFor(projectId, file.rel) }
  return /\.md$/i.test(full) ? { ...file, imageBase: media.urlFor(projectId, file.rel) } : file
}

/**
 * HTML 預覽網址（`vi-media://` 的網站主機，相對路徑的 CSS／JS／圖片都載得到）。
 * `content` 是編輯器手上這一版，還沒存也照它畫。
 * @returns {Promise<{ url: string }>}
 */
async function previewHtml(projectId, relPath, content) {
  files.resolveExisting(await rootOf(projectId), relPath)
  if (!/\.html?$/i.test(String(relPath))) throw fail('BAD_PATH', '只能預覽 HTML 檔')
  if (typeof content !== 'string' || content.length > files.MAX_WRITE_CHARS) throw fail('TOO_LARGE', '內容太大，無法預覽')
  return { url: media.siteUrlFor(projectId, relPath, content) }
}

/**
 * Office 文件轉成 PDF（版面檢視）或 xlsx（試算表重算公式、舊格式給內建表格用）。
 * @returns {Promise<{ url: string }>} 轉好的 `vi-media://` 網址
 */
async function convertOffice(projectId, relPath, target) {
  const full = files.resolveExisting(await rootOf(projectId), relPath)
  return { url: media.officeUrlFor(await officeConvert.convert(full, target)) }
}

async function writeFile(projectId, relPath, content, expectedMtimeMs) {
  return files.writeFile(await rootOf(projectId), relPath, content, expectedMtimeMs)
}

async function createEntry(projectId, relDir, name, dir) {
  return files.createEntry(await rootOf(projectId), relDir, name, dir === true)
}

async function renameEntry(projectId, relPath, name) {
  return files.renameEntry(await rootOf(projectId), relPath, name)
}

/**
 * 檔案樹拖曳搬檔。目的地一律是**專案內的相對資料夾路徑**，絕對路徑由 main 自己組。
 * @param {string} projectId
 * @param {string} fromRel
 * @param {string} toRelDir
 */
async function moveEntry(projectId, fromRel, toRelDir) {
  return files.moveEntry(await rootOf(projectId), fromRel, toRelDir)
}

/**
 * 從專案外複製檔案／資料夾進某個專案資料夾。來源是使用者電腦上的絕對路徑，
 * 目的地仍只收 `{ projectId, relPath }`，走 `files.resolveIn`。
 * @param {string} projectId
 * @param {unknown} relDir
 * @param {unknown} sourcePaths
 */
async function importDropped(projectId, relDir, sourcePaths) {
  return files.importDropped(await rootOf(projectId), relDir, sourcePaths)
}

/**
 * 專案裡某個資料夾的絕對路徑（給檔案頁的貼上用）。走 `resolveIn`，不是資料夾就拒絕。
 * @param {string} projectId
 * @param {unknown} relDir
 * @returns {Promise<string>}
 */
async function dirPath(projectId, relDir) {
  const full = files.resolveIn(await rootOf(projectId), typeof relDir === 'string' ? relDir : '')
  let st = null
  try {
    st = await fsp.stat(full)
  } catch {
    st = null
  }
  if (!st || !st.isDirectory()) throw fail('BAD_PATH', '只能貼進資料夾裡')
  return full
}

async function removeEntry(projectId, relPath) {
  return files.removeEntry(await rootOf(projectId), relPath)
}

async function searchFiles(projectId, query, caseSensitive, mode) {
  return search.search(await rootOf(projectId), query, caseSensitive, mode)
}

/**
 * 快速開檔用的檔案清單（只有相對路徑）。
 * @param {string} projectId
 */
async function listFiles(projectId) {
  return search.listFiles(await rootOf(projectId))
}

/** 專案內某個路徑的絕對路徑（驗過存在）；renderer 拿去用 App 的「檔案」頁開。 */
async function reveal(projectId, relPath) {
  return files.resolveExisting(await rootOf(projectId), relPath)
}

/**
 * 用系統的預設程式開啟專案裡的一個檔案——`.exe` 就是把它跑起來，
 * `.docx` 就是開 Word。跟檔案總管按兩下同一件事。
 *
 * 路徑一樣只收專案內的相對路徑（`resolveExisting` 會把符號連結也解開再比一次），
 * 所以 renderer 送不出「跑 C:\Windows\System32\…」這種要求。
 *
 * @param {string} projectId
 * @param {string} relPath
 * @returns {Promise<{ opened: true }>}
 */
async function openEntry(projectId, relPath) {
  const full = files.resolveExisting(await rootOf(projectId), relPath)
  // .bat／.cmd 由 App 自己跑：腳本開的瀏覽器改開在這個專案（script-launch.js）
  if (await require('../script-launch').launchScript(full)) return { opened: true }
  // 回傳字串＝失敗原因（Electron 的 API 就是這樣設計的），空字串才是成功
  const error = await mediaPlayer.openPath(full)
  if (error) throw fail('OPEN_FAILED', '這個檔案打不開')
  return { opened: true }
}

/** 檔案與終端機都必須屬於點擊時的同一專案。 */
async function scriptCommand(projectId, relPath, terminalId) {
  const full = files.resolveExisting(await rootOf(projectId), relPath)
  const terminal = await require('../terminal/store').get(terminalId)
  if (!terminal || terminal.projectId !== projectId) throw fail('FORBIDDEN', '終端機不屬於這個專案')
  return require('../script-launch').terminalCommand(full, projectId, terminalId)
}

/**
 * 用系統瀏覽器開一個網址（內建瀏覽器撞到 X-Frame-Options 時的退路）。
 *
 * **只放行 http(s)**：這個字串來自 renderer 的網址列，`file:` 會用檔案總管開本機檔案、
 * 自訂協定會去叫別的程式起來。跟 `markdown.js` 的連結白名單同一條規則。
 * @param {unknown} raw
 * @returns {Promise<boolean>}
 */
async function openExternal(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  let url
  try {
    url = new URL(value)
  } catch {
    throw fail('BAD_URL', '網址不合法')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw fail('BAD_URL', '只支援 http 與 https 的網址')
  }
  await shell.openExternal(url.href)
  return true
}

// ===== 本機埠號 =====

/**
 * 這一項**跟專案無關**（列的是整台機器在聽的埠），所以不吃 projectId。
 */
const listPorts = () => ports.list()

// ===== Git =====

const gitStatus = (projectId) => git.status(projectId)
const gitLog = (projectId) => git.log(projectId)
const gitStage = (projectId, relPath) => git.stage(projectId, relPath)
const gitUnstage = (projectId, relPath) => git.unstage(projectId, relPath)
const gitDiscard = (projectId, relPath) => git.discard(projectId, relPath)
const gitCommit = (projectId, message, stageAll) => git.commit(projectId, message, stageAll)
const gitPush = (projectId) => git.push(projectId)
const gitPull = (projectId) => git.pull(projectId)
const gitDiff = (projectId, relPath, staged) => git.diff(projectId, relPath, staged)
/** git worktree：一個 repo 同時攤開好幾個分支 */
const worktreeList = (projectId) => worktree.list(projectId)
/** 清單＋每棵改了多少、落後多少、跟誰撞到同一個檔案 */
const worktreeOverview = (projectId) => worktreeOverviews.overview(projectId)
const worktreeFileVersions = (projectId, relPath, leftTree, rightTree) => (
  worktreeOverviews.fileVersions(projectId, relPath, leftTree, rightTree)
)
const worktreeAdd = (projectId, name, base) => worktree.add(projectId, name, base)
/** 已經存在但不在側欄的工作樹：直接加進來（路徑走 git 自己列出來的白名單） */
const worktreeAdopt = (projectId, treePath) => worktree.adopt(projectId, treePath)
/** 移除前先問「有沒有東西擋著」，講得出是哪幾個檔案 */
const worktreeCheck = (projectId, treePath) => worktree.check(projectId, treePath)
const worktreeRemove = (projectId, treePath) => worktree.remove(projectId, treePath)
const setSetupScript = (projectId, relPath) => worktree.setSetupScript(projectId, relPath)
const worktreeSetupCommand = (projectId, terminalId) => worktree.setupCommand(projectId, terminalId)
/** 審閱：分支清單／跟某條分支的整體比較／單一檔案對基準點的兩份內容 */
const gitBranches = (projectId) => git.branches(projectId)
const gitCompareBranch = (projectId, ref) => git.compareBranch(projectId, ref)
const gitFileVersionsInCommit = (projectId, relPath, hash) => git.fileVersionsInCommit(projectId, relPath, hash)
const gitFileVersionsAgainst = (projectId, relPath, ref) => (
  git.fileVersionsAgainst(projectId, relPath, ref)
)
/** diff 編輯器要的兩份完整內容（unified diff 只夠畫舊的那種逐行檢視） */
const gitFileVersions = (projectId, relPath, staged) => git.fileVersions(projectId, relPath, staged)

// ===== AI 對話記錄 =====

async function agentSessions(projectId) {
  return agents.sessions(await rootOf(projectId), '', { titledOnly: true })
}

/**
 * 監看專案資料夾。一次只看一個（就是使用者正在看的那個），
 * 事件由 `ipc.js` 轉成 `workspace:changed` 送給主視窗。
 * @param {string} projectId
 * @param {(payload: object) => void} send
 */
async function watchProject(projectId, send) {
  return watch.start(projectId, await rootOf(projectId), send)
}

const unwatchProject = () => {
  watch.stop()
  return true
}

const saveTabsState = (id, tabsState) => store.saveTabsState(id, tabsState)
const getTabsState = (id) => store.getTabsState(id)

async function getFileMtime(projectId, relPath) {
  return files.getFileMtime(await rootOf(projectId), relPath)
}

const gitStageAll = (projectId) => git.stageAll(projectId)

/**
 * 接續：**先確認這段對話真的屬於這個專案**再組指令。只驗 id 格式的話，
 * renderer 送別的專案的 session id 進來照樣接得起來。
 * @param {string} projectId
 * @param {string} agent
 * @param {string} sessionId
 */
async function agentResume(projectId, agent, sessionId) {
  return agents.resume(await rootOf(projectId), agent, sessionId)
}

async function agentSessionDetail(projectId, agent, sessionId, cursor) {
  return agents.sessionDetail(await rootOf(projectId), agent, sessionId, cursor)
}

/**
 * 超大文字檔的分段索引：專案＋相對路徑 → 索引。每份只有幾 MB，留最近幾份，
 * 切分頁回來不必重掃（重掃 1GB 要好幾秒）。檔案改過（大小或時間不同）就重建。
 * 存的是 Promise：重建到一半又有人要（畫面同時要好幾段），共用同一趟，不會同時掃兩遍。
 * @type {Map<string, { idx: Promise<any>, mtimeMs: number, size: number }>}
 */
const bigIndexes = new Map()
const MAX_BIG_INDEXES = 8

async function bigIndexOf(projectId, relPath) {
  const full = files.resolveExisting(await rootOf(projectId), relPath)
  const stat = await fsp.stat(full)
  const key = `${projectId}\0${full}`
  const cached = bigIndexes.get(key)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    bigIndexes.delete(key)
    bigIndexes.set(key, cached)
    return cached.idx
  }
  // 舊索引交給 index：檔案只是往後長就接著掃
  const idx = (cached ? cached.idx.catch(() => null) : Promise.resolve(null)).then((prev) => bigText.index(full, prev))
  const entry = { idx, mtimeMs: stat.mtimeMs, size: stat.size }
  bigIndexes.delete(key)
  bigIndexes.set(key, entry)
  while (bigIndexes.size > MAX_BIG_INDEXES) bigIndexes.delete(bigIndexes.keys().next().value)
  // 失敗的不留著，下次重來
  idx.catch(() => { if (bigIndexes.get(key) === entry) bigIndexes.delete(key) })
  return idx
}

async function bigOpen(projectId, relPath) {
  const { rows, lines, size, mtimeMs, enc } = await bigIndexOf(projectId, relPath)
  return { rows, lines, size, mtimeMs, encoding: enc.name }
}
const bigRows = async (projectId, relPath, start, count) => bigText.readRows(await bigIndexOf(projectId, relPath), start, count)
const bigLine = async (projectId, relPath, line) => bigText.rowOfLine(await bigIndexOf(projectId, relPath), line)
const bigFind = async (projectId, relPath, query, afterRow, matchCase) => bigText.find(await bigIndexOf(projectId, relPath), query, afterRow, matchCase === true)

module.exports = {
  // 不進 IPC：給 main.js 註冊 `vi-media://` 時換專案根目錄用
  rootOf,
  listProjects,
  addProject,
  addDropped,
  renameProject,
  removeProject,
  reorderProjects,
  listFolders,
  createFolder,
  updateFolder,
  removeFolder,
  reorderFolders,
  saveTabsState,
  getTabsState,
  listDir,
  readFile,
  bigOpen,
  bigRows,
  bigLine,
  bigFind,
  previewHtml,
  convertOffice,
  writeFile,
  getFileMtime,
  createEntry,
  renameEntry,
  moveEntry,
  importDropped,
  dirPath,
  removeEntry,
  searchFiles,
  listFiles,
  listPorts,
  reveal,
  openEntry,
  scriptCommand,
  openExternal,
  gitStatus,
  gitLog,
  gitStage,
  gitUnstage,
  gitStageAll,
  gitDiscard,
  gitCommit,
  gitPush,
  gitPull,
  gitDiff,
  gitFileVersions,
  worktreeList,
  worktreeOverview,
  worktreeFileVersions,
  worktreeAdd,
  worktreeAdopt,
  worktreeCheck,
  worktreeRemove,
  setSetupScript,
  worktreeSetupCommand,
  gitBranches,
  gitCompareBranch,
  gitFileVersionsAgainst,
  gitFileVersionsInCommit,
  watchProject,
  unwatchProject,
  agentSessions,
  agentResume,
  agentSessionDetail
}
