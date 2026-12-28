/**
 * AxonDeck - 語音輸入服務（Main Process）
 *
 * 一條管線：右 Alt → renderer 錄音 → ASR → 個人字典 → LLM 整理 → 插入游標處 → 存紀錄。
 *
 * 分工的理由：
 *   - 錄音留在 renderer（既有的 16k PCM 路徑已經在那裡，而且視窗藏起來時也照樣跑）
 *   - 其餘全部在 main：ASR 模型、供應商金鑰、剪貼簿與模擬按鍵都不該讓 renderer 碰
 *
 * 失敗策略：LLM 整理是加分項，掛掉就退回「套過字典的 ASR 原文」照樣插入。
 * 使用者講的話不能因為清理模型連不上就整段消失。
 */

const hotkey = require('./hotkey')
const insert = require('./insert')
const store = require('./store')
const text = require('./text')
const audio = require('./audio')
const { normalizeSamples, isTransientCloudAsrError, readConfig } = require('../cloud-asr')
const models = require('../models')
const modelScope = require('../model-scope')

/** 雲端整理的逾時（口述通常 1～3 秒回來，這只是防它卡住） */
const CLOUD_TIMEOUT_MS = 20000
/** 長錄音（幾千字）的整理逾時 */
const CLOUD_TIMEOUT_LONG_MS = 120000
/**
 * 雲端等這麼久還沒回就再送一份，用先回來的那份。同一句話實測 0.6～14 秒都有，
 * 慢的是上游偶發卡住、不是模型在算。長的本來就算得久，整理按字數、辨識按音訊長度加。
 */
const HEDGE_LLM_MS = 1500
const HEDGE_LLM_PER_CHAR_MS = 5
const HEDGE_ASR_MS = 1800
/** 雲端辨識瞬斷時隔多久再試一次 */
const ASR_RETRY_MS = 1000
const HEDGE_ASR_PER_AUDIO_SEC_MS = 60
const HEDGE_MAX_TRIES = 3
/**
 * 送進整理模型的字數上限（超過就不整理，直接用原文）。
 * 雲端 20 分鐘的口述也吃得下；本地那顆的上限是「切完幾段」而不是「一段多長」，
 * 見 `LOCAL_CHUNK_CHARS`。
 */
const MAX_CLEANUP_CHARS_LOCAL = 6000
const MAX_CLEANUP_CHARS_CLOUD = 12000
/**
 * 本地整理一次送多少字。**那顆的 context 只有 2048 token**，system prompt 加上
 * 字典就先吃掉一半，輸入與輸出還要一起放進去——整段送過去會被無聲截掉後半段
 * （症狀是「講的話少了一截」，而且沒有任何錯誤訊息）。
 */
const LOCAL_CHUNK_CHARS = 500
/** 本地一次最多切幾段（再多就是使用者講了 20 分鐘，逐段跑會等太久） */
const LOCAL_MAX_CHUNKS = 12

/**
 * 關掉思考的寫法，前面的不收就換下一個：`none` 真的不想；強制思考的模型會回 400，降到最低；
 * 再不收（舊端點不認得這個參數）就不帶。只藏起來的 `exclude` 沒有用，模型照樣想、照樣慢。
 */
const THINK_OFF = Object.freeze([{ reasoning_effort: 'none' }, { reasoning_effort: 'minimal' }, {}])
/** 每個「端點＋模型」收哪一種，記著就不用每次先撞一次 400 @type {Map<string, number>} */
const thinkOffIndex = new Map()

/** 剛才講過的話帶幾句、多久以內、一句最多幾個字 */
const RECENT_LIMIT = 3
const RECENT_MS = 10 * 60 * 1000
const RECENT_CHARS = 200

/** @type {{ get: (k: string, d?: unknown) => unknown } | null} */
let storeRef = null
/** @type {((payload: object) => void) | null} */
let emit = null
/** @type {((req: object) => Promise<string>) | null} */
let transcribeFn = null
/**
 * 插入文字的實作。測試一定要換掉：真的送 Ctrl+V 會貼進當下的前景視窗
 * （跑測試時那多半是使用者自己的編輯器）。
 * @type {((text: string) => Promise<{ ok: boolean, error?: string }>) | null}
 */
