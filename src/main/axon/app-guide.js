'use strict'

/**
 * Axon 對 AxonDeck 自己的了解：每個設定是什麼、能填什麼，以及每一頁怎麼用。
 * 用法不另外寫一份：直接讀這一版附的 README 與介面檔，改版後它看到的就是新的。
 */

const fs = require('fs')
const path = require('path')
const { fail } = require('../user-error')
const { NAV_PAGES, SETTINGS_SECTIONS } = require('./scope')

const ROOT = path.join(__dirname, '../../..')
const HELP_CHARS = 6000

const ON_OFF = 'true／false'
const MODEL_SOURCE = 'list 附的 providers 裡有的'

/** 設定名稱 → 白話說明與可以填的值。沒列在這裡的 Axon 讀不到也改不了（金鑰、通行碼） */
const APP_SETTINGS = Object.freeze({
  theme: '整個 App 的主題：dark、black、light、christmas、deepseek、nailong',
  closeToTray: `關掉視窗後留在系統匣繼續跑：${ON_OFF}`,
  autoUpdate: `自動下載新版：${ON_OFF}`,
  translator: '翻譯頁用哪種引擎：local 本機、cloud 雲端',
  translateGlossaryBuiltin: `翻譯套用內建的臺灣譯名：${ON_OFF}`,
  localTranslateModel: '本機翻譯模型的代號',
  translateProviderId: `雲端翻譯的供應商 id，${MODEL_SOURCE}`,
  translateModelId: '雲端翻譯的模型 id，要是那個供應商的；先改供應商再改模型',
  screenTranslateDisplayMode: '螢幕翻譯顯示：bilingual 原文加譯文、translation 只有譯文',
  chatProviderId: `AI 對話的供應商 id，${MODEL_SOURCE}`,
  chatModelId: 'AI 對話的模型 id，要是那個供應商的；先改供應商再改模型',
  chatThinking: 'AI 對話的思考強度：default、off、minimal、low、medium、high、xhigh、max',
  fileAsr: '檔案轉錄與即時字幕的辨識模型：local:<代號> 或 cloud:<設定 id>:<模型>（liveAsr 會一起改）',
  liveAsr: '同 fileAsr，兩個共用',
  fileLlm: '檔案轉錄與即時字幕的翻譯模型：local:<代號> 或 cloud:<供應商 id>:<模型>（liveLlm 會一起改）',
  liveLlm: '同 fileLlm，兩個共用',
  sttLanguage: '轉錄與字幕要翻成什麼語言：zh-TW、zh-CN、en、ja、ko，auto 是不翻',
  liveAudioSource: '即時字幕聽哪裡：system 電腦聲音、mic 麥克風、both 兩個都聽',
  recAudioSource: '錄音機錄哪裡：mic、system、both',
  dictationEnabled: `語音輸入（按住右 Alt 或右 Option 講話就打字）：${ON_OFF}`,
  dictationRawMic: `語音輸入不做降噪、直接用原始麥克風：${ON_OFF}`,
  dictationAsr: '語音輸入的辨識模型，寫法同 fileAsr',
  dictationLlm: '語音輸入整理文字的模型：cloud:<供應商 id>:<模型>，空字串是不整理',
  ttsVoices: '朗讀的聲音，每種語言一個：{"zh-TW":"zh-TW-HsiaoChenNeural", …}',
  ttsRate: '朗讀快慢，-50 到 100，0 是原速',
  subtitleFontScale: '字幕字的大小，0.6 到 2.4，1 是原本',
  subtitleOpacity: '字幕底的不透明度，0.2 到 1',
  termTheme: '終端機配色：black、app（跟著主題）、dracula、solarized、onedark、monokai、nord、gruvbox、tokyonight、catppuccin、githubdark、solarizedlight、githublight、christmas、custom',
  termBgOpacity: '終端機桌布多清楚，10 到 100',
  termFontSize: '終端機字級',
  hfModelsMax: 'Local SI 最多同時載入幾顆模型，1 到 8',
  sysmonSensors: `系統監控讀溫度與風扇感測器：${ON_OFF}`
})

