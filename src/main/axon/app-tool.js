'use strict'

/**
 * 操作整個 AxonDeck 的那一個工具：`do` 選功能、`args` 放那個功能的參數。
 * 十種功能各自一個工具的話，模型每次都要讀十份說明；收成一個，說明由下面這張表產生。
 */

const { HAS_MIROXEN, HAS_PDF_TRANSLATE, NAV_PAGES } = require('./scope')
const { text, params, string } = require('./tool-kit')
const { SCOPE_NOTES, TOPICS } = require('./app-guide')

const pick = (values, description = '') => ({ type: 'string', enum: values, ...(description ? { description } : {}) })

/** `rpc`＝主程序那邊的名字；`need`＝一定要給的參數 */
const FEATURES = {
  help: {
    rpc: 'appHelp', need: [],
    note: 'AxonDeck 這一版怎麼用：每一頁做什麼、畫面上有哪些按鈕、哪個系統能不能用、現在的版本與開著的功能。教使用者怎麼用之前先看',
    props: { topic: pick(Object.keys(TOPICS), '不給就列主題與現況') }
  },
  settings: {
    rpc: 'appSettings', need: ['action'],
    note: `讀寫設定與開關功能，金鑰碰不到。不確定名稱或能填什麼就先 list 那個 scope，每項都有說明`,
    props: {
      action: pick(['list', 'get', 'set']),
      scope: pick(['app', 'axon', ...Object.keys(SCOPE_NOTES)], `app 是主題、模型、語音輸入、字幕、朗讀、終端機外觀；axon 是你自己的模型、聲線、快捷鍵、喚醒詞；${Object.entries(SCOPE_NOTES).map(([name, { note }]) => `${name} ${note}`).join('；')}`),
      key: string('get、set 要的設定名稱；開關類是 enabled'), value: { description: 'set 的新值' }
    }
  },
  ai_setup: {
    rpc: 'appAiSetup', need: ['action', 'kind'],
    note: '「AI 設定」：看各家 AI CLI 裝了哪些 MCP、Skills、外掛、子代理，把它們打開或關掉。規則檔（CLAUDE.md、AGENTS.md）直接讀寫檔案就好',
    props: {
      action: pick(['list', 'set']), kind: pick(['mcp', 'skills', 'plugins', 'agents']), home: pick(['claude', 'codex', 'grok', 'opencode', 'agy', 'agents'], '預設 claude；agents 是共用的 Skills'),
      id: string('set 要，list 拿得到'), on: { type: 'boolean', description: 'set 要，true 打開' }
    }
  },
  update: {
    rpc: 'appUpdate', need: ['action'],
    note: 'AxonDeck 自己的更新。install 會關掉 App 重開，使用者說要裝才用',
    props: { action: pick(['status', 'check', 'install']) }
  },
  local_si: {
    rpc: 'appLocalSi', need: ['action'],
    note: '本機模型 Local SI：看狀態與顯卡佔用、列模型、開關服務、載入卸載',
    props: { action: pick(['status', 'list', 'start', 'stop', 'load', 'unload']), model_id: string('load、unload 要') }
  },
  transcribe: {
    rpc: 'appTranscribe', need: ['file_path'],
    note: '電腦裡的音訊檔轉逐字稿',
    props: { file_path: string('完整路徑'), lang: string('預設 zh-TW') }
  },
  tts: {
    rpc: 'appTts', need: ['text'],
    note: '把文字唸出來或存成音檔',
    props: { text: string(''), engine: pick(['edge', 'breeze'], '預設 edge，免費；breeze 是本機模型'), voice: string('聲音名稱，不給就自動'), speak: { type: 'boolean', description: '預設 true，馬上唸' }, save_path: string('要存檔才給，.mp3 或 .wav') }
  },
  translate: {
    rpc: 'appTranslate', need: [],
    note: `用 App 的翻譯引擎與詞彙表翻文字${HAS_PDF_TRANSLATE ? '，或翻整份 PDF（保留版面）' : ''}。一般翻譯你自己翻就好`,
    props: {
      text: string(''), target_lang: string('預設 zh-TW'),
      ...(HAS_PDF_TRANSLATE ? { pdf_path: string('要翻的 PDF 完整路徑'), action: pick(['translate', 'pdf_status'], 'pdf_status 看 PDF 翻到哪') } : {})
    }
  },
  system: {
    rpc: 'appSystem', need: ['scope'],
    note: '這台電腦的狀態',
    props: { scope: pick(['overview', 'processes', 'screentime'], '硬體與溫度／最吃資源的程式／各軟體用了多久'), range: pick(['day', 'week', 'month'], 'screentime 用'), date: string('screentime 用，YYYY-MM-DD') }
  },
  terminals: {
    rpc: 'appTerminals', need: ['action'],
    note: '使用者在 AxonDeck 開的 AI 對話（Claude Code、Codex 等）與專案，問「終端機」「哪個對話在跑」看這個。它們會真的改檔案，send、start 只在使用者要你轉達或交辦時用',
    props: {
      action: pick(['list', 'read', 'send', 'start']), id: string('read、send 的編號，list 拿得到'), text: string('send、start 要說的話'),
      project: string('start 的專案編號'), agent: pick(['claude', 'codex', 'opencode', 'agy', 'grok'], 'start 用'), model: string('start 選填，claude、grok 才有')
    }
  },
  usage: {
    rpc: 'appUsage', need: ['scope'],
    note: '各家 AI 剩多少額度、花了多少錢',
    props: { scope: pick(['quota', 'spend']), range: pick(['day', 'week', 'month', 'all'], 'spend 用，預設 week') }
  },
  ...(HAS_MIROXEN ? {
    imagegen: {
      rpc: 'appImagegen', need: ['action'],
      note: '用本機顯卡免費生圖、生影片（Miroxen）。使用者說要用本機、或要影片時用；其他生圖用 image 工具',
      props: {
        action: pick(['status', 'start', 'stop', 'generate', 'jobs', 'cancel']), type: pick(['image', 'video'], 'generate 用，預設 image'), prompt: string('generate 要的畫面描述'),
        model: string('不給就自動挑'), size: string('寬x高，32 的倍數；圖預設 1024x1024、影片 864x480'), steps: { type: 'integer', minimum: 1, maximum: 200 },
        num_frames: { type: 'integer', minimum: 22, maximum: 245, description: '影片幀數，24 幀一秒，預設 73' }, transparent: { type: 'boolean', description: '圖片去背' },
        negative_prompt: string('圖片不要出現的'), reference_images: { type: 'array', items: { type: 'string' }, maxItems: 4, description: '參考圖路徑，影片依序當第一格與最後一格' },
        seed: { type: 'integer', minimum: -1 }, save_path: string('另存的完整路徑'), wait: { type: 'boolean', description: '預設 true 等到做好；false 馬上回 jobId' }, job_id: string('jobs、cancel 用')
      }
    }
  } : {}),
  navigate: {
    rpc: 'appNavigate', need: [],
    note: '把 AxonDeck 視窗切到某一頁、在內建瀏覽器開網址，或在檔案頁開資料夾，三選一',
    props: { page: pick(NAV_PAGES), url: string('http 或 https'), folder: string('完整路徑') }
  }
}

