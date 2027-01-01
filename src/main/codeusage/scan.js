'use strict'

/**
 * JSONL session 記錄的增量掃描（Main Process）。
 *
 * 本機這三家加起來是 **5 GB 等級**（實測：Codex 4.2GB／Claude 543MB／Grok 444MB 都在 90 天內），
 * 每次同步整份重讀不可行。所以：
 *
 * 1. **只看 `sinceMs` 之後修改過的檔案**（呼叫端給 0 ＝全部）。
 * 2. **每個檔案記一個位移游標**，下次只從上次讀到的地方往後讀。JSONL 是附加寫入，
 *    所以位移永遠有效；檔案變小（Grok 的 rewind 會截斷）就整份重讀。
 * 3. **逐行解析交給 Rust `axondeck-probe usage-scan`**（native/axondeck-probe/src/usage.rs）：串流讀、
 *    先用位元組比對擋掉九成的行、多執行緒；這裡只管挑檔、游標與去重。
 *
 * 掃描結果不留原始事件，直接折成「每小時 × 供應商 × 模型」的桶子——原始事件有幾十萬筆，
 * 桶子只有幾千筆，存成 JSON 也才 1～2MB。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const nativeProbe = require('../native-probe')
const { fail } = require('../user-error')

/**
 * 單一檔案的讀取上限。**不能設太小**：讀取是逐行串流、不佔記憶體，而超過上限的檔案
 * 會被整個跳過——本機實測就有一個 50MB 以上的 Claude session，那一整份用量憑空消失
 * 而且畫面上看不出來（使用者回報「統計好像少了」）。這條只是防「資料夾裡混進奇怪的大檔」。
 */
const MAX_FILE_BYTES = 1024 * 1024 * 1024
/** 一次掃描最多處理幾個檔案（防止資料夾異常膨脹時卡住 UI） */
const MAX_FILES = 4000

/** @param {string} file */
function isZst(file) {
  return file.endsWith('.zst')
}

/**
 * 遞迴找檔案。**不跟隨符號連結**（Grok 的 session 目錄實際遇過連結成環）。
 * 非同步：幾千個 session 檔同步 stat 一輪要大半秒（實測），整段期間主程序完全不動，
 * 畫面就像當掉。
 *
 * @param {string} dir
 * @param {(name: string) => boolean} match
 * @param {number} sinceMs 只收這個時間之後修改過的
 * @param {string[]} out
 * @param {number} depth
 * @returns {Promise<void>}
 */
async function collectFiles(dir, match, sinceMs, out, depth = 0) {
  if (depth > 8 || out.length >= MAX_FILES) return
  let entries
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      await collectFiles(full, match, sinceMs, out, depth + 1)
      continue
    }
    if (!entry.isFile() || !match(entry.name)) continue
    let stat
    try {
      stat = await fs.promises.stat(full)
    } catch {
      continue
    }
    if (stat.mtimeMs < sinceMs || stat.size > MAX_FILE_BYTES) continue
    out.push(full)
  }
}

/** 這個來源現在有哪些檔（游標 key）：搬過家、壓縮過的也認得 @param {object} source @returns {Promise<string[]>} */
async function listKeys(source) {
  /** @type {string[]} */
  const files = []
  for (const root of source.roots) await collectFiles(root, source.match, 0, files)
  return files.map((file) => `${source.provider}:${source.keyOf(file)}`)
}

/** 每個檔案一份的跨行狀態（形狀跟 usage.rs 的 `State` 一樣）。`subagents`／`countChildren` 只有 Grok 用。 */
function newState() {
  return { seen: [], model: '', replay: false, isFork: false, sessionStartMs: 0, lastTotalTokens: 0, subagents: [], countChildren: [] }
}

/**
 * 掃一個來源（一個根目錄 ＋ 一種檔名 ＋ 一個解析器）。
 *
 * 跨行狀態（去重集合、目前模型）**每個檔案一份，而且要跟游標一起留著**：
 * 檔案是附加寫入的，下一次只讀新的那一段；如果去重集合重新開始，
 * 那些「同一則訊息的後續串流行」就會被當成新的再算一次。
 *
 * @param {object} source
 * @param {string} source.provider
 * @param {string[]} source.roots
 * @param {(name: string) => boolean} source.match
 * @param {((file: string) => string) | undefined} source.keyOf
 *   這個檔案的**穩定游標 key**。Codex／Grok 的 session 檔會從 `sessions/` 搬進
 *   `archived_sessions/`——游標若認絕對路徑，搬完之後整份檔案會從 0 重讀、
 *   整個 session 的用量算兩次（實測重現）。key 必須跟著檔案走：Codex 與
 *   Claude 用檔名（唯一 UUID），Grok 用上一層資料夾名（session UUID，
 *   檔名一律叫 updates.jsonl 不能用）。省略時退回絕對路徑（相容舊行為）。
 * @param {((file: string) => boolean) | undefined} [source.skipFile] 這份不算（例如已經算進母 session 的子代理）
 * @param {'claude' | 'codex' | 'grok'} source.native 原生解析器名稱
 * @param {Record<string, { offset: number, mtimeMs: number, seen?: string[] }>} cursors 就地更新
 * @param {Iterable<string>} [source.knownIds] 已經算過、但游標已經不在的訊息 id（被刪掉的檔留下的）
 * @param {(event: object, key: string) => void} onEvent 第二個參數是游標 key（哪個檔貢獻的）
 * @param {number} sinceMs
 * @returns {Promise<{ files: number, scannedBytes: number, oldestMtimeMs: number }>}
 */
