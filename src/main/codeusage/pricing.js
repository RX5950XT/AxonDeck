'use strict'

/**
 * 模型 id 正規化與單價表（Main Process，純函式，可 node 直測）。
 *
 * **為什麼要正規化**：同一顆模型在不同來源的 id 不一樣——Claude Code 記
 * `claude-opus-5`、OpenRouter 記 `anthropic/claude-opus-5`、Grok CLI 記
 * `grok-4.5-build`、有些還帶日期後綴 `-20260101`。不合併的話統計會把同一顆模型
 * 拆成好幾條，金額也各算各的。
 *
 * 單價以 models.dev 自動更新的原廠報價為準（`models-dev.js`），這張內建表是離線時的底。
 * **內建表只放我們真的查證過的**，查不到的一律 `null`（UI 顯示「未設單價」），
 * **不要隨便填一個數字**：那會算出一個看起來很像真的、但完全錯的金額，比空著更糟。
 * Grok 與 OpenCode 的記錄本來就自帶花費，那兩家不靠這張表。
 */

/** 單價的單位：每 100 萬 token 的美金 */
const PER_TOKENS = 1_000_000

/**
 * 正規化規則的版本。**改了 `normalizeModel` 或 `ALIASES` 就要 +1。**
 *
 * 桶子存的是「正規化後」的模型名，所以規則改了之後舊桶子還是掛在舊 key 上，
 * 增量掃描永遠碰不到它們。版本一對不上，`index.js` 的 sync 就自己整份重讀一次
 * ——這是唯一的修復路徑（UI 上沒有「全部重讀」那顆鈕）。單價表本身改動**不必**動這個版本
 * （金額是每次 stats 現算的）。
 *
 * v4：既有的壞桶子只能靠這個版本號自己修——
 * 舊版增量掃描把 Codex 的模型記成 `unknown`（實測 7.8 萬筆算不出錢），那批桶子
 * 還掛在使用者的 code-usage.json 裡。
 *
 * v5：`isJunkModel` 開始擋「一兩個字元的假 id」（實測有代理往 Claude Code 的記錄寫了
 * `model: "m"`），既有的那些桶子要靠這個版本號重讀才會消失。
 *
 * v6：Codex 子代理／fork 的 rollout 開頭會重播母 thread 的整份歷史，舊版把那些
 * 當成新用量收下來（實測 7.8 萬筆假請求，全記成 `unknown`）。桶子已經落盤，
 * 一樣只能靠這個版本號整份重讀才會消失。
 *
 * v7：Grok 的 `costUsdTicks` 在 grok-4.5 及更舊的記錄裡單位是 1e10（不是 1e9），
 * 舊版照 1e9 換算把 4.5 的花費灌水 10 倍。灌水值已經寫進桶子的 `reportedCost`，
 * 只能靠這個版本號整份重讀。
 *
 * v8：修復 Grok 取消事件（Esc / MidTurnAbort，0 token 且無呼叫）被誤記為 unknown
 * 假請求的計算錯誤；過濾全 0 token 幽靈桶；補齊 GPT-5.4、Claude 3.7/3.5、
 * DeepSeek-V4/V3、Kimi K2.6、Qwen 等主流模型公開單價與 `:cloud` 後綴正規化。
 *
 * v9：修復 Codex 兩大天文數字高估 Bug：
 * 1. 子代理／Fork 重播雪崩：過濾母 thread 歷史重播，避免子代理檔案開頭幾萬行母檔
 *    token 被重複計算（本機 292 個 fork 檔灌水 ~$20,895 USD / 32.9 萬假請求）。
 * 2. 重複 emit token_count 與無進展空轉：比對 total_token_usage 累計值，
 *    過濾每輪前後重複 emit 快照與無進展的 heartbeat。
 *
 * v10：增量 JSONL 游標持久化 Claude／Grok 的去重識別，並只推進到完整換行，
 *    讓寫入中的半行不會遺失，也讓舊游標在重掃時清掉。
 *    同一版修正 Grok `costUsdTicks` 的單位：**所有世代都是 1 USD = 1e10**
 *    （CLI 自附的 `docs/user-guide/14-headless-mode.md` 明寫，範例用的就是 4.6），
 *    v7 那條「4.6 是 1e9」是拿實收價去反推單價表推錯的，會把 4.6 灌水 10 倍。
 */