let insertFn = null
/** @type {(() => { name?: string, path?: string, ownWindow?: boolean } | null) | null} */
let getContextFn = null
/** 一次只跑一條管線：講話期間再按一次不該疊第二條 */
let busy = false
/** 熱鍵掛不上時等多久再試一次 */
const HOOK_RETRY_MS = 5000
const MAC_ACCESS_NOTE = '還差一步：到「系統設定 › 隱私權與安全性 › 輔助使用」打開 AxonDeck，打開後幾秒內就能用。'
/** 上一次掛熱鍵失敗的代碼；空字串＝沒失敗 */
let hotkeyError = ''
const needsMacAccess = (code) => code === 'MAC_ACCESSIBILITY_REQUIRED'
/** @type {NodeJS.Timeout | null} */
let retryTimer = null

/**
 * @param {object} s
 */
function setStore(s) {
  storeRef = /** @type {{ get: (k: string, d?: unknown) => unknown }} */ (s)
}

/**
 * @param {{ emit?: (payload: object) => void, transcribe?: (req: object) => Promise<string>,
 *           insert?: (text: string) => Promise<{ ok: boolean, error?: string }>,
 *           getContext?: () => { name?: string, path?: string, ownWindow?: boolean } | null }} deps
 */
function configure(deps = {}) {
  if (typeof deps.emit === 'function') emit = deps.emit
  if (typeof deps.transcribe === 'function') transcribeFn = deps.transcribe
  if (typeof deps.insert === 'function') insertFn = deps.insert
  if (typeof deps.getContext === 'function') getContextFn = deps.getContext
}

function send(type, data) {
  if (emit) emit({ type, data: data || {} })
}

/**
 * 要翻譯成哪個語言；空字串＝不翻譯。
 * @returns {string}
 */
function currentTranslate() {
  const raw = String(storeRef?.get('dictationTranslate', '') || '')
  return Object.hasOwn(text.TRANSLATE_LANGS, raw) ? raw : ''
}

/**
 * 膠囊上的翻譯選單。翻譯靠整理模型做，沒選整理模型就不能選。
 * @returns {{ lang: string, ready: boolean, options: Array<{ value: string, label: string }> }}
 */
function translateMenu() {
  return {
    lang: currentTranslate(),
    ready: currentCleaner().mode !== 'off',
    options: [
      { value: '', label: '不翻譯' },
      ...Object.entries(text.TRANSLATE_LANGS).map(([value, { label }]) => ({ value, label }))
    ]
  }
}

/**
 * 整理用的模型（`dictationLlm`）。解析與另外兩頁共用 `model-scope`，
 * 不在這裡再寫一份 `local:`／`cloud:` 的字串拆解。
 * @returns {ReturnType<typeof modelScope.readLlm>}
 */
function currentCleaner() {
  return modelScope.readLlm(storeRef, 'dictation')
}

/**
 * 熱鍵事件轉給 renderer（真正的錄音在那一側）
 * @param {'start'|'stop'|'cancel'} action
 */
function onHotkey(action) {
  if (action === 'start' && busy) {
    // 上一段還在轉錄／整理：不接新的，也不要讓狀態機以為正在錄
    hotkey.reset()
    send('busy', {})
    return
  }
  const problem = action === 'start' ? asrProblem() : null
  if (problem) {
    hotkey.reset()
    send('problem', { message: problem.message })
    return
  }
  send(action, {})
}

/**
 * 語音模型現在能不能用。沒檢查就開始錄的話，使用者要講完整段才知道不行，講的話也沒了。
 * @returns {{ message: string, page: 'hfmodels' | 'settings' } | null} page＝去哪一頁處理；可以用回 null
 */
function asrProblem() {
  const asr = modelScope.readAsr(storeRef, 'dictation')
  if (asr.engine === 'local') {
    return models.isDownloaded(asr.modelKey) ? null : { message: '語音模型還沒下載，請到 Local SI 的推薦下載', page: 'hfmodels' }
  }
  const { apiUrl, apiKey } = readConfig(storeRef, 'dictation')
  return apiUrl && apiKey ? null : { message: '雲端語音轉文字還沒設好，請到設定補上網址與 API Key', page: 'settings' }
}