const AXON_SETTINGS = Object.freeze({
  model: '你自己用的模型：<供應商 id>:<模型 id>，空字串用第一顆；下一句才換',
  imageModel: '生圖模型，寫法同 model',
  voiceModel: '即時語音模型，寫法同 model',
  voiceName: '語音的聲音名稱，空字串是預設',
  thinking: '你的思考強度：off、low、medium、high、xhigh、max；操作電腦與手機時會自動調整',
  overlayHotkey: '叫出懸浮視窗的快捷鍵，例如 Alt+Space，空字串是不用',
  screenGlow: `看螢幕或操作時螢幕邊框發光：${ON_OFF}`,
  wakeWordEnabled: `喊喚醒詞就叫你：${ON_OFF}`,
  wakeWordPhrase: '喚醒詞，英文',
  wakeWordDevice: '聽喚醒詞的麥克風，空字串是系統預設',
  remindVoice: `提醒時間到用唸的：${ON_OFF}`
})

/** 開關與細部設定都在另一個模組手上的功能；`enabled` 是開或關 */
const SCOPE_NOTES = Object.freeze({
  hands: { note: '手勢滑鼠（用鏡頭看手操控滑鼠）', keys: { enabled: ON_OFF, speed: '游標快慢 0 到 100' } },
  mic: { note: '麥克風降噪', keys: { enabled: ON_OFF, strength: '降噪強度 0 到 100', autoLevel: `自動調音量：${ON_OFF}`, input: '麥克風代號，空字串是預設' } },
  camera: { note: '虛擬背景與自動置中', keys: { enabled: ON_OFF, background: 'none、blur、image、color', blur: '模糊 0 到 100', color: '純色背景，#rrggbb', follow: `自動置中：${ON_OFF}`, framing: '取景鬆緊 0 到 100', mirror: `左右相反：${ON_OFF}`, quality: 'auto、gpu、light', camera: '鏡頭代號' } },
  usage: { note: '額度顯示與提醒', keys: { visibleProviders: '要顯示哪幾家（陣列）', providerOrder: '排列順序（陣列）', bar: '額度條顯示什麼（物件，可以只給要改的欄位）', alerts: `{"resetReminder": ${ON_OFF}}`, warmup: '5 小時窗口預熱，每家一個開關（物件，可以只給要改的）' } },
  proxy: { note: '反向代理（把本機登入轉成 API）', keys: { enabled: ON_OFF, port: '埠號', logBodies: `日誌記下內容：${ON_OFF}` } },
  startup: { note: '開機自動啟動', keys: { enabled: ON_OFF } }
})

/** 問法常用的字 → 哪一頁；設定頁的分區也可以直接問 */
const TOPICS = Object.freeze({
  chat: 'AI 對話、專案、終端機、AI 設定、額度與用量都在這頁',
  axon: '你自己：對話、頻道、排程、語音、喚醒詞', browser: '內建瀏覽器', explorer: '檔案總管', stt: '檔案轉錄、錄音機、即時字幕', dictation: '語音輸入：在任何程式裡說話打字（在設定頁）',
  translate: '文字、螢幕、PDF 翻譯', speech: '文字轉語音', imagegen: '本機生圖生影片', studio: '麥克風降噪與虛擬背景（在設定頁）', hands: '手勢滑鼠（在設定頁）',
  sysmon: '硬體、溫度、顯卡推論占用、使用時長、磁碟空間', hfmodels: 'Local SI 本機模型（在設定頁）', settings: '全部設定、Local SI、更新、匯出匯入、CLI 版本', phone: '手機版與配對'
})
const README_WORDS = {
  chat: ['Super Intelligence', 'AI 對話', '專案工作區', '額度條'], axon: ['Axon'], browser: ['瀏覽器'], explorer: ['檔案', '原生媒體播放器'], stt: ['語音轉文字'], dictation: ['語音輸入'],
  translate: ['翻譯'], speech: ['文字轉語音'], imagegen: ['生成圖片影像'], studio: ['收音與鏡頭', '麥克風降噪', '虛擬背景'], hands: ['手勢滑鼠'],
  sysmon: ['系統監控', '風扇', '效能調整'], hfmodels: ['Local SI', '本機模型'], settings: ['設定', '換電腦', '反向代理', '軟體安裝']
}