// v11：Haiku 5.5 依逐請求輸入長度分桶，舊桶需要重掃才能分開兩級單價。
// v12：AGY 的輸入扣掉快取讀取（promptTokenCount 本來就含快取），舊桶重算。
// v13：Grok 的 `-build` 端點別名一律收回本體（4.7 起不必逐顆加別名），舊桶重新歸到本體。
// v14：Codex 讀得到 `.jsonl.zst`；以前讀過、後來被壓縮的 session 游標已被清掉，不重掃會算兩次。
//      同一版跳過 Grok 子代理自己的 session（母 session 已含），舊桶子裡算兩次的要重算。
// v15：AGY 的 Claude 5.5 帶檔位後綴（`claude-opus-5-5-high`），剝掉才對得到單價。
// v16：讀 Antigravity CLI 本機對話，它的實驗分流模型名收回本體。
// v17：Gemini 4 的 `-xhigh`／`-tiered-high`／`-sonar` 檔位收回本體（Neon、Hydrogen），舊桶重算。
// v18：Claude Code 經 AGY 反代的請求不再從反代日誌算第二次。
const RULES_VERSION = 18

/**
 * @typedef {object} Price
 * @property {number} input
 * @property {number} output
 * @property {number} [cacheWrite] 5 分鐘快取寫入；省略時用 input × 1.25（Anthropic 的公開規則）
 * @property {number} [cacheWrite1h] 1 小時快取寫入；省略時用 cacheWrite × 1.6（＝input × 2）
 * @property {number} [cacheRead] 快取讀取；省略時用 input × 0.1
 * @property {Price & { threshold: number }} [longContext] 超過輸入門檻時的單價
 */

/**
 * 內建單價（USD / 1M tokens）。`null`＝我們沒有查證過的公開報價，等使用者自己填。
 *
 * **快取價要寫出來**：Claude Code 這種長對話有九成以上的 token 走快取
 * （實測本機記錄：cache read 是一般 input 的數百倍），只填 input／output 的話
 * 金額會整個算錯。Anthropic 的規則是 read = input × 0.1、5m write = input × 1.25、
 * **1h write = input × 2**——本機記錄實測寫的幾乎都是 1h，用 5m 價算會低估三成多。
 * @type {Record<string, Price | null>}
 */