async function scanSource(source, cursors, onEvent, sinceMs) {
  /** @type {string[]} */
  const files = []
  for (const root of source.roots) {
    await collectFiles(root, source.match, sinceMs, files)
  }

  // 壓縮到一半時 `.jsonl` 跟 `.jsonl.zst` 會同時在：同一個 key 只認還沒壓的那份
  files.sort((a, b) => Number(isZst(a)) - Number(isZst(b)))
  const taken = new Set()

  /** @type {Array<{ file: string, key: string, offset: number, state: object, packed?: number }>} */
  const jobs = []
  // 現存檔案裡最舊的修改時間：工具自己清檔是由舊往新刪，比這更早的那段才可能有檔案已經不在
  let oldestMtimeMs = Infinity
  for (const file of files) {
    const key = source.keyOf ? `${source.provider}:${source.keyOf(file)}` : file
    if (taken.has(key) || source.skipFile?.(file)) continue
    taken.add(key)
    const previous = cursors[key]
    let offset = previous && Number.isFinite(previous.offset)
      ? Math.max(0, Math.floor(previous.offset)) : 0
    let size = 0
    try {
      const stat = fs.statSync(file)
      size = stat.size
      oldestMtimeMs = Math.min(oldestMtimeMs, stat.mtimeMs)
    } catch {
      continue
    }
    if (isZst(file)) {
      // 壓縮檔的游標是解壓後位移，跟檔案大小比沒意義；壓縮檔大小沒變＝讀過了
      if (previous?.packed === size) {
        cursors[key] = { ...previous, path: file }
        continue
      }
      jobs.push({ file, key, offset, packed: size, state: restoreState(newState(), previous) })
      continue
    }
    // 檔案變小＝被截斷（Grok rewind）或換過一份，整份重讀；只留去重 id——
    // 截斷後留下來的那些輪早就算過，清掉 seen 會整段再加一次（id 唯一，換檔也不會誤擋）
    const rewound = size < offset
    if (rewound) offset = 0
    if (size === offset && !rewound) {
      // 穩定 key 可能讓 session 從 sessions/ 搬到 archived_sessions/；即使沒有新位元組，
      // 也要把游標的實際路徑換過去，否則下一次 pruneCursors 會誤刪，之後整份重讀。
      if (previous && typeof previous === 'object') {
        cursors[key] = { ...previous, path: file }
      }
      continue
    }
    jobs.push({ file, key, offset, state: restoreState(newState(), rewound ? { seen: previous?.seen } : previous) })
  }

  // 原生版一次吃整批檔案
  const results = jobs.length ? await runNative(source.native, jobs) : []

  // 別的檔已經算過的訊息不再算：Claude 的 resume／fork 會把舊訊息整段複製進新檔（實測 128 則）。
  // 各檔游標本來就存了自己的 seen，合起來就是全域清單，不必另外存
  const counted = new Set(source.knownIds || [])
  for (const [key, cursor] of Object.entries(cursors)) {
    if (!key.startsWith(`${source.provider}:`) || !Array.isArray(cursor?.seen)) continue
    for (const id of cursor.seen) counted.add(id)
  }
  /** @param {string} key @param {string[]} copied */
  const emitFor = (key, copied) => (event) => {
    if (event.id) {
      if (counted.has(event.id)) return void copied.push(event.id)
      counted.add(event.id)
    }
    onEvent(event, key)
  }

  let scannedBytes = 0
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i]
    const { next, state } = results[i]
    const copied = [...(cursors[job.key]?.copied || [])]
    results[i].events.forEach(emitFor(job.key, copied))
    scannedBytes += Math.max(0, next - job.offset)
    cursors[job.key] = {
      offset: next,
      mtimeMs: Date.now(),
      model: String(state.model || ''),
      replay: state.replay === true,
      isFork: state.isFork === true,
      sessionStartMs: Number(state.sessionStartMs || 0),
      lastTotalTokens: Number(state.lastTotalTokens || 0),
      seen: Array.isArray(state.seen) ? state.seen.filter((id) => typeof id === 'string') : [],
      subagents: Array.isArray(state.subagents) ? state.subagents : [],
      countChildren: Array.isArray(state.countChildren) ? state.countChildren : [],
      packed: job.packed,
      // 這個檔累計貢獻的用量（index.js 維護）；檔案被工具刪掉後靠它把那份留下來
      contrib: cursors[job.key]?.contrib,
      // 這個檔裡、但算在別的檔頭上的訊息 id：這個檔被刪掉時不能說「這些我算過了」
      copied: copied.length ? copied : undefined,
      // 穩定 key 不是路徑，清游標時要另外知道檔案在哪
      path: job.file
    }
  }

  return { files: files.length, scannedBytes, oldestMtimeMs }
}