const propLine = (name, { enum: values, description }, need) => `${name}${need ? '*' : ''}${values ? `=${values.join('|')}` : ''}${description ? `（${description}）` : ''}`
const usageOf = ({ props, need }) => Object.entries(props).map(([name, spec]) => propLine(name, spec, need.includes(name))).join('、')

/** 參數寫錯就把正確寫法講出來，它才改得對 */
function checkArgs(feature, args) {
  const { props, need } = FEATURES[feature]
  const wrong = [
    ...need.filter((name) => args[name] === undefined || args[name] === '').map((name) => `少了 ${name}`),
    ...Object.keys(args).filter((name) => !Object.hasOwn(props, name)).map((name) => `沒有 ${name} 這個參數`),
    ...Object.entries(props).filter(([name, spec]) => spec.enum && args[name] !== undefined && !spec.enum.includes(args[name])).map(([name, spec]) => `${name} 只能是 ${spec.enum.join('、')}`)
  ]
  if (wrong.length) throw new Error(`${wrong.join('；')}。${feature} 的參數：${usageOf(FEATURES[feature])}`)
}

/** 模型有時把參數攤在外面，或把 args 寫成一串 JSON 字 */
function tidy({ do: feature, args, ...rest } = {}) {
  let inner = args
  if (typeof inner === 'string') { try { inner = JSON.parse(inner) } catch { inner = {} } }
  return { do: feature, args: { ...rest, ...(inner && typeof inner === 'object' ? inner : {}) } }
}

/** @param {{ rpc: (method: string, args: object, signal?: AbortSignal) => Promise<any> }} deps */
function createAppTool({ rpc }) {
  return {
    name: 'axondeck',
    label: '操作 AxonDeck',
    description: `使用者電腦上的 AxonDeck 整個 App。do 選功能，args 放它的參數（有 * 的一定要給）：\n${Object.entries(FEATURES).map(([name, feature]) => `- ${name}：${feature.note}。args：${usageOf(feature)}`).join('\n')}`,
    parameters: params({ do: pick(Object.keys(FEATURES)), args: { type: 'object', description: '那個功能的參數', additionalProperties: true } }, ['do']),
    prepareArguments: tidy,
    async execute(_id, input, signal) {
      const { do: feature, args } = tidy(input)
      if (!Object.hasOwn(FEATURES, feature)) throw new Error(`do 只能是 ${Object.keys(FEATURES).join('、')}`)
      checkArgs(feature, args)
      return text(await rpc(FEATURES[feature].rpc, args, signal))
    }
  }
}

module.exports = { createAppTool }