const BUILTIN_PRICES = {
  // Anthropic 官方公開報價（2026-09 查證；Fable 5.1／5.2 與 Sonnet 5.5 快取讀 2026-12-07 對過 models.dev）
  'claude-fable-5.2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16 },
  'claude-fable-5.1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5, cacheWrite1h: 20 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, cacheWrite1h: 20 },
  // Opus 5.5（2026-09 上線）：$4／$20、快取讀 $0.20；寫入照 Anthropic 規則 5m ×1.25、1h ×2
  'claude-opus-5.5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  'claude-opus-4.8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  'claude-opus-4.7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  'claude-opus-4.6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10 },
  // Sonnet 5.5（2026-10 查證）：與 Sonnet 5 同價
  'claude-sonnet-5.5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 4 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, cacheWrite1h: 4 },
  'claude-sonnet-4.6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  'claude-sonnet-4.5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview（2026-10-11 查證）
  'claude-haiku-5.5': {
    input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2,
    longContext: { threshold: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625, cacheWrite1h: 1 }
  },
  'claude-haiku-4.5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2 },
  'claude-3.7-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  'claude-3.5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  'claude-3.5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, cacheWrite1h: 1.6 },
  'claude-3-opus': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, cacheWrite1h: 30 },
  // OpenAI（developers.openai.com/api/docs/pricing，2026-09-06 查證；cacheRead 是官方的 cached input）。
  // **gpt-5.6 那一代起有「cache writes」這一格了**（＝input × 1.25），舊的「OpenAI 自動快取
  // 一律不收寫入費」只對 5.5 及更舊成立；照舊寫 0 會少算（Codex 的 rollout 沒有
  // `cache_write_input_tokens`，所以那條路看不出來，但經 Claude Code／閘道打的同一顆會）。
  // OpenAI **沒有** 5m／1h 兩檔，所以 cacheWrite1h 寫成跟 cacheWrite 一樣的價
  // （留 0 等於說「1 小時快取寫入免費」，空著又會被 costOf 推成 1.6 倍）。
  // gpt-6 系列（2026-09-23 查證，標準長度；長上下文另有加價，這張表只收一檔）
  // gpt-6.1-sol（2026-10-06 查證）：cached input 比 gpt-6-sol 便宜一半
  // 2026-12-07 對過 models.dev：gpt-6.2 系列、6.1-terra 新增；5.6-sol 漲到 $5／$30
  'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 2.5 },
  'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, cacheWrite1h: 10 },
  'gpt-6.1-terra': { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25, cacheWrite1h: 1.25 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 2.5 },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, cacheWrite1h: 2.5 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.125 },
  'gpt-6-astra': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, cacheWrite1h: 12.5 },
  'gpt-5.6-sol': { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 6.25 },
  'gpt-5.6-terra': { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5, cacheWrite1h: 2.5 },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25, cacheWrite1h: 0.25 },
  // 5.5 及更舊官方表上沒有 cache writes 那一格 → 0 是「不收費」不是「沒填」
  'gpt-5.5': { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0, cacheWrite1h: 0 },
  'gpt-5.4': { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0, cacheWrite1h: 0 },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0, cacheWrite1h: 0 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0, cacheWrite1h: 0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0, cacheWrite1h: 0 },
  'o1': { input: 15, output: 60, cacheRead: 7.5, cacheWrite: 0, cacheWrite1h: 0 },
  'o1-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0, cacheWrite1h: 0 },
  'o3-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0, cacheWrite1h: 0 },
  // xAI（Grok CLI 的記錄自帶花費，這裡只給沒帶的那些路徑用）。同樣是自動快取，無寫入費
  'grok-4.7': { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0, cacheWrite1h: 0 },
  'grok-4.6': { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0, cacheWrite1h: 0 },
  'grok-4.5': { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0, cacheWrite1h: 0 },
  'grok-4.3': { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0, cacheWrite1h: 0 },
  // Google（ai.google.dev/gemini-api/docs/pricing，2026-09 查證；
  // 3.8／3.7／3.6 Flash 現在是 introductory 價，2027-01-01 起翻倍）。
  // 顯式快取是按「存多久」收錢、不是按寫入 token，所以這裡的寫入價是 0
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0, cacheWrite1h: 0 },
  'gemini-3.7-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0, cacheWrite1h: 0 },
  'gemini-3.6-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0, cacheWrite1h: 0 },
  'gemini-3.5-flash': { input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 0, cacheWrite1h: 0 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0, cacheWrite1h: 0 },
  'gemini-3.1-pro': { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0, cacheWrite1h: 0 },
  // 限時價 2026-11-30 結束，12-01 起 $4／$20（Carbon 同價）
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0, cacheWrite1h: 0 },
  'gemini-4-argon': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0, cacheWrite1h: 0 },
  // 2026-11-19 查證（Hydrogen 11-12 上市、Neon 11-19 上市；目前只有第三方轉述官方價目表）：
  // 1M context 內不分段、thinking 算輸出、只有隱式快取（讀取打 95 折→0.05 倍）
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0, cacheWrite1h: 0 },
  // models.dev 的原廠名稱是 `gemini-helium`（2026-12-18 上市），Antigravity 記成 `gemini-4-helium`
  'gemini-4-helium': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0, cacheWrite1h: 0 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0, cacheWrite1h: 0 },
  // Z.ai（docs.z.ai/guides/overview/pricing，2026-09 查證）。快取只收讀取（cached input），
  // 寫入不另外計費 → 0 不是「沒填」。經 Claude Code 打的話 id 是 `z-ai/glm-5.3`，前綴會被剝掉
  'glm-5.4': { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0, cacheWrite1h: 0 },
  'glm-5.3': { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0, cacheWrite1h: 0 },
  'glm-5.3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0, cacheWrite1h: 0 },
  // DeepSeek 官方報價（api-docs.deepseek.com；V4 兩顆 2026-12-07 對過 models.dev）
  'deepseek-v4-pro': { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0, cacheWrite1h: 0 },
  'deepseek-v4-flash': { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0, cacheWrite1h: 0 },
  'deepseek-chat': { input: 0.14, output: 0.28, cacheRead: 0.014, cacheWrite: 0, cacheWrite1h: 0 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0, cacheWrite1h: 0 },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0, cacheWrite1h: 0 },
  // Moonshot / Kimi 官方公開報價（platform.kimi.ai/docs/pricing/chat，2026-09 查證）。
  // K3 的 5 分鐘快取寫入＝input（不是 Anthropic 的 ×1.25），1 小時＝input × 2；
  // 不寫死的話 costOf 會用 Anthropic 規則把 5m 寫入灌成 $3.75。
  'kimi-k3': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, cacheWrite1h: 6 },
  'kimi-k3.1-pro': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2, cacheWrite1h: 4 },
  'kimi-k2.6': { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0, cacheWrite1h: 0 },
  // 阿里雲通義千問 Qwen 官方公開報價
  'qwen-2.5-coder-32b': { input: 0.2, output: 0.6, cacheRead: 0.02, cacheWrite: 0, cacheWrite1h: 0 },
  'qwen-2.5-72b': { input: 0.35, output: 1.2, cacheRead: 0.035, cacheWrite: 0, cacheWrite1h: 0 },
  'qwen-max': { input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0, cacheWrite1h: 0 },
  'qwen-plus': { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0, cacheWrite1h: 0 },
  'qwen-turbo': { input: 0.042, output: 0.112, cacheRead: 0.01, cacheWrite: 0, cacheWrite1h: 0 },
  // Antigravity 的 `gemini-pro-agent` 就是 Gemini 3.1 Pro 的 agent 檔位，
  // 沒有另外的公開報價 → 直接套 3.1 Pro 的價
  'gemini-pro-agent': { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0, cacheWrite1h: 0 }
}

