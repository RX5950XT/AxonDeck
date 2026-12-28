/**
 * AxonDeck - 語音輸入的文字處理（純函式，無 electron 依賴，可 `node` 直測）
 *
 * 三件事：
 *   1. 個人字典的套用（ASR 出來先做一次直接取代）
 *   2. 從「ASR 原文 vs LLM 整理後」自動學新詞（詞級 diff 取代區塊）
 *   3. 清理器的 prompt 組裝與輸出清理
 *
 * 學詞刻意保守：只認「兩側都是短詞、都沒有標點」的取代，並且要出現兩次才啟用。
 * 學錯一個詞的代價是之後每一句都被改壞，寧可少學。
 */

const { stripThink } = require('../translate-clean')

/** 字典最多留幾筆（超過丟最少用的） */
const MAX_DICT_ENTRIES = 200
/** prompt 裡最多帶幾筆（帶太多會稀釋指令，也吃 token） */
const PROMPT_DICT_LIMIT = 60
/** 常用詞／熱詞表上限（一整套遊戲角色名就一百多個） */
const MAX_VOCAB_ENTRIES = 400
/** 送給詞表型辨識模型最多幾個詞：實測 180 個以內不影響，255 個時錯字率 1.4%→2.5% */
const MAX_ASR_PHRASES = 180
/** 一筆常用詞的長度上限（允許技術詞與片語如 C++ / useEffect / Next.js） */
const MAX_VOCAB_CHARS = 32
/** 送給 ASR 的 prompt 上限（字元） */
const MAX_ASR_PROMPT_CHARS = 200
/** 一筆字典的來源／目標長度上限（字元） */
const MAX_TERM_CHARS = 16
/**
 * diff 的 token 上限（LCS 是 O(n·m)，長文直接放棄學詞）。
 * 1200 的 dp 表是 1201² 個 uint16 ≈ 2.9MB、140 萬次迴圈，一次口述跑得完；
 * 訂 400 的話講超過三分鐘就再也學不到詞了。
 */
const MAX_DIFF_TOKENS = 1200
/** 學到幾次才真的啟用 */
const PROMOTE_COUNT = 2
/**
 * 超過這個字數就多帶「長段整理原則」（見 `cleanupMode`）：合併重複、理順順序。
 * 改動幅度由 prompt 規定跟原文亂的程度成正比，所以門檻低也不會把通順的句子改寫。
 */
const REWRITE_MIN_CHARS = 20

/**
 * 內建的 AI／開發圈詞彙，只放進整理模型的 prompt（不進使用者的常用詞清單、不進 ASR 的 prompt）。
 * 進 ASR prompt 會讓沒聽到聲音時照抄這串，而且會擠掉使用者自己的熱詞（ASR prompt 只有 200 字）。
 */
const AI_TERMS = Object.freeze([
  'Claude', 'Claude Code', 'Anthropic', 'Opus', 'Sonnet', 'Haiku', 'OpenAI', 'ChatGPT', 'GPT', 'Codex',
  'Gemini', 'Grok', 'DeepSeek', 'Qwen', 'Llama', 'Mistral', 'Kimi', 'Ollama', 'llama.cpp', 'Hugging Face',
  'Cursor', 'Copilot', 'Antigravity', 'LLM', 'MCP', 'RAG', 'agent', 'subagent', 'prompt', 'system prompt',
  'context window', 'token', 'embedding', 'fine-tune', 'LoRA', 'RLHF', 'benchmark', 'Transformer', 'MoE',
  'GPU', 'VRAM', 'CUDA', 'API', 'SDK', 'CLI', 'JSON', 'Markdown', 'GitHub', 'PR', 'commit', 'repo',
  'Whisper', 'TTS', 'ASR', 'vLLM', 'KV cache', 'DPO', 'Colab', 'NVIDIA', 'Stable Diffusion', 'vibe coding', 'skill', 'hook', 'workflow',
  '微調', '推理', '上下文', '提示詞', '幻覺', '量化', '蒸餾', '向量資料庫', '多模態', '權重', '參數', '算力'
])

/** 中文口音下 AI 詞最常被聽成的樣子（只當提示：左邊在句子裡說不通時才換） */
const AI_MISHEARD = Object.freeze([
  ['克勞德', 'Claude'], ['偷坑', 'token'], ['托肯', 'token'], ['普朗普特', 'prompt'],
  ['艾真特', 'agent'], ['傑米奈', 'Gemini'], ['葛洛克', 'Grok'], ['迪普西克', 'DeepSeek'], ['歐拉瑪', 'Ollama'],
  ['寇德克斯', 'Codex'], ['扣派樂', 'Copilot'], ['克瑟', 'Cursor'], ['歐帕斯', 'Opus'], ['桑內特', 'Sonnet'],
  ['派森', 'Python'], ['巴格', 'bug'], ['瑞克特', 'React'], ['吉特哈布', 'GitHub'], ['拉格', 'RAG'],
  ['微條', '微調'], ['推力', '推理'], ['上下問', '上下文'], ['全餐數', '全參數'], ['請球', '請求']
])

/** 膠囊上可選的翻譯語言：`label` 給選單、`name` 給 prompt */
const TRANSLATE_LANGS = Object.freeze({
  en: { label: 'English', name: 'English' },
  ja: { label: '日本語', name: '日本語' },
  ko: { label: '한국어', name: '한국어' },
  'zh-TW': { label: '繁體中文', name: '繁體中文（臺灣用語）' },
  'zh-CN': { label: '简体中文', name: '简体中文' },
  es: { label: 'Español', name: 'Español' },
  fr: { label: 'Français', name: 'Français' },
  de: { label: 'Deutsch', name: 'Deutsch' }
})

/**
 * 詞級切分：英數字連成一串，其餘（含中日韓文字、標點、空白）各自一個 token。
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  return String(text || '').match(/[A-Za-z0-9_'']+|[\s\S]/g) || []
}

/**
 * 可以進字典的詞：只有文字與數字（允許中間有連字號／點／撇號），不含標點與空白。
 * @param {string} term
 * @returns {boolean}
 */