/** 這次錄音是手勢開始的 */
let talking = false

/**
 * 打電話手勢：比著就錄、收掉就停。沒開右 Alt 也能用；開著的話跟它共用狀態，Esc 與再按一下右 Alt 都停得下來。
 * @param {'start'|'stop'|'cancel'} action
 * @returns {string} 不能錄的原因；沒問題是空字串
 */
function talk(action) {
  if (action === 'start') {
    // 右 Alt 已經在錄：收掉手勢時也不能把它停掉
    if (talking || hotkey.isRecording()) return ''
    const problem = asrProblem()
    if (problem) return problem.message
    talking = !busy
    if (talking) hotkey.begin()
    onHotkey('start')
    return ''
  }
  if (!talking) return ''
  talking = false
  hotkey.reset()
  send(action, {})
  return ''
}

/**
 * 依設定啟用或停用全域熱鍵。
 * @returns {{ ok: boolean, enabled: boolean, error?: string }}
 */
async function refresh() {
  const enabled = storeRef?.get('dictationEnabled', false) === true
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (!enabled) {
    hotkey.stop()
    return { ok: true, enabled: false }
  }
  const r = await hotkey.start({ onAction: onHotkey })
  hotkeyError = r.ok ? '' : r.error || ''
  if (!r.ok) {
    // 開機自啟動時 hook 偶爾會搶不到（登入那幾秒系統還在忙）。失敗就靜靜地再試一次——
    // 沒有這一條的話使用者要自己去設定頁把開關關掉再打開才會好
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (storeRef?.get('dictationEnabled', false) === true) {
        // Mac 等使用者去系統設定打開權限：一直查到開了為止，不用重開 App
        if (needsMacAccess(r.error)) return void refresh().catch((err) => console.error('[dictation] 熱鍵重試失敗:', err?.message || err))
        hotkey.start({ onAction: onHotkey })
          .then((again) => {
            if (!again.ok) console.error('[dictation] 熱鍵重試仍失敗:', again.error)
          })
          .catch((err) => console.error('[dictation] 熱鍵重試失敗:', err?.message || err))
      }
    }, HOOK_RETRY_MS)
    if (retryTimer.unref) retryTimer.unref()
    return { ok: false, enabled: false, error: r.error }
  }
  return { ok: true, enabled: true, mode: r.mode }
}

/**
 * @returns {{ enabled: boolean, listening: boolean, recording: boolean, busy: boolean,
 *             cleaner: object }}
 */
function status() {
  const limits = hotkey.hotkeyLimitations()
  return {
    enabled: storeRef?.get('dictationEnabled', false) === true,
    listening: hotkey.isRunning(),
    // `native`＝原生 sidecar 真的把熱鍵吞掉；`uiohook`＝只監聽（前景程式還是收得到那顆鍵）
    mode: hotkey.currentMode(),
    recording: hotkey.isRecording(),
    busy,
    cleaner: currentCleaner(),
    display: limits.display,
    canGlobalHook: limits.canGlobalHook,
    note: needsMacAccess(hotkeyError) && !hotkey.isRunning() ? MAC_ACCESS_NOTE : limits.note
  }
}

/**
 * 太久沒回就補送一份（最多 HEDGE_MAX_TRIES 份），先成功的算數、其餘取消。
 * 還沒補送就失敗（金鑰錯之類）直接拋，不重送。
 * @param {(signal: AbortSignal) => Promise<string>} run
 * @param {number} delayMs
 * @returns {Promise<string>}
 */
async function hedged(run, delayMs) {
  const controller = new AbortController()
  const tries = [run(controller.signal)]
  try {
    for (;;) {
      let timer
      const waits = [Promise.any(tries).then((value) => ({ value }))]
      if (tries.length < HEDGE_MAX_TRIES) waits.push(new Promise((resolve) => { timer = setTimeout(() => resolve(null), delayMs) }))
      const done = await Promise.race(waits).finally(() => clearTimeout(timer))
      if (done) return done.value
      tries.push(run(controller.signal))
    }
  } catch (err) {
    throw err?.errors?.[0] || err
  } finally {
    controller.abort()
  }
}