/**
 * 正規化後仍然對不上、但實際是同一顆的別名。
 * key 是正規化結果，value 是要合併過去的正規化結果。
 * @type {Record<string, string>}
 */
const ALIASES = {
  // Grok CLI 記的是端點別名，不是模型本身
  'grok-4.5-build': 'grok-4.5',
  'grok-4.6-build': 'grok-4.6',
  // Codex 反代的模型名
  'gpt-5.6-sol-high': 'gpt-5.6-sol',
  'gpt-5.6-sol-low': 'gpt-5.6-sol',
  // Antigravity CLI 的實驗分流名：跟本體共用同一個模型編號（實測），價錢一樣
  'gemini-3-flash-a': 'gemini-3-flash',
  'gemini-3-flash-d': 'gemini-3-flash',
  'gemini-3.6-flash-exp-a': 'gemini-3.6-flash',
  'gemini-3.7-flash-exp-b': 'gemini-3.7-flash',
  'gemini-3.8-flash-n': 'gemini-3.8-flash',
  'gemini-4-argon-trial': 'gemini-4-argon',
  // DeepSeek 別名
  'deepseek-v3': 'deepseek-chat',
  'deepseek-v3.2': 'deepseek-chat'
}

/**
 * 把各來源的模型 id 收斂成同一個 key。
 *
 * 步驟：小寫 → 去掉供應商前綴（`anthropic/`、`xai/`）→ 去掉日期後綴（`-20260101`）
 * → 去掉 `-latest`／`-preview` → 查別名表。
 *
 * @param {unknown} raw
 * @returns {string} 正規化後的 id；空輸入回 `'unknown'`
 */