function isLearnableTerm(term) {
  const t = String(term || '').trim()
  if (!t || t.length > MAX_TERM_CHARS) return false
  return /^[\p{L}\p{N}][\p{L}\p{N}·''\-. ]*[\p{L}\p{N}]$|^[\p{L}\p{N}]$/u.test(t)
}

/**
 * 可以放進常用詞（熱詞）清單的詞：支援技術名詞符號（如 C++、C#、.NET、node_modules、Next.js），
 * 但不含換行、逗號或控制字元，避免破壞 prompt 格式。
 * @param {string} term
 * @returns {boolean}
 */
function isVocabularyTerm(term) {
  const t = String(term || '').trim()
  if (!t || t.length > MAX_VOCAB_CHARS) return false
  if (/[\r\n\t,，、;；]/.test(t)) return false
  return /^[\p{L}\p{N}._+@#/\\\-'' ]+$/u.test(t) && /[\p{L}\p{N}]/u.test(t)
}

/**
 * 合併手動常用詞表與個人字典中已啟用的目標詞（去重、維持順序）。
 * @param {string[]} [vocabulary]
 * @param {Array<{ to?: string, active?: boolean, manual?: boolean }>} [dictionary]
 * @returns {string[]}
 */
function collectHotwords(vocabulary = [], dictionary = []) {
  const seen = new Set()
  const out = []
  const push = (raw) => {
    const t = String(raw || '').trim()
    if (!t || !isVocabularyTerm(t)) return
    const key = t.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(t)
  }
  for (const w of Array.isArray(vocabulary) ? vocabulary : []) push(w)
  for (const e of Array.isArray(dictionary) ? dictionary : []) {
    // 自動學到的中文詞不帶：它們是某一句話的修正，塞進 Whisper 提示只會讓它無中生有（實測呼吸聲被聽成「瀏, 王, 瀏」）
    if (e?.active === true && e?.to && (e.manual === true || (e.to.length > 1 && /[A-Za-z]/.test(e.to)))) push(e.to)
  }
  return out.slice(0, MAX_VOCAB_ENTRIES)
}

/**
 * 組裝送給 ASR（本地 Qwen3-ASR system context／雲端 Whisper prompt）的提示字串：
 * 放常用專有名詞與（長錄音時）上一段結尾，讓模型在辨識當下就認得英文術語與專名。
 * @param {string[]} [hotwords]
 * @param {string} [prevText]
 * @returns {string}
 */
function buildAsrPrompt(hotwords = [], prevText = '') {
  const words = []
  let len = 0
  const maxWordChars = prevText ? 120 : MAX_ASR_PROMPT_CHARS
  for (const w of Array.isArray(hotwords) ? hotwords : []) {
    const t = String(w || '').trim()
    if (!t) continue
    const add = (words.length ? 2 : 0) + t.length
    if (len + add > maxWordChars) break
    words.push(t)
    len += add
  }
  const tail = String(prevText || '').trim().slice(-70)
  const parts = []
  if (words.length) parts.push(words.join(', '))
  if (tail) parts.push(tail)
  return parts.join('\n').slice(0, MAX_ASR_PROMPT_CHARS)
}

/**
 * 給「詞表」型辨識模型的詞：使用者的熱詞＋內建 AI 英文詞。詞表只拿來加權，
 * 實測聽到雜訊也不會照抄（跟 Whisper 的 prompt 不同），所以內建詞可以一起帶。
 * @param {string[]} [hotwords]
 * @returns {string[]}
 */
function asrPhrases(hotwords = []) {
  const builtin = AI_TERMS.filter((term) => /[A-Za-z]/.test(term))
  return [...new Set([...hotwords.slice(0, MAX_ASR_PHRASES - builtin.length), ...builtin])]
}

/** ASR 在靜音或環境音裡常見的片尾字卡／幻聽短句（僅對短句套用，避免誤殺正常長句） */
const ASR_HALLUCINATION_RE = /^(?:[（(\[【]?(?:音樂|音乐|掌聲|掌声|笑聲|笑声|靜音|静音|雜音|杂音|空白|無聲|无声|Music|Applause|Laughter|Silence|Blank_Audio|BLANK_AUDIO)[）)\]】]?|謝謝觀看|谢谢观看|感謝觀看|感谢观看|謝謝收看|谢谢收看|感謝收看|感谢收看|請不吝點讚|请不吝点赞|點讚訂閱|点赞订阅|訂閱頻道|订阅频道|字幕由.+|Amara\.org.*|Subtitles?\s*by.*|Thank you for watching\.?|Thanks for watching\.?|Please subscribe\.?|You|Bye\.?)$/iu
const ASR_HALLUCINATION_CONTAINS = /Amara\.org|請不吝點讚|请不吝点赞|點讚訂閱|点赞订阅|打賞支持|打赏支持|明[鏡镜]與點點|優優獨播|优优独播|字幕[由製制]|Subtitles?\s*by/i
const MAX_HALLUCINATION_CHARS = 36

/**
 * 過濾 ASR 幻聽與無實質文字的雜訊輸出（文字層第二道防線）。
 * @param {string} raw
 * @param {string} [prompt]
 * @returns {string}
 */
function cleanAsrOutput(raw, prompt = '') {
  // 先去掉括號包著的純音效標記（如 [Music]、(笑聲)）
  const cleaned = String(raw || '')
    .replace(/[（(\[【]\s*(?:音樂|音乐|掌聲|掌声|笑聲|笑声|靜音|静音|雜音|杂音|空白|無聲|无声|Music|Applause|Laughter|Silence|BLANK_AUDIO)\s*[）)\]】]/giu, '')
    .trim()
  if (!cleaned) return ''
  // 至少要有一個字母或數字（純標點、♪、空白全擋）
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return ''
  // 重複迴圈（如「的的的的的的的的」「啊啊啊啊啊啊啊啊」）
  if (/(.{1,6}?)(?:[，,、。.\s]*\1){7,}/u.test(cleaned)) return ''
  // 常見片尾幻聽（只擋短句，長句可能真的在討論這些詞）
  const bare = cleaned.replace(/[。，,！？!?.…~\s]+$/gu, '').trim()
  if (bare.length <= MAX_HALLUCINATION_CHARS && (ASR_HALLUCINATION_RE.test(bare) || ASR_HALLUCINATION_CONTAINS.test(bare))) {
    return ''
  }
  // 整段直接照抄我們給的 prompt／熱詞（模型沒聽到聲音時的 echo）
  const p = String(prompt || '').trim()
  if (p && bare.length >= 6 && p.toLowerCase().includes(bare.toLowerCase())) {
    return ''
  }
  // 照抄熱詞但順序不同、或只挑幾個念
  const pieces = bare.toLowerCase().split(/[,，、\s]+/).filter(Boolean)
  const given = new Set(p.toLowerCase().split(/[,，、\s]+/).filter(Boolean))
  const foreign = pieces.filter((piece) => !given.has(piece))
  if (pieces.length >= 3 && !foreign.length) return ''
  // 照抄時夾一個聽歪的（「Rewr, P 500, RTX 5060 Ti, Colab」）
  if (pieces.length >= 6 && foreign.length === 1 && !/\p{Script=Han}/u.test(bare)) return ''
  return cleaned
}

/**
 * 整句都是英文（至少三個詞、沒有中文字）：可能真的在講英文，也可能是 Whisper 把含糊的中文
 * 誤判成英文、直接吐出譯文，要再聽一次才知道。一兩個詞多半就是在念專有名詞，不算。
 * @param {string} heard
 * @returns {boolean}
 */
function isAllEnglish(heard) {
  const input = String(heard || '')
  return !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(input)
    && (input.match(/[A-Za-z][A-Za-z'’.-]*/g) || []).length >= 3
}

/**
 * 鎖中文重聽時的提示。一定要有英文：實測沒帶提示時真的英文只保住一半（被硬聽成中文），
 * 帶了英文詞 24 次都原樣保住。
 * @param {string} prompt 第一次聽用的提示
 * @returns {string}
 */
function recheckPrompt(prompt) {
  return /[A-Za-z]{2}/.test(prompt) ? prompt : 'Claude Code, GitHub, API'
}

/** 常見前景程式 → 簡短情境分類（三平台名稱皆納入；只送分類與程式名，不讀視窗標題以保隱私） */
const APP_CONTEXT_RULES = [
  [/^(?:code|visual studio code|cursor|windsurf|zed|idea\w*|intellij.*|pycharm\w*|webstorm\w*|goland\w*|rider\w*|clion\w*|devenv|sublime_text|sublime text|notepad\+\+|antigravity|xcode|android studio|neovim|nvim|vim|emacs)$/i, '程式編輯器／IDE'],
  [/^(?:windowsterminal|wt|powershell|pwsh|cmd|bash|zsh|fish|wezterm|wezterm-gui|alacritty|kitty|iterm2?|terminal|warp|hyper|conemu\w*|mintty|tabby|gnome-terminal(?:-server)?|konsole|xfce4-terminal|tilix|ghostty|foot)$/i, '終端機／命令列'],
  [/^(?:axondeck|voiceink)$/i, '軟體開發工作台（AI 對話／終端機／程式編輯器）'],
  [/^(?:telegram(?:-desktop)?|line|discord|slack|wechat|weixin|whatsapp|teams|ms-teams|microsoft teams|signal|messenger|skype)$/i, '即時通訊聊天'],
  [/^(?:notion|obsidian|logseq|typora|winword|microsoft word|excel|microsoft excel|powerpnt|microsoft powerpoint|onenote|pages|keynote|numbers|notes|libreoffice|soffice(?:\.bin)?)$/i, '文件與筆記'],
  [/^(?:chrome|google chrome|chromium|msedge|microsoft edge|firefox(?:-bin)?|brave(?:-browser)?|arc|opera|vivaldi|safari|zen)$/i, '網頁瀏覽器']
]

/**
 * 把前景程式資訊轉成給整理模型的一句簡短情境提示。
 * @param {{ name?: string, ownWindow?: boolean } | null | undefined} info
 * @returns {string}
 */
function describeAppContext(info) {
  if (!info || typeof info !== 'object') return ''
  if (info.ownWindow) return 'AxonDeck（軟體開發工作台：AI 對話／終端機／程式編輯器）'
  const name = String(info.name || '').trim().replace(/\.exe$/i, '').slice(0, 48)
  if (!name) return ''
  for (const [re, kind] of APP_CONTEXT_RULES) {
    if (re.test(name)) return `${name}（${kind}）`
  }
  return name
}

/** 前景是不是終端機（Linux 的終端機貼上是 Ctrl+Shift+V） @param {{ name?: string, ownWindow?: boolean } | null | undefined} info */
function isTerminalApp(info) {
  return !info?.ownWindow && describeAppContext(info).endsWith('（終端機／命令列）')
}

/** 純拉丁詞（英文縮寫、程式碼識別字）：比對要看詞界，中日韓文字沒有詞界可言 */
const LATIN_TERM = /^[A-Za-z0-9][A-Za-z0-9'\-. ]*$/
/** 詞界：拉丁詞的左右不可以再接字母或數字 */
const LATIN_CHAR = /[A-Za-z0-9]/

/**
 * `from` 在 `text` 的 `at` 位置算不算一次合法命中。
 * 拉丁詞要卡詞界（`cloud` 不可以吃掉 `clouds`），中日韓詞直接命中。
 * @param {string} text
 * @param {string} from
 * @param {number} at
 * @returns {boolean}
 */
function hitsAt(text, from, at) {
  if (!LATIN_TERM.test(from)) return true
  const before = at > 0 ? text[at - 1] : ''
  const after = at + from.length < text.length ? text[at + from.length] : ''
  return !LATIN_CHAR.test(before) && !LATIN_CHAR.test(after)
}

/**
 * 把個人字典套到 ASR 原文上（純字串比對，不進 regex）。
 *
 * **單趟掃描，換過的位置不再參與後續比對**：以前是每一條各跑一次 `split/join`，
 * 字典裡同時有 `A→B` 與 `B→C` 時，A 會被接力改成 C（使用者只交代了兩件事，
 * 卻拿到第三種結果）。長的詞先試，短詞才不會先吃掉長詞的一部分。
 *
 * 拉丁詞另外卡詞界（`AI→人工智慧` 不該把 `MAIL` 改成 `M人工智慧L`），
 * 而且比對時忽略大小寫——ASR 吐出來的英文大小寫本來就不穩定。
 *
 * @param {string} text
 * @param {Array<{ from: string, to: string }>} entries
 * @returns {string}
 */
function applyDictionary(text, entries) {
  const input = String(text || '')
  if (!input) return input
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e.from === 'string' && typeof e.to === 'string' && e.from && e.from !== e.to)
    .sort((a, b) => b.from.length - a.from.length)
  if (!list.length) return input

  const lower = input.toLowerCase()
  let out = ''
  let i = 0
  while (i < input.length) {
    let matched = null
    for (const entry of list) {
      const from = LATIN_TERM.test(entry.from) ? entry.from.toLowerCase() : entry.from
      const hay = LATIN_TERM.test(entry.from) ? lower : input
      if (hay.startsWith(from, i) && hitsAt(input, entry.from, i)) {
        matched = entry
        break
      }
    }
    if (matched) {
      out += matched.to
      i += matched.from.length
    } else {
      out += input[i]
      i++
    }
  }
  return out
}

/**
 * 兩串 token 的 LCS 差異，合併成 keep / replace 區塊。
 * @param {string[]} a
 * @param {string[]} b
 * @returns {Array<{ from: string[], to: string[] }>} 只回取代區塊（純刪除或純插入的 from／to 會是空陣列）
 */
function diffBlocks(a, b) {
  const n = a.length
  const m = b.length
  // dp[i][j] = a[i..] 與 b[j..] 的 LCS 長度
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const blocks = []
  let pending = null
  let i = 0
  let j = 0
  const flush = () => {
    if (pending) blocks.push(pending)
    pending = null
  }
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      flush()
      i++
      j++
      continue
    }
    if (!pending) pending = { from: [], to: [] }
    if (dp[i + 1][j] >= dp[i][j + 1]) pending.from.push(a[i++])
    else pending.to.push(b[j++])
  }
  if (i < n || j < m) {
    if (!pending) pending = { from: [], to: [] }
    while (i < n) pending.from.push(a[i++])
    while (j < m) pending.to.push(b[j++])
  }
  flush()
  return blocks
}

/**
 * 從「ASR 原文 → 整理後文字」學出候選詞對。
 *
 * 只認雙邊都是短詞、都沒有標點的取代；長度差太多（例如刪掉一整句贅詞）不算學詞。
 *
 * `dict` 給了就多擋兩種會讓字典自己打架的學法（兩種都會在每一句上來回改）：
 *   - **反向對**：字典已有 `A→B`，這次卻學到 `B→A`
 *   - **接力對**：這次的 `from` 正好是別條的 `to`（`A→B` 之後再學 `B→C`＝A 被改成 C）
 * 單趟掃描的 `applyDictionary` 擋得住接力的**執行**，但擋不住它被學進來——
 * 學進來就會變成「這一句照 A→B、下一句照 B→C」，看起來像模型隨機。
 *
 * 反向對除了不學，還要**回報**（`demote: true`）：字典先套過了，整理模型看到成品又把它
 * 改回去，代表那一條多半當初就學錯。只是忽略的話，學錯的詞會永遠掛在那裡把每一句改壞，
 * 而使用者根本不知道是字典幹的。
 *
 * @param {string} raw ASR 原文
 * @param {string} cleaned LLM 整理後
 * @param {Array<{ from: string, to: string }>} [dict] 現有字典（含未啟用的）
 * @returns {Array<{ from: string, to: string, demote?: boolean }>}
 */
function learnPairs(raw, cleaned, dict = []) {
  const a = tokenize(raw)
  const b = tokenize(cleaned)
  if (!a.length || !b.length || a.length > MAX_DIFF_TOKENS || b.length > MAX_DIFF_TOKENS) return []

  const existing = (Array.isArray(dict) ? dict : []).filter((e) => e?.from && e?.to)
  const targets = new Set(existing.map((e) => e.to))
  const reverse = new Set(existing.map((e) => `${e.to}\u0000${e.from}`))

  const pairs = []
  for (const block of diffBlocks(a, b)) {
    const from = block.from.join('').trim()
    const to = block.to.join('').trim()
    if (!from || !to || from === to) continue
    if (!isLearnableTerm(from) || !isLearnableTerm(to) || isSingleCharPair(from, to)) continue
    // 字典有 `to → from`，套過之後模型又把它改回去：那一條被推翻了一次
    if (reverse.has(`${from}\u0000${to}`)) {
      pairs.push({ from: to, to: from, demote: true })
      continue
    }
    // 長度差太多多半是「整句改寫」而不是「同一個詞的寫法不同」
    if (Math.abs(from.length - to.length) > Math.min(from.length, to.length) * 2) continue
    if (targets.has(from)) continue
    pairs.push({ from, to })
  }
  return pairs
}

/**
 * 把新學到的詞對併進字典：先累計次數，到門檻才啟用。
 *
 * `demote: true` 的詞對是**反向證據**（字典換過的詞被整理模型改了回去）：扣一次，
 * 扣回門檻以下就停用，扣到零就整條移除。學錯的詞才有機會自己退場——沒有這一條的話，
 * 它會永遠掛在那裡把每一句改壞，而使用者不會知道是字典幹的。
 * **手動加的（`manual`）不扣**：使用者自己打的比模型的意見權威。
 *
 * @param {Array<{ from: string, to: string, count?: number, active?: boolean, manual?: boolean, at?: number }>} dict
 * @param {Array<{ from: string, to: string, demote?: boolean }>} pairs
 * @param {number} now 時間戳（呼叫端給，純函式不自己取時間）
 * @returns {Array<{ from: string, to: string, count: number, active: boolean, manual: boolean, at: number }>}
 */
function mergeLearned(dict, pairs, now) {
  const list = (Array.isArray(dict) ? dict : []).map((e) => ({
    from: String(e?.from || ''),
    to: String(e?.to || ''),
    count: Number.isFinite(e?.count) ? Number(e.count) : 1,
    active: e?.active === true,
    manual: e?.manual === true,
    at: Number.isFinite(e?.at) ? Number(e.at) : now
  })).filter((e) => e.from && e.to && e.from !== e.to)

  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (!pair?.from || !pair?.to || pair.from === pair.to) continue
    const found = list.find((e) => e.from === pair.from)
    if (pair.demote) {
      // 只扣「現在真的是這個寫法」的那一條，而且不動使用者手動加的
      if (found && !found.manual && found.to === pair.to) {
        found.count -= 1
        found.at = now
        if (found.count < PROMOTE_COUNT) found.active = false
      }
      continue
    }
    if (found) {
      // 同一個聽錯的詞後來被改成別的寫法：以最新的為準，次數重新算
      if (found.to !== pair.to) {
        found.to = pair.to
        found.count = 1
        found.active = false
      } else {
        found.count += 1
      }
      found.at = now
      if (found.count >= PROMOTE_COUNT) found.active = true
    } else {
      list.push({ from: pair.from, to: pair.to, count: 1, active: PROMOTE_COUNT <= 1, manual: false, at: now })
    }
  }

  // 被扣到零的整條移除（學錯的詞退場），其餘超過上限先丟「次數少而且久沒用到」的
  const kept = list.filter((e) => e.count > 0)
  kept.sort((a, b) => (b.count - a.count) || (b.at - a.at))
  return kept.slice(0, MAX_DICT_ENTRIES)
}

/**
 * 只有啟用中的詞才會用到
 * @param {Array<{ from: string, to: string, active?: boolean }>} dict
 */
function activeEntries(dict) {
  return (Array.isArray(dict) ? dict : []).filter((e) => e?.active === true && e.from && e.to)
}

/**
 * 單字對單字（或一邊只剩一個字）不能當詞學：`遊→瀏`、`布→簿` 在那一句是對的，
 * 換到「遊戲」「公布」就把話改壞了。手動加的不受限。
 * @param {string} from
 * @param {string} to
 */
function isSingleCharPair(from, to) {
  return from.length < 2 || to.length < 2
}

/**
 * 可以不看上下文直接換的詞：使用者手動加的，或只差大小寫／空格／連字號的同一個詞（`Github→GitHub`）。
 * 其他自動學到的（`案子→按鍵`）兩邊都是正常詞，只能交給整理模型看上下文決定。
 * @param {Array<{ from: string, to: string, active?: boolean, manual?: boolean }>} dict
 */
function directEntries(dict) {
  const bare = (term) => term.toLowerCase().replace(/[\s\-._·]/g, '')
  return activeEntries(dict).filter((e) => e.manual === true || bare(e.from) === bare(e.to))
}

/**
 * 這一段要用哪一種整理法。長度是唯一的判準：一句指令重寫只會變成他沒講過的說法，
 * 講了好幾分鐘的一段話不重新組織就只是一坨補了標點的逐字稿。
 * @param {string} str
 * @returns {'light'|'rewrite'}
 */
function cleanupMode(str) {
  return String(str || '').trim().length >= REWRITE_MIN_CHARS ? 'rewrite' : 'light'
}

/**
 * 清理器的 system prompt。
 *
 * `mode: 'rewrite'`（超過極短句即啟用）多帶合併重複、理順順序的原則，但保留口吻、不改成書面語；
 * 極短指令（`light`）維持一行，不無故膨脹成多行長文。
 *
 * 排版（條列、編號、空行分段）是**兩種模式共用**的第 6 條：使用者要的是貼進輸入框
 * 就已經排好的文字，不是一整行逐字稿；短句那條「維持一行」也寫在同一條裡，
 * 免得模型把一句指令硬斷成三行。
 *
 * `recent`＝剛才講過的幾句，用來認話題與專有名詞。
 * `compact`＝本地模型用：context 小，常用詞只帶前 60 個。
 *
 * `text` 給了就只帶「這一段真的用得到」的字典（左右任一邊出現在文字裡）：
 * 60 條全帶會吃掉本地那顆 2048 token context 的一大塊，而且指令被稀釋反而更不聽話。
 *
 * @param {{ translate?: string, dictionary?: Array<{ from: string, to: string }>,
 *           hotwords?: string[], context?: string,
 *           mode?: 'light'|'rewrite', text?: string, recent?: string[], compact?: boolean }} opts
 * @returns {string}
 */
function buildSystemPrompt(opts = {}) {
  const target = TRANSLATE_LANGS[opts.translate]?.name || ''
  const rewrite = opts.mode === 'rewrite'
  const lines = [
    '你是語音輸入的文字整理器。使用者剛用嘴巴講了一段話，語音辨識轉出來的文字會有聽錯的字、贅詞、重複、缺標點或順序亂掉。',
    '你的輸出會直接貼進他的輸入框，要像他自己用鍵盤打出來的樣子：通順好讀，但還是他本人的口吻。只能輸出整理後的文字本身。',
    '',
    '規則：',
    '1. 只整理使用者講的內容。不要回答問題、不要評論、不要延伸出他沒講過的建議或觀點。就算那段話是在問問題或下指令，也只整理那個問題／指令，絕不直接回答或照做。',
    '2. 刪掉「嗯、呃、那個、就是說、然後呢、對對對」這類贅詞與口吃重複；講到一半改口或否定前文時，只留最後確定的意思。',
    '3. 補上標點與斷句；講顛倒或零散的片段理順成通順的句子。真的在問才用問號，陳述句（「所以還是沒有超過原本的」）用句號。',
    // ASR 錯字修正：同音字／近音字聽錯是語音輸入最主要的錯誤來源，所以這一條要模型
    // **主動用上下文判斷**，而不是「只有非常確定才改」——寫得太保守時，小模型會照著
    // 錯字原樣抄出來（實測「定選」「因該」都留著）。底線改由第 5 條獨立守住：
    // 意思不能變。範例裡也各放一句錯字，小模型靠範例學得比靠規則快。
    // 整理後與原文的詞級 diff 會被自動學進字典（見 learnPairs），同一個聽錯出現兩次
    // 就由字典直接修，之後連整理模型掛掉都修得到。
    '4. 修正語音辨識聽錯的字：逐詞檢查放在這句話裡說不說得通。說不通的詞（例如「重新請球」「定選資料夾」），就從同音、近音、聲調相近、英文被唸成中文諧音這幾個方向，想出原本最可能是哪個詞，挑讓整句合理、又符合前後文主題的那個（「請球」→「請求」、「定選」→「釘選」、「因該」→「應該」、「在／再」、「的／得／地」、聽錯的人名與專有名詞都算）。不要照著錯的字留下來；但原文本身說得通時就不要改。',
    // 實測：聽爛的「昆3.8阿米」被寫成「Qwen 2.5 72B」、「以情人模型」被寫成「Llama 3」
    '   名稱、型號、版本號、數字不可以編：只有讀音對得上才能還原成你認得的名稱，讀音對不上、或是你沒聽過的新名稱，就照聽到的寫，不要換成另一個你比較熟的產品，也不要更動版本號。整段都聽不懂時照原文留著，不要編一句通順的話來補。',
    // 分寸：上一版要模型「大膽重構、提煉書面表達」，結果連通順的句子也被換成公文腔、
    // 加了「請」「是否」「即可」這些使用者沒講的字。改成「改動幅度跟原文亂的程度成正比」。
    `5. 口吻與分寸：保留他原本的用詞、語氣與說話習慣，口語的就維持口語，不要改成公文、客服或報告腔，也不要加「請」「是否」「進行」「予以」「即可」「無需」這類他沒講的正式字眼。原本就通順的句子只修錯字與標點，不要換句話說；只有真的亂掉、重複或顛倒的地方才動。不能加他沒講的事實、條件或結論，也不能漏掉他交代的任何細節。${rewrite ? '' : '短句維持一行，不要擴寫。'}`,
    '6. 排版：真的有多個並列的需求、問題或待辦時，才用「- 」條列，每項一行；有先後順序的步驟用「1. 」編號；換到不同主題時空一行分段。只有一兩件事就用正常句子講完，不要硬拆成條列、不要加標題。條列與分段一律用真正的換行。',
    '7. 中英夾雜與專有名詞：技術名詞、產品名、指令、檔名、程式碼、網址、英文縮寫一律保留英文原樣與標準大小寫（如 GitHub、TypeScript、API、PR），不要翻譯。若辨識結果把明顯的英文詞聽成中文諧音／音譯或拆成怪字（如「派森」→ Python、「巴格」→ bug、「瑞克特」→ React），請依上下文還原回正確英文。中文字與英文／數字之間加一個半形空白（標點旁邊不加）。數字與單位照講的寫。',
    target
      ? `8. 整理完要把整段翻譯成${target}（見最後的翻譯規則）。`
      : '8. 不要翻譯。使用者講什麼語言就輸出什麼語言；中文用繁體與臺灣的用字、標點習慣。',
    '9. 直接輸出整理後的文字。不要加開場白、不要加引號、不要加多餘標題、不要說明你做了什麼。',
    '',
    // 小模型（0.8B～4B）靠範例學得比靠規則快很多，而這一條管線的本地選項就是小模型
    '範例：',
    '輸入：嗯那個 我想說 我們今天 呃 先把那個登入的部分做完 然後再看時間',
    '輸出：我們今天先把登入的部分做完，然後再看時間。',
    '輸入：這個檔案的首頁上面會顯示定選在側邊欄的那些資料夾 你因該看的到',
    '輸出：這個檔案的首頁上面會顯示釘選在側邊欄的那些資料夾，你應該看得到。',
    '輸入：待辦有三個 第一個是修那個登入的 bug 第二個 呃 把設定頁補完 然後第三個是寫測試',
    '輸出：待辦有三個：\n\n- 修登入的 bug\n- 把設定頁補完\n- 寫測試',
    '輸入：幫我看一下這個派森腳本的巴格是不是cache沒清乾淨造成的',
    '輸出：幫我看一下這個 Python 腳本的 bug，是不是 cache 沒清乾淨造成的？',
    '輸入：我想用克勞德扣的跑這個任務 可是偷坑好像快用完了 然後每次都要重新請球很慢',
    '輸出：我想用 Claude Code 跑這個任務，可是 token 好像快用完了，然後每次都要重新請求很慢。'
  ]

  // 長段口述：理順，但改動幅度跟原文亂的程度成正比，不是一律重寫成書面報告。
  if (rewrite) {
    lines.push(
      '',
      '長段口述的整理原則（原文越亂才動越多，通順的部分照原樣留著）：',
      'A. 同一件事前後講了好幾次、或講完又回頭補充，合併到同一處，說一次就好。',
      'B. 邊想邊講、順序跳來跳去時，照讀的人最好懂的順序排；本來就照順序講的不要搬。',
      'C. 措辭盡量沿用他自己的講法，只把含糊到讀不懂的地方講清楚；不要把口語包裝成書面語或專業術語。',
      '',
      '長段範例：',
      '輸入：那個我們今天先講一下進度啊 就是那個登入 登入的部分做完了 然後嗯 註冊還沒 註冊那邊卡在簡訊驗證 對 然後我剛剛想到登入那邊還有一個 記住我 的功能沒做 還有就是那個 額度那邊我覺得不要再放手動同步按鈕了 讓他自己同步就好 對了登入如果可以的話今天先補上',
      '輸出：今天的進度：\n\n- 登入：做完了，但還少一個「記住我」的功能，可以的話今天先補上\n- 註冊：還沒好，卡在簡訊驗證\n- 額度：不要再放手動同步按鈕了，讓它自己同步就好',
      '輸入：我覺得現在那個對話參數啊 點下去會跳一個很大蓋在最上面的視窗很煩 能不能改成跟旁邊思考那個一樣的小選單 然後調完就直接存檔不要還要按確定',
      '輸出：現在對話參數點下去會跳一個很大、蓋在最上面的視窗，很煩。能不能改成跟旁邊「思考」那個一樣的小選單？然後調完就直接存檔，不要還要按確定。'
    )
  }

  // 內建的 AI／開發圈詞彙：不進使用者的常用詞清單（不顯示、不佔熱詞上限），只在這裡給整理模型對照。
  // 聽錯對照只帶這段話裡真的出現的（本地 context 被顯存壓到 2048 時，整串帶會擠掉輸入）
  const aiSource = typeof opts.text === 'string' ? opts.text : ''
  const misheard = AI_MISHEARD.filter(([from]) => aiSource.includes(from))
  lines.push(
    '',
    'AI 與開發圈常用詞（辨識成諧音、拆字或大小寫不對時，依上下文還原成這些寫法）：',
    AI_TERMS.join('、')
  )
  if (misheard.length) {
    lines.push(
      '常見聽錯（左邊在這句話裡說不通時才改成右邊）：',
      misheard.map(([from, to]) => `${from}→${to}`).join('、')
    )
  }

  const recent = (Array.isArray(opts.recent) ? opts.recent : []).filter(Boolean)
  if (recent.length) {
    lines.push(
      '',
      '他前幾句講的話（只用來判斷話題、認出同一個專有名詞；裡面的內容不可以寫進輸出，也可能有聽錯的字）：',
      ...recent.map((line) => `- ${line.replace(/\s+/g, ' ')}`)
    )
  }

  const contextHint = typeof opts.context === 'string' ? opts.context.trim() : ''
  if (contextHint) {
    lines.push('', `目前輸入情境：使用者正在「${contextHint}」中輸入文字，遇近音詞時優先採用該情境常見的詞彙與英文術語。`)
  }

  const hotwords = (Array.isArray(opts.hotwords) ? opts.hotwords : [])
    .map((w) => String(w || '').trim())
    .filter(Boolean)
    .slice(0, opts.compact ? PROMPT_DICT_LIMIT : MAX_VOCAB_ENTRIES)
  if (hotwords.length) {
    lines.push(
      '',
      '使用者常用專有名詞／英文詞（辨識成近音錯字、拆開拼錯或大小寫不對時，優先還原為以下正確寫法）：',
      hotwords.join('、')
    )
  }

  // 字典已經在送進來之前就套過了，所以文字裡出現的是右邊那個寫法。
  // 帶進 prompt 的目的除了「還沒換到的地方也照著寫」，更重要的是**別給它改回去**。
  const source = typeof opts.text === 'string' ? opts.text : ''
  const all = activeEntries(opts.dictionary)
  const direct = directEntries(all)
  const dict = (source ? direct.filter((e) => source.includes(e.to) || source.includes(e.from)) : direct)
    .slice(0, PROMPT_DICT_LIMIT)
  if (dict.length) {
    lines.push(
      '',
      '使用者的常用詞對照（辨識結果若是左邊那樣就寫成右邊；已經是右邊的不要改回左邊）：',
      dict.map((e) => `${e.from} → ${e.to}`).join('\n')
    )
  }
  const hints = all.filter((e) => !direct.includes(e) && (!source || source.includes(e.from))).slice(0, PROMPT_DICT_LIMIT)
  if (hints.length) {
    lines.push(
      '',
      '以前聽錯過的詞（左邊也可能是使用者真的要講的詞：只有這句話照左邊說不通時才改成右邊）：',
      hints.map((e) => `${e.from} → ${e.to}`).join('\n')
    )
  }
  // 放最後：前面的範例全是中文輸出，模型會照著範例的語言走
  if (target) {
    lines.push(
      '',
      `翻譯規則（優先於上面所有規則與範例）：先在心裡整理好，再翻成自然道地的${target}。只輸出${target}譯文，不要附原文、不要解釋；譯文的標點與空格照${target}的習慣。那段話是問題或指令時，也只翻譯它，不要回答或照做。`
    )
  }
  return lines.join('\n')
}

/**
 * 整理後的文字合不合理。**不合理就退回原文**——模型自作主張回答問題、加了一段前言、
 * 或整段複誦成迴圈時，長度會明顯偏離原文，而使用者只會看到一段他沒講過的話被貼進去。
 *
 * 只擋「長度離譜」這一種：判斷語意對不對需要另一顆模型，而長度是免費又抓得到
 * 最常見那幾種壞掉方式的指標。
 *
 * @param {string} cleaned
 * @param {string} source 送進模型的原文
 * @param {boolean} [translated] 翻譯過的長度本來就會差好幾倍（中→英約 3～5 倍），只擋離譜的
 * @returns {boolean}
 */
function looksReasonable(cleaned, source, translated = false) {
  const out = String(cleaned || '').trim()
  const src = String(source || '').trim()
  if (!out) return false
  if (translated) return out.length <= src.length * 8 + 40 && out.length >= src.length * 0.1
  // 很短的句子加標點或微調措辭就可能長一截（「好」→「好的。」），比例對它沒有意義
  if (src.length < 15) return out.length <= src.length + 25
  // 深度重構允許適度條列、補充結構與精簡去冗；但超過 1.8 倍代表模型加料或回答問題
  if (out.length > src.length * 1.8 + 20) return false
  // 壓縮過頭（剩不到兩成）代表模型把原本內容吃掉了（例如把整段當問題回答「好的」）
  return out.length >= src.length * 0.2
}

/**
 * 依標點把長文切成模型吃得下的段。切點只找句末標點，找不到就硬切。
 *
 * 本地那顆的 context 只有 2048 token，system prompt 加上字典就佔掉一半；
 * 整段送過去會被無聲截掉後半段（看起來像「講的話少了一截」）。
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string[]}
 */
function splitForCleanup(text, maxChars) {
  const input = String(text || '').trim()
  const max = Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : 600
  if (!input) return []
  if (input.length <= max) return [input]
  /** @type {string[]} */
  const out = []
  let rest = input
  while (rest.length > max) {
    const head = rest.slice(0, max)
    // 從段尾往回找最後一個句末標點；找不到就整段硬切
    const cut = Math.max(
      head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'),
      head.lastIndexOf('\n'), head.lastIndexOf('. '), head.lastIndexOf('，')
    )
    const at = cut > max * 0.3 ? cut + 1 : max
    out.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) out.push(rest)
  return out.filter(Boolean)
}

/**
 * 模型偶爾會加的開場白。
 * 兩條都要求「後面接標點」才剝——「整理後的文字」本身可能就是使用者講的話，
 * 只比對開頭那幾個字會把正常內容吃掉。
 */
const PREAMBLES = Object.freeze([
  /^(?:好的|當然|沒問題)[，,、：:]\s*/u,
  /^(?:以下是|這是)[^\n：:]{0,14}[：:]\s*/u
])

/**
 * 清理 LLM 輸出：剝 think 區塊、開場白與整段包裹的引號。
 * 清完是空的就回原文——寧可給沒整理過的字，也不要給空白。
 * @param {string} raw
 * @param {string} fallback ASR 原文
 * @returns {string}
 */
function cleanupOutput(raw, fallback) {
  let out = stripThink(String(raw || '')).trim()
  if (!out) return String(fallback || '').trim()
  for (const re of PREAMBLES) {
    // 使用者自己就是這樣開頭的（「好的，那就照這樣做」）不能剝
    const opening = out.match(re)?.[0].replace(/[\s，,、：:]+$/u, '')
    if (opening && String(fallback || '').trim().startsWith(opening)) break
    const stripped = out.replace(re, '').trim()
    // 剝完變空的代表那句開場白就是全部內容，留著比較好
    if (stripped && stripped !== out) {
      out = stripped
      break
    }
  }
  // 整段被引號包起來（單側殘留不處理：那多半是使用者自己講的引言）
  const pairs = [['「', '」'], ['“', '”'], ['"', '"'], ["'", "'"]]
  for (const [open, close] of pairs) {
    if (out.length >= 2 && out.startsWith(open) && out.endsWith(close) && !out.slice(1, -1).includes(close)) {
      out = out.slice(1, -1).trim()
      break
    }
  }
  return out || String(fallback || '').trim()
}

/** 一次最多貼多少字（防呆：ASR 不可能吐這麼多，真的吐了多半是壞掉的迴圈輸出） */
const MAX_INSERT_CHARS = 24000

// ===== 長錄音切段 =====

/**
 * 一段送進 ASR 的秒數。本地 Qwen3-ASR 上限 120 秒、雲端 Whisper 50 秒內最穩；
 * 45 秒切一段既能大幅減少段間硬切英文單字，也能兼顧兩邊逾時。
 */
const SEGMENT_SEC = 45
/** 在段尾往前這個範圍內找最安靜的停頓處下刀，避免切在單字中間 */
const SPLIT_SEARCH_SEC = 8
/** 找切點時的取樣視窗（秒） */
const SPLIT_WINDOW_SEC = 0.15

/**
 * 在 [from, to) 之間找音量最小的位置當切點。
 * @param {Float32Array} samples
 * @param {number} from
 * @param {number} to
 * @param {number} window 視窗長度（樣本數）
 * @returns {number}
 */
function quietestCut(samples, from, to, window) {
  let best = to
  let bestEnergy = Infinity
  for (let start = Math.max(0, from); start + window <= to; start += window) {
    let energy = 0
    for (let i = start; i < start + window; i++) energy += Math.abs(samples[i])
    if (energy < bestEnergy) {
      bestEnergy = energy
      best = start + Math.floor(window / 2)
    }
  }
  return best
}

/**
 * 把一整段錄音切成 ASR 吃得下的小段。短錄音原樣回傳（不複製）。
 *
 * @param {Float32Array} samples
 * @param {number} sampleRate
 * @param {number} [segmentSec]
 * @returns {Float32Array[]}
 */
function splitSamples(samples, sampleRate, segmentSec = SEGMENT_SEC) {
  if (!samples || !samples.length) return []
  const rate = Number(sampleRate) > 0 ? Number(sampleRate) : 16000
  const max = Math.floor(rate * segmentSec)
  if (max <= 0 || samples.length <= max) return [samples]
  const window = Math.max(1, Math.floor(rate * SPLIT_WINDOW_SEC))
  const search = Math.floor(rate * SPLIT_SEARCH_SEC)
  /** @type {Float32Array[]} */
  const out = []
  let start = 0
  while (start < samples.length) {
    const hardEnd = start + max
    if (hardEnd >= samples.length) {
      // slice 而不是 subarray：native ASR 綁定不一定尊重 view 的 byteOffset，
      // 給它一段獨立的緩衝最保險（只有長錄音會走到這裡，複製成本無所謂）
      out.push(samples.slice(start))
      break
    }
    const cut = quietestCut(samples, hardEnd - search, hardEnd, window)
    // 找不到比 start 更後面的切點時退回硬切，否則會原地打轉
    const end = cut > start ? cut : hardEnd
    out.push(samples.slice(start, end))
    start = end
  }
  return out
}

/**
 * 把逐段的辨識結果接回一整句。中文之間不補空白（補了很醜），
 * 拉丁字母交界才補一個。
 * @param {string[]} parts
 * @returns {string}
 */
function joinSegments(parts) {
  let out = ''
  for (const part of parts) {
    const piece = String(part || '').trim()
    if (!piece) continue
    if (!out) {
      out = piece
      continue
    }
    const needSpace = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(piece)
    out += needSpace ? ` ${piece}` : piece
  }
  return out
}

/**
 * 貼上前先過一次：控制字元（換行、Tab、CR 以外）會讓終端機做出奇怪的事。
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeInsertText(raw) {
  const input = typeof raw === 'string' ? raw : ''
  let out = ''
  for (const ch of input) {
    if (ch === '\n' || ch === '\r' || ch === '\t') {
      out += ch
    } else {
      const code = ch.codePointAt(0)
      if (code < 0x20 || code === 0x7f) continue
      out += ch
    }
    if (out.length >= MAX_INSERT_CHARS) break
  }
  return out.slice(0, MAX_INSERT_CHARS)
}

module.exports = {
  sanitizeInsertText,
  MAX_INSERT_CHARS,
  tokenize,
  isLearnableTerm,
  isVocabularyTerm,
  collectHotwords,
  buildAsrPrompt,
  asrPhrases,
  cleanAsrOutput,
  isAllEnglish,
  recheckPrompt,
  describeAppContext,
  isTerminalApp,
  applyDictionary,
  learnPairs,
  mergeLearned,
  isSingleCharPair,
  directEntries,
  cleanupMode,
  buildSystemPrompt,
  cleanupOutput,
  looksReasonable,
  splitForCleanup,
  splitSamples,
  joinSegments,
  TRANSLATE_LANGS,
  MAX_DICT_ENTRIES,
  MAX_VOCAB_ENTRIES,
  PROMOTE_COUNT,
  REWRITE_MIN_CHARS
}