let readme = null
const readReadme = () => { readme ??= fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').replace(/\r\n/g, '\n'); return readme }
const sectionOf = (title) => readReadme().split(/\n(?=## )/).find((part) => part.startsWith(`## ${title}`)) || ''

/** README 裡講到這個主題的列（表格第一格或清單粗體字開頭對得上的） */
function readmeRows(topic) {
  if (topic === 'phone') return sectionOf('手機版')
  const words = README_WORDS[topic] || []
  const rows = ['頁面一覽', '平台支援', '功能重點'].flatMap((title) => sectionOf(title).split('\n'))
  return rows.filter((line) => {
    const head = /^(?:\| \**|- \*\*)([^|*]+)/.exec(line)?.[1]?.trim()
    return head && words.some((word) => head.startsWith(word))
  }).join('\n')
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' }
const plain = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&(amp|lt|gt|quot|nbsp);/g, (_all, name) => ENTITIES[name]).replace(/\s+/g, ' ').trim()

/** 那一頁畫面上真的有的標題、按鈕與欄位名稱（動態長出來的不在裡面） */
function labelsOf(topic) {
  const inSettings = SETTINGS_SECTIONS.includes(topic)
  const page = topic === 'phone' || inSettings ? 'settings' : topic
  const built = path.join(ROOT, `dist/renderer/page-${page}.html`)
  const html = fs.readFileSync(fs.existsSync(built) ? built : path.join(ROOT, 'src/renderer/index.html'), 'utf8')
  const start = html.indexOf(inSettings ? `<section class="settings-section" id="set-${topic}"` : `<section id="page-${page}"`)
  if (start < 0) return ''
  const next = html.indexOf(inSettings ? '<section class="settings-section"' : '<section id="page-', start + 20)
  const part = html.slice(start, next < 0 ? undefined : next).replace(/<!--[\s\S]*?-->/g, '')
  const seen = new Set()
  for (const [, tag, attrs, inner] of part.matchAll(/<(h1|h2|h3|h4|button|label|option)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const words = plain(inner) || /(?:title|aria-label)="([^"]+)"/.exec(attrs)?.[1] || ''
    const hint = /title="([^"]*(?:Ctrl|Alt|Shift|F\d)[^"]*)"/.exec(attrs)?.[1]
    if (words && words.length <= 60) seen.add(/^h/.test(tag) ? `\n【${words}】` : hint && hint !== words ? `${words}（${hint}）` : words)
  }
  return [...seen].join('、').replace(/、?\n/g, '\n').trim()
}

/** @param {{ topic?: string }} args @param {object} state 現在的版本與各功能狀態 */
function help({ topic = '' } = {}, state = {}) {
  const key = String(topic || '').trim()
  const now = `現在的狀態：${JSON.stringify(state)}`
  if (!key) {
    const rows = Object.entries(TOPICS).filter(([name]) => name === 'phone' || NAV_PAGES.includes(name))
    return `${now}\n\n可以問的主題（topic）：\n${rows.map(([name, note]) => `- ${name}：${note}`).join('\n')}`
  }
  if (!Object.hasOwn(TOPICS, key)) throw fail('BAD_TOPIC', `沒有「${key}」這個主題，可用：${Object.keys(TOPICS).join('、')}`)
  const labels = labelsOf(key)
  const whole = [now, `說明：\n${readmeRows(key)}`, labels ? `畫面上的標題與按鈕（照順序）：\n${labels}` : ''].filter(Boolean).join('\n\n')
  return whole.length <= HELP_CHARS ? whole : `${whole.slice(0, HELP_CHARS)}\n…（後面省略）`
}

module.exports = { APP_SETTINGS, AXON_SETTINGS, SCOPE_NOTES, TOPICS, help }