function normalizeModel(raw) {
  if (typeof raw !== 'string') return 'unknown'
  let id = raw.trim().toLowerCase()
  if (!id) return 'unknown'
  // 供應商前綴：`anthropic/claude-opus-5`、`openai/gpt-5.6-sol`
  const slash = id.lastIndexOf('/')
  // 切完再 trim 一次：`anthropic/ claude-opus-5` 留下的前導空格會對不到單價
  if (slash >= 0) id = id.slice(slash + 1).trim()
  // 日期後綴：`claude-opus-5-20260101`
  id = id.replace(/-\d{8}$/, '')
  // 通道與標籤後綴（如 :cloud / :latest）
  id = id.replace(/:(cloud|latest|free)$/, '')
  id = id.replace(/-(latest|preview|beta)$/, '')
  // 思考檔位是同一顆模型的不同設定（`claude-opus-4-6-thinking`、`gemini-3.7-flash-high`），
  // 價錢一樣，要合起來算。**`lite` 不在這裡**：Flash-Lite 是另一顆模型，
  // 價格只有 Flash 的三分之一，剝掉就會把它算成貴的那顆（實測 732 筆全被算錯）
  id = id.replace(/-thinking$/, '')
  // Grok CLI 記的是端點別名（`grok-4.7-build`），價錢跟本體一樣
  if (id.startsWith('grok')) id = id.replace(/-build$/, '')
  // Gemini 4 多了 `-xhigh`、`-tiered-high`／`-tiered-xhigh`（自動分級）與 `-sonar`（實驗分流），都是同一顆
  if (id.startsWith('gemini')) id = id.replace(/-(?:(?:tiered-)?(?:extra-low|low|medium|x?high)|tiered|sonar)$/, '')
  if (id.startsWith('claude')) id = id.replace(/-(low|medium|high)$/, '')
  // 「大版本-小版本」寫法收斂成小數點：Claude Code 實際寫的是 `claude-haiku-4-5`、`claude-3-7-sonnet`，
  // 但公開報價與別的來源都寫 `claude-haiku-4.5`、`claude-3.7-sonnet`，不轉的話這顆永遠對不到單價
  id = id.replace(/-(\d+)-(\d+)-/g, '-$1.$2-')
  id = id.replace(/-(\d+)-(\d+)$/, '-$1.$2')
  // 只認自己的 key：`constructor`、`__proto__` 這類名字會摸到 Object 原型，回傳函式／物件而不是字串
  return (Object.hasOwn(ALIASES, id) ? ALIASES[id] : id) || 'unknown'
}

/**
 * 這個 id 根本不是模型名嗎。
 *
 * 實測有代理往 Claude Code 的記錄寫了 `model: "m"`（2 次請求、4 個 token），
 * 它會永遠掛在「未設單價」那一列上，而使用者根本填不了單價——沒有這顆模型。
 *
 * **判準是「不是模型名」，不是「我不認得」**：真實的模型 id 沒有一兩個字元的，
 * 而 `unknown`（真的有用量、只是讀不到是哪顆）要留著，丟掉等於少算。
 *
 * @param {string} model 已正規化的 id
 * @returns {boolean}
 */
function isJunkModel(model) {
  // 例外：內建表認得的短名（`o1`）是真模型
  return /^[a-z0-9]{1,2}$/.test(String(model || '')) && !Object.hasOwn(BUILTIN_PRICES, model)
}

/**
 * 取單價：models.dev 自動更新的原廠報價優先，其次內建表，最後是舊版手填的單價
 * （單價設定已拿掉，只用來補兩邊都沒有的模型）。
 * @param {string} model 已正規化的 id
 * @param {Record<string, Price>} [custom] 舊版手填的單價
 * @returns {Price | null}
 */
function priceFor(model, custom = {}) {
  const live = livePrice(model)
  if (live) return live
  if (Object.hasOwn(BUILTIN_PRICES, model)) return BUILTIN_PRICES[model]
  const own = custom && Object.hasOwn(custom, model) && custom[model]
  return own && Number.isFinite(own.input) && Number.isFinite(own.output) ? own : null
}

/** 第一順位：`models-dev.js` 的原廠公開報價（main 啟動後才接上；測試與離線時是空的） */
let livePrice = () => null