/**
 * 雲端整理：OpenAI 相容 `/chat/completions`，非串流。
 * 錯誤只留狀態碼——body 由使用者自填的端點決定內容，不能進 UI 或 log。
 * @param {{ apiUrl: string, apiKey: string, modelId: string }} cfg
 * @param {string} system
 * @param {string} content
 * @param {AbortSignal} signal
 * @returns {Promise<string>}
 */
async function cleanupCloud(cfg, system, content, signal) {
  const thinkKey = `${cfg.apiUrl}\n${cfg.modelId}`
  const thinkIndex = thinkOffIndex.get(thinkKey) || 0
  let res
  try {
    res = await fetch(`${cfg.apiUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: cfg.modelId,
        temperature: 0,
        // 整理後長度跟原文差不多。寫死 1200 的話，長錄音會被切掉後半段
        // （20 分鐘的口述有好幾千字）
        max_tokens: Math.min(16000, Math.max(1200, content.length * 2)),
        ...THINK_OFF[thinkIndex],
        messages: [
          { role: 'system', content: system },
          { role: 'user', content }
        ]
      }),
      // 長錄音整理本來就要跑比較久，用固定 20 秒會把它砍在半路
      signal: AbortSignal.any([signal, AbortSignal.timeout(content.length > 2000 ? CLOUD_TIMEOUT_LONG_MS : CLOUD_TIMEOUT_MS)])
    })
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error('整理逾時')
    }
    throw new Error('整理服務連線失敗')
  }
  const body = await res.text()
  if (res.status === 400 && thinkIndex < THINK_OFF.length - 1) {
    thinkOffIndex.set(thinkKey, thinkIndex + 1)
    return cleanupCloud(cfg, system, content, signal)
  }
  if (!res.ok) {
    console.error(`[dictation] 整理 API error: HTTP ${res.status}`)
    throw new Error(`整理 API 錯誤: ${res.status}`)
  }
  let data = null
  try {
    data = body ? JSON.parse(body) : null
  } catch {
    console.error('[dictation] 整理 API 回應無法解析')
    throw new Error('整理 API 回傳無法解析的內容')
  }
  return String(data?.choices?.[0]?.message?.content || '')
}

/**
 * 本地整理：先切成 context 吃得下的段，逐段跑，再接回去。
 *
 * `promptOnce` 的 `maxTokens` 預設只有 640——那是給翻譯短句用的，口述整段丟過去
 * 會在中途被切斷。這裡按這一段的字數給額度（中文 1 字約 1 token，再留一點餘裕）。
 *
 * 單段整理失敗（模型輸出怪怪的）就用那一段的原文，不讓整段話消失。
 *
 * @param {string} content 已套過字典的文字
 * @param {string} system
 * @param {string} modelKey
 * @param {boolean} translating
 * @returns {Promise<string>}
 */
async function cleanupLocalChunked(content, system, modelKey, translating) {
  const localLlm = require('../local-llm')
  // ponytail: 重寫模式下每一段各自重組，跨段的合併與搬移做不到（本地那顆 context 就 2048）。
  // 想要整篇一起重組就得挑雲端模型，或換一顆 context 更大的本地模型。
  const all = text.splitForCleanup(content, LOCAL_CHUNK_CHARS)
  if (!all.length) return content
  // 段數上限只限制「送去整理幾段」；超過的尾段原文照接，不能直接丟掉
  // （切點最短 150 字，6000 字以內也可能切出十幾段）
  const chunks = all.slice(0, LOCAL_MAX_CHUNKS)
  const tail = all.slice(LOCAL_MAX_CHUNKS)
  /** @type {string[]} */
  const parts = []
  for (const chunk of chunks) {
    const out = await localLlm.promptOnce({
      text: chunk,
      system,
      modelKey,
      maxTokens: Math.min(1024, Math.max(160, Math.ceil(chunk.length * (translating ? 2 : 1.8))))
    })
    const cleaned = text.cleanupOutput(out, chunk)
    parts.push(text.looksReasonable(cleaned, chunk, translating) ? cleaned : chunk)
  }
  // 段與段之間留空行：`joinSegments` 是給 ASR 逐段辨識用的（直接黏起來），
  // 拿來接整理後的段落會把排好的版整成一行。切點本來就找句末標點（見 splitForCleanup），
  // 這裡的每一段都是完整句子。
  // ponytail: 硬切（整段找不到句末標點）時會多一個假的分段，換成標記切點才治本。
  return [...parts, ...tail].filter(Boolean).join('\n\n')
}

/** 剛才講過的幾句（舊的在前），讓整理模型認得同一個話題與專有名詞 */
async function recentTexts() {
  const records = await store.listRecords({ limit: RECENT_LIMIT })
  const since = Date.now() - RECENT_MS
  return records.filter((r) => r.at >= since).reverse().map((r) => r.text.slice(0, RECENT_CHARS))
}

/**
 * 套字典 → LLM 整理 → 學新詞。
 * @param {string} raw ASR 原文
 * @param {{ context?: string, hotwords?: string[], dictionary?: Array<any> }} [opts]
 * @returns {Promise<{ text: string, cleaned: boolean, warning?: string }>}
 */
async function cleanup(raw, opts = {}) {
  const dictionary = Array.isArray(opts.dictionary) ? opts.dictionary : await store.listDictionary()
  const active = text.directEntries(dictionary)
  const dictApplied = text.applyDictionary(raw, active)
  const cleaner = currentCleaner()
  const translate = currentTranslate()
  if (cleaner.mode === 'off' || !dictApplied.trim()) {
    // 使用者本來有選整理模型、只是那組供應商被刪掉了 → 要講一句，不能無聲退回
    return {
      text: dictApplied,
      cleaned: false,
      warning: cleaner.stale ? '整理模型已不在清單裡，這次只套了個人字典' : ''
    }
  }
  const limit = cleaner.mode === 'local' ? MAX_CLEANUP_CHARS_LOCAL : MAX_CLEANUP_CHARS_CLOUD
  if (dictApplied.length > limit) {
    return { text: dictApplied, cleaned: false, warning: '這段太長，略過整理' }
  }

  const hotwords = Array.isArray(opts.hotwords)
    ? opts.hotwords
    : text.collectHotwords(await store.listVocabulary(), dictionary)

  // 長篇改用重寫模式（重新組織、分段），短句維持保守整理。
  // 本地那條是切段逐段跑的，模式要在**切段之前**用整段長度決定，不然每一段都被當成短句。
  const mode = text.cleanupMode(dictApplied)
  const system = text.buildSystemPrompt({
    recent: await recentTexts(),
    translate,
    dictionary,
    hotwords,
    compact: cleaner.mode === 'local',
    context: opts.context || '',
    mode,
    text: dictApplied
  })
  try {
    let finalText = ''
    if (cleaner.mode === 'local') {
      finalText = await cleanupLocalChunked(dictApplied, system, cleaner.modelKey, Boolean(translate))
    } else {
      // readLlm 已對「目前真的存在」的供應商與模型驗過，這裡只需檢查有沒有填金鑰
      if (!cleaner.apiUrl || !cleaner.apiKey) throw new Error('整理用的雲端供應商還沒設好')
      const cfg = { apiUrl: cleaner.apiUrl, apiKey: cleaner.apiKey, modelId: cleaner.modelId }
      const out = await hedged(
        (signal) => cleanupCloud(cfg, system, dictApplied, signal),
        HEDGE_LLM_MS + dictApplied.length * HEDGE_LLM_PER_CHAR_MS
      )
      finalText = text.cleanupOutput(out, dictApplied)
    }
    // 模型回答了問題、加了前言或整段複誦時，長度會明顯偏離原文 → 當作沒整理過
    if (!text.looksReasonable(finalText, dictApplied, Boolean(translate))) {
      return { text: dictApplied, cleaned: false, warning: '整理結果看起來不像原本那段話，已使用原文' }
    }
    // 譯文跟原文是兩種語言：不能拿來學詞，中文字典也不能往上套
    if (translate) return { text: finalText, cleaned: true }
    // 學詞用「套字典後 → 整理後」比對：已經在字典裡的詞不會被重複學一次。
    // 現有字典要一起傳進去，才擋得掉反向對與接力對（見 text.learnPairs）
    if (finalText && finalText !== dictApplied) {
      await store.learn(text.learnPairs(dictApplied, finalText, dictionary))
    }
    // 字典是使用者的權威用詞，整理模型不是：它把換好的詞又改回去（小模型很常這樣）的話，
    // 出來再蓋一次。學詞在這之前做，才看得到模型真正的意見（反向證據要拿來扣分）。
    return { text: text.applyDictionary(finalText, active), cleaned: true }
  } catch (err) {
    // 整理失敗照樣把原文交出去：使用者講的話不能因為清理模型連不上就消失
    console.error('[dictation] 整理失敗:', err?.message || err)
    return { text: dictApplied, cleaned: false, warning: err?.message || '整理失敗，已使用原文' }
  }
}

/**
 * 雲端聽出整句英文時，鎖中文再聽一次：聽得出中文才換掉，真的在講英文會得到一樣的英文、維持原樣。
 * 重聽失敗或太慢就用第一次的結果，不讓使用者一直等。
 * @param {string} heard 第一次聽到的（已清理）
 * @param {{ samples: Float32Array, sampleRate: number, prompt: string, phrases: string[] }} req
 * @param {number} hedgeMs
 * @returns {Promise<string>}
 */
async function recheckEnglish(heard, req, hedgeMs) {
  if (!text.isAllEnglish(heard)) return heard
  const prompt = text.recheckPrompt(req.prompt)
  try {
    const again = await hedged(() => transcribeFn({ ...req, lang: 'zh-TW', prompt, timeoutMs: hedgeMs * 3 }), hedgeMs)
    const cleaned = text.cleanAsrOutput(again, prompt)
    return /\p{Script=Han}/u.test(cleaned) ? cleaned : heard
  } catch (err) {
    console.error('[dictation] 鎖中文重聽失敗，用第一次的結果:', err?.message || err)
    return heard
  }
}

/**
 * 錄音結束後的完整流程。
 * @param {{ samples: unknown, sampleRate?: number, durationMs?: number }} req
 * @returns {Promise<{ ok: boolean, raw?: string, text?: string, inserted?: boolean,
 *                     warning?: string, error?: string }>}
 */
async function submit(req) {
  if (busy) return { ok: false, error: '上一段還在處理中' }
  busy = true
  send('processing', {})
  try {
    if (!transcribeFn) return { ok: false, error: '語音轉文字尚未就緒' }
    const sampleRate = Number(req?.sampleRate) || 16000
    const rawSamples = normalizeSamples(req?.samples)
    // 沒有人聲（呼吸、打字、底噪）直接擋掉，不給模型腦補；有的話只留說話的部分
    const prepared = await audio.prepareSpeechAudio(rawSamples)
    if (!prepared.hasSpeech) {
      return { ok: false, error: '沒有聽到說話內容', silent: true }
    }

    const [dictionary, vocabulary] = await Promise.all([
      store.listDictionary(),
      store.listVocabulary()
    ])
    const hotwords = text.collectHotwords(vocabulary, dictionary)
    const phrases = text.asrPhrases(hotwords)
    const context = text.describeAppContext(getContextFn ? getContextFn() : null)

    const segments = text.splitSamples(prepared.samples, sampleRate)
    const cloudAsr = modelScope.readAsr(storeRef, 'dictation').engine === 'cloud'
    /** @type {string[]} */
    const parts = []
    /** 沒轉出來的段號 */
    const lost = []
    let lastError = null
    for (let i = 0; i < segments.length; i++) {
      if (segments.length > 1) send('processing', { part: i + 1, total: segments.length })
      const prompt = text.buildAsrPrompt(hotwords, text.joinSegments(parts))
      // autoDetect: true 解除語言鎖定，中英夾雜時不會把英文硬聽成中文諧音；lang 只讓聽到的中文轉成繁體
      const transcribeOnce = () => transcribeFn({ samples: segments[i], sampleRate, lang: 'zh-TW', autoDetect: true, prompt, phrases })
      const hedgeMs = HEDGE_ASR_MS + segments[i].length / sampleRate * HEDGE_ASR_PER_AUDIO_SEC_MS
      const attempt = () => (cloudAsr ? hedged(transcribeOnce, hedgeMs) : transcribeOnce())
      try {
        const piece = String(await attempt().catch(async (err) => {
          if (!cloudAsr || !isTransientCloudAsrError(err)) throw err
          await new Promise((resolve) => setTimeout(resolve, ASR_RETRY_MS))
          return attempt()
        }) || '')
        const heard = text.cleanAsrOutput(piece, prompt)
        const cleaned = cloudAsr
          ? await recheckEnglish(heard, { samples: segments[i], sampleRate, prompt, phrases }, hedgeMs)
          : heard
        if (cleaned) parts.push(cleaned)
      } catch (err) {
        // 前面講的話不能因為後面一段連不上就整段消失：有內容就照樣輸出，再講清楚少了哪裡
        console.error('[dictation] 有一段轉錄失敗:', err?.message || err)
        lost.push(i + 1)
        lastError = err
        if (lost.length >= 2) {
          for (let rest = i + 1; rest < segments.length; rest++) lost.push(rest + 1)
          break
        }
      }
    }
    const raw = text.joinSegments(parts).trim()
    if (!raw && lastError) throw lastError
    if (!raw) return { ok: false, error: '沒有聽到說話內容', silent: true }

    send('transcribed', { raw })
    const result = await cleanup(raw, { context, hotwords, dictionary })
    const finalText = result.text.trim()
    if (!finalText) return { ok: false, error: '整理後是空的' }

    const pasted = await (insertFn ? insertFn(finalText)
      : insert.insertText(finalText, { terminal: text.isTerminalApp(getContextFn?.()) }))
    const record = await store.addRecord({
      raw,
      text: finalText,
      durationMs: Number(req?.durationMs) || 0,
      asr: cloudAsr ? '雲端' : '本地',
      llm: result.cleaned ? '已整理' : '未整理',
      inserted: pasted.ok
    })
    send('done', { record, inserted: pasted.ok })
    return {
      ok: true,
      raw,
      text: finalText,
      inserted: pasted.ok,
      // 只有 PASTE_FAILED 時文字真的在剪貼簿裡；其他失敗（hook 載不起來、剪貼簿寫不進去）沒有
      warning: (lost.length ? `共 ${segments.length} 段，第 ${lost.join('、')} 段沒轉出來，只輸出其他部分` : '')
        || result.warning || (pasted.ok ? ''
        : pasted.error === 'PASTE_FAILED' ? '文字已複製到剪貼簿，但自動貼上失敗' : '自動貼上失敗，文字在語音輸入紀錄裡')
    }
  } catch (err) {
    console.error('[dictation] 處理失敗:', err?.message || err)
    return { ok: false, error: err?.message || '語音輸入失敗' }
  } finally {
    busy = false
    hotkey.reset()
    send('idle', {})
  }
}

/** 結束前把 hook 收掉（低階鍵盤 hook 留著不放會擋住程序退出） */
function shutdown() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  hotkey.stop()
}

module.exports = {
  setStore,
  configure,
  refresh,
  status,
  translateMenu,
  submit,
  cleanup,
  resetHotkey: hotkey.reset,
  talk,
  asrProblem,
  shutdown,
  listRecords: store.listRecords,
  removeRecord: store.removeRecord,
  clearRecords: store.clearRecords,
  listDictionary: store.listDictionary,
  upsertDictionary: store.upsertDictionary,
  removeDictionary: store.removeDictionary,
  listVocabulary: store.listVocabulary,
  addVocabulary: store.addVocabulary,
  removeVocabulary: store.removeVocabulary
}