/**
 * 把上一次的跨行狀態接回來（`previous` 為 null ＝ 整份重讀，從空白開始）。
 *
 * 模型名要跨次留著：Codex 只在 `session_meta`／`turn_context` 寫一次模型，
 * 而增量掃描下一次只讀新附加的那一段——那幾行早就被上一次讀掉了，
 * 不把它接回來，同一個 session 之後的每一筆用量都會變成 `unknown`（實測 7.8 萬筆）。
 * 「還在重播母 thread 的歷史」同理要跨次留著：檔案還在寫的時候可能掃到重播的一半，
 * 下一次不接回來的話，剩下那半份重播就會被當成新用量收進去（而且記成 unknown）。
 * @param {object} state
 * @param {object | null | undefined} previous
 * @returns {object}
 */
function restoreState(state, previous) {
  if (!previous) return state
  if (typeof previous.model === 'string') state.model = previous.model
  if (previous.replay === true) state.replay = true
  if (previous.isFork === true) state.isFork = true
  if (Number.isFinite(previous.sessionStartMs)) state.sessionStartMs = previous.sessionStartMs
  if (Number.isFinite(previous.lastTotalTokens)) state.lastTotalTokens = previous.lastTotalTokens
  if (Array.isArray(previous.seen)) state.seen = previous.seen.filter((id) => typeof id === 'string')
  if (Array.isArray(previous.subagents)) state.subagents = previous.subagents.filter(Array.isArray)
  if (Array.isArray(previous.countChildren)) state.countChildren = previous.countChildren.filter((id) => typeof id === 'string')
  return state
}

/** 掃描會吃滿每一顆核心：降一級優先權，前景的畫面先跑 @param {import('child_process').ChildProcess} child */
function yieldCpu(child) {
  try {
    if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    // 程式已經跑完或系統不准改，照原本的優先權跑
  }
}

/**
 * 用量解析一律交給 `axondeck-probe`（usage.rs／agy.rs）：幾 GB 的 JSON.parse 不在主程序上跑、而且多執行緒
 * （本機 2.8GB 全量約 1.3s）。沒建置丟 USAGE_SCAN_UNAVAILABLE，跑壞或輸出不合 `valid` 丟 USAGE_SCAN_FAILED。
 * @param {string[]} args
 * @param {unknown} input
 * @param {(out: any) => boolean} valid
 * @returns {Promise<any>}
 */
async function runUsageProbe(args, input, valid) {
  const exe = nativeProbe.resolveProbeExe()
  if (!exe) throw fail('USAGE_SCAN_UNAVAILABLE', '找不到用量掃描程式（沒跑 npm run build:probe）')
  let out
  try {
    out = await nativeProbe.runProbeJson(exe, args, input, { onSpawn: yieldCpu })
  } catch (error) {
    console.warn(`[codeusage] 原生掃描失敗：${error && error.message}`)
  }
  if (out === undefined || !valid(out)) throw fail('USAGE_SCAN_FAILED', '用量掃描失敗，請稍後再試')
  return out
}

/**
 * @param {string} parser
 * @param {Array<{ file: string, offset: number, state: object }>} jobs
 * @returns {Promise<Array<{ next: number, state: object, events: object[] }>>}
 */
function runNative(parser, jobs) {
  const input = jobs.map((job) => ({ file: job.file, offset: job.offset, state: job.state }))
  return runUsageProbe(['usage-scan', parser], input, (results) => Array.isArray(results) && results.length === jobs.length &&
    results.every((r) => r && Number.isFinite(r.next) && r.state && typeof r.state === 'object' && Array.isArray(r.events)))
}

/**
 * 清掉已經不存在的檔案的游標，免得 `code-usage.json` 無限長大。
 * 穩定 key（`provider:檔名`）本身不是路徑，檔案位置存在游標的 `path` 欄位；
 * 舊格式（key 就是路徑、沒有 `path` 欄）一併視為過期丟掉。
 * @param {Record<string, object>} cursors
 * @returns {Record<string, object>} 被清掉的游標（呼叫端要把它們的 `contrib` 封存起來）
 */
function pruneCursors(cursors) {
  /** @type {Record<string, object>} */
  const removed = {}
  for (const key of Object.keys(cursors)) {
    const cursor = cursors[key]
    if (!cursor || typeof cursor.path !== 'string' || !fs.existsSync(cursor.path)) {
      removed[key] = cursor
      delete cursors[key]
    }
  }
  return removed
}

module.exports = {
  MAX_FILE_BYTES,
  MAX_FILES,
  scanSource,
  listKeys,
  pruneCursors,
  runUsageProbe
}