/** @param {(model: string) => Price | null} fn */
function setLivePrice(fn) {
  livePrice = typeof fn === 'function' ? fn : () => null
}

/**
 * 算一筆用量的錢。**沒有單價就回 null，不回 0**——0 會被當成「免費」加進總額，
 * 使用者看到的總花費就會少一截而且完全看不出來。
 *
 * @param {{ input: number, output: number, cacheRead?: number, cacheWrite?: number,
 *           cacheWrite1h?: number, longContext?: boolean }} usage
 * @param {Price | null} price
 * @returns {number | null}
 */
function costOf(usage, price) {
  const parts = costParts(usage, price)
  if (!parts) return null
  return parts.input + parts.output + parts.cacheRead + parts.cacheWrite
}

/**
 * 把一筆用量拆成輸入／輸出／快取讀／快取寫四格錢。
 *
 * Claude Code 長對話的用量可能以快取讀取為主，
 * 只給一個總額會讓人以為「Opus 單價算錯了」。沒有單價回 null。
 *
 * @param {{ input?: number, output?: number, cacheRead?: number, cacheWrite?: number,
 *           cacheWrite1h?: number, longContext?: boolean }} usage
 * @param {Price | null} price
 * @returns {{ input: number, output: number, cacheRead: number, cacheWrite: number } | null}
 */
function costParts(usage, price) {
  if (!price) return null
  if (usage?.longContext === true && price.longContext) price = price.longContext
  const cacheWrite = Number.isFinite(price.cacheWrite) ? price.cacheWrite : price.input * 1.25
  // 1h 快取是 5m 的 1.6 倍（input × 2 ÷ input × 1.25）。使用者只填得起一格 5m 價時用它推
  const cacheWrite1h = Number.isFinite(price.cacheWrite1h) ? price.cacheWrite1h : cacheWrite * 1.6
  const cacheRead = Number.isFinite(price.cacheRead) ? price.cacheRead : price.input * 0.1
  const u = usage || {}
  return {
    input: (u.input || 0) * price.input / PER_TOKENS,
    output: (u.output || 0) * price.output / PER_TOKENS,
    cacheRead: (u.cacheRead || 0) * cacheRead / PER_TOKENS,
    cacheWrite: ((u.cacheWrite || 0) * cacheWrite + (u.cacheWrite1h || 0) * cacheWrite1h) / PER_TOKENS
  }
}

/**
 * 使用者自訂單價的正規化（來自 IPC，一律不可信）。
 * @param {unknown} raw
 * @returns {Record<string, Price>}
 */
function sanitizeCustomPrices(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  /** @type {Record<string, Price>} */
  const out = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 200) break
    const model = normalizeModel(key)
    // `__proto__` 當 key 指定下去會換掉 out 的原型，不是新增一筆
    if (model === 'unknown' || model === '__proto__' || !value || typeof value !== 'object') continue
    const num = (field) => {
      const n = Number(value[field])
      return Number.isFinite(n) && n >= 0 && n <= 10000 ? n : undefined
    }
    const input = num('input')
    const output = num('output')
    if (input === undefined || output === undefined) continue
    /** @type {Price} */
    const price = { input, output }
    const cacheWrite = num('cacheWrite')
    const cacheWrite1h = num('cacheWrite1h')
    const cacheRead = num('cacheRead')
    if (cacheWrite !== undefined) price.cacheWrite = cacheWrite
    if (cacheWrite1h !== undefined) price.cacheWrite1h = cacheWrite1h
    if (cacheRead !== undefined) price.cacheRead = cacheRead
    out[model] = price
    count++
  }
  return out
}

/**
 * 存在檔案裡的規則版本跟現在的對不上嗎（對不上就要整份重讀）。
 * @param {unknown} storedVersion
 * @returns {boolean}
 */
function needsFullRescan(storedVersion) {
  return Number(storedVersion) !== RULES_VERSION
}

module.exports = {
  RULES_VERSION,
  needsFullRescan,
  normalizeModel,
  isJunkModel,
  priceFor,
  setLivePrice,
  costOf,
  costParts,
  sanitizeCustomPrices
}
