/**
 * AxonDeck - 主應用程式邏輯
 */

import './page-content.js'
if (window.electronAPI?.platform) {
  document.documentElement.dataset.platform = window.electronAPI.platform
}
import { DEFAULT_ASR_API_URL, DEFAULT_ASR_MODEL } from './api.js'
import { applyPlatformTexts } from './platform-texts.js'
import { applyKeyHints, platformWords } from './key-hint.js'
import { initCustomSelects, syncCustomSelects } from './custom-select.js'
import { paintIcons, setIcon, toolIcon } from './ws-tool-icons.js'
import { createListReorder } from './list-reorder.js'
import { initNavHistory, noteLocation } from './nav-history.js'
import { normalizeTheme } from '../../shared/app-themes.mjs'
import { initPageWindows, navigateToPage, pageOwner, isPageHost, notifyPageSettings, registerRetireGuard } from './page-windows.js'

applyPlatformTexts()
applyKeyHints()

/** @type {typeof import('./chat-page.js') | null} */
let chatPage = null
/** @type {typeof import('./si-layout.js') | null} */
let siLayout = null
/** @type {typeof import('./term-appearance-preview.js') | null} */
let termPreviewMod = null
/** @type {typeof import('./term-themes.js') | null} */
let termThemesMod = null

/** @returns {Promise<typeof import('./chat-page.js')>} */
async function loadChatPage() {
  if (!chatPage) chatPage = await import('./chat-page.js')
  return chatPage
}

/** @returns {Promise<typeof import('./si-layout.js')>} */
async function loadSiLayout() {
  if (!siLayout) siLayout = await import('./si-layout.js')
  return siLayout
}

function refreshTermPreviewIfPresent() {
  if (!document.getElementById('termAppearancePreview')) return
  const run = termPreviewMod
    ? Promise.resolve(termPreviewMod)
    : import('./term-appearance-preview.js').then((m) => { termPreviewMod = m; return m })
  void run.then((m) => m.refreshTermAppearancePreview())
}

/** @type {typeof import('./live-caption.js') | null} */
let liveCaption = null
/** @type {typeof import('./translate-page.js') | null} */
let translatePage = null
/** @type {typeof import('./transcribe.js') | null} */
let transcribePage = null
/** @type {typeof import('./quota-bar.js') | null} */
let quotaBar = null
/** @type {typeof import('./agy-page.js') | null} */
let agyPage = null
/** @type {typeof import('./terminal-page.js') | null} */
let terminalPage = null
/** @type {typeof import('./stt-page.js') | null} */
let sttPage = null
/** @type {typeof import('./sysmon-page.js') | null} */
let sysmonPage = null
let studioPage = null
/** @type {typeof import('./hands-page.js') | null} */
let handsPage = null
/** @type {typeof import('./axon-page.js') | null} */
let axonPage = null
/** @type {typeof import('./ccswitch-page.js') | null} */
let ccSwitchPage = null

/** 額度來源。只給「非 Electron 環境」的假 electronAPI 用，真值在 `src/main/usage/constants.js`。 */
const USAGE_PROVIDERS = ['claude-code', 'codex', 'antigravity', 'opencode-go', 'grok', 'ollama', 'commandcode']

/** @returns {Promise<typeof import('./live-caption.js')>} */
async function loadLiveCaption() {
  if (!liveCaption) {
    liveCaption = await import('./live-caption.js')
    liveCaption.initLiveCaption()
  }
  return liveCaption
}

/** @returns {Promise<typeof import('./translate-page.js')>} */
async function loadTranslatePage() {
  if (!translatePage) {
    translatePage = await import('./translate-page.js')
    translatePage.initTranslatePage()
  }
  return translatePage
}

/** @returns {Promise<typeof import('./transcribe.js')>} */
async function loadTranscribePage() {
  if (!transcribePage) {
    transcribePage = await import('./transcribe.js')
    transcribePage.initTranscribe()
  }
  return transcribePage
}

/** AI 頁主區底下那條訂閱額度。 @returns {Promise<typeof import('./quota-bar.js')>} */
async function loadQuotaBar() {
  if (!quotaBar) quotaBar = await import('./quota-bar.js')
  return quotaBar
}

/** @returns {Promise<typeof import('./agy-page.js')>} */
async function loadAgyPage() {
  if (!agyPage) agyPage = await import('./agy-page.js')
  return agyPage
}

/** @type {typeof import('./workspace-page.js') | null} */
let workspacePage = null
/** @returns {Promise<typeof import('./workspace-page.js')>} */
async function loadWorkspacePage() {
  if (!workspacePage) workspacePage = await import('./workspace-page.js')
  return workspacePage
}

/** @returns {Promise<typeof import('./terminal-page.js')>} */
async function loadTerminalPage() {
  if (!terminalPage) terminalPage = await import('./terminal-page.js')
  return terminalPage
}

/** @returns {Promise<typeof import('./stt-page.js')>} */
async function loadSttPage() {
  if (!sttPage) sttPage = await import('./stt-page.js')
  return sttPage
}

/** @returns {Promise<typeof import('./studio-page.js')>} */
async function loadStudioPage() {
  if (!studioPage) studioPage = await import('./studio-page.js')
  return studioPage
}

/** @returns {Promise<typeof import('./axon-page.js')>} */
async function loadAxonPage() {
  if (!axonPage) axonPage = await import('./axon-page.js')
  return axonPage
}

/** @returns {Promise<typeof import('./hands-page.js')>} */
async function loadHandsPage() {
  if (!handsPage) handsPage = await import('./hands-page.js')
  return handsPage
}

/** @returns {Promise<typeof import('./sysmon-page.js')>} */
async function loadSysmonPage() {
  if (!sysmonPage) sysmonPage = await import('./sysmon-page.js')
  return sysmonPage
}

/** @returns {Promise<typeof import('./ccswitch-page.js')>} */
async function loadCcSwitchPage() {
  if (!ccSwitchPage) ccSwitchPage = await import('./ccswitch-page.js')
  return ccSwitchPage
}

/** @type {typeof import('./explorer-page.js') | null} */
let explorerPage = null

/** @returns {Promise<typeof import('./explorer-page.js')>} */
async function loadExplorerPage() {
  if (!explorerPage) explorerPage = await import('./explorer-page.js')
  return explorerPage
}

/**
 * 用 App 自己的「檔案」頁開一個本機路徑，不叫系統檔案總管。
 * @param {string} full 絕對路徑
 * @param {'file' | 'dir'} [kind] 'file'＝進上一層並選起來；'dir'＝進這一層
 */
export async function openInFilesPage(full, kind = 'dir') {
  if (!full || typeof full !== 'string') return
  if (pageOwner && pageOwner !== 'explorer') return navigateToPage({ page: 'explorer', action: 'files', full, kind })
  const page = await loadExplorerPage()
  await page.openExplorerPath(full, kind)
}

export async function openFolderInWorkspace(full) {
  if (pageOwner && pageOwner !== 'chat') return navigateToPage({ page: 'chat', action: 'project', full })
  switchPage('chat')
  setSidebarMode('projects')
  await (await loadWorkspacePage()).openFolderAsProject(full)
}

/**
 * 網址留在 App 裡，在哪裡點就開在哪裡（main 的外連、終端機連結都走這裡）：
 * Agent（工作區）→ 專案瀏覽器分頁；對話／網頁版 AI → 右側瀏覽器；
 * 瀏覽器頁、Telegram、其他功能頁 → 瀏覽器頁的新分頁。三處同一個 partition。
 * @param {string} url http(s)
 * @param {string} [project] 指定專案（專案腳本開的網址）
 * @param {'' | 'browser' | 'tab'} [target] 'browser'＝從 Telegram 或 AI 頁以外點的，一律開在瀏覽器頁
 */
export async function openUrlInApp(url, project = '', target = '', sourceGuestId = 0) {
  // 擴充功能開的 chrome-extension:// 只能帶 'tab' 轉頁（main 的 validateRequest）
  const forward = target === 'tab' ? 'tab' : 'browser'
  if (pageOwner === 'browser' && !project) return (await import('./browser-page.js')).openInBrowserPage(url)
  if (pageOwner && pageOwner !== 'chat') return navigateToPage({ page: 'chat', action: 'browser', full: url, project, target: forward, sourceGuestId })
  if (target === 'tab' && Number.isInteger(sourceGuestId) && sourceGuestId > 0) {
    const source = [...document.querySelectorAll('#wsBrowserFrame webview')].find((guest) => {
      try { return guest.getWebContentsId() === sourceGuestId } catch { return false }
    })
    if (source?.dataset.projectId) project = source.dataset.projectId
  }
  if (target === 'tab' && !project) target = 'browser'
  const onChatPage = document.getElementById('page-chat')?.classList.contains('active')
  if (!project && (target === 'browser' || !onChatPage)) {
    return navigateToPage({ page: 'browser', action: 'browser', full: url, target: forward, sourceGuestId })
  }
  if (!project && chatPaneMode !== 'workspace') {
    return (await import('./chat-browser.js')).openChatBrowser(url)
  }
  switchPage('chat')
  await (await loadWorkspacePage()).openUrlInProject(url, project)
}

/** @type {typeof import('./hf-page.js') | null} */
let hfPage = null

/** @returns {Promise<typeof import('./hf-page.js')>} */
async function loadHfPage() {
  if (!hfPage) hfPage = await import('./hf-page.js')
  return hfPage
}

/**
 * 進「語音轉文字」頁。轉錄、錄音、即時字幕都在這一頁，
 * 所以進來就預熱字幕，離開這一頁才卸載。
 */
async function activateSttSubtab() {
  await loadTranscribePage()
  import('./recorder.js').then((m) => m.refreshRecorderPage())
  const live = await loadLiveCaption()
  live.prewarmEngine()
  import('./live-history.js').then((m) => { m.refreshLiveHistory(); m.refreshFileHistory() })
}

/** 預設 TTS 語音（與 main tts-voices.js 對齊） */
export const DEFAULT_TTS_VOICES = {
  'zh-TW': 'zh-TW-HsiaoChenNeural',
  'zh-CN': 'zh-CN-XiaoxiaoNeural',
  en: 'en-US-AvaNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural'
}

// ===== Electron API Fallback =====
// 在純瀏覽器環境開發時提供 fallback
export const electronAPI = window.electronAPI || {
  store: {
    get: async (key, defaultValue) => {
      try {
        const value = localStorage.getItem(key)
        return value ? JSON.parse(value) : defaultValue
      } catch {
        return defaultValue
      }
    },
    set: async (key, value) => {
      localStorage.setItem(key, JSON.stringify(value))
      return true
    }
  },
  subtitle: {
    show: async () => console.log('[Dev Mode] subtitle:show'),
    close: async () => console.log('[Dev Mode] subtitle:close'),
    update: async (text) => console.log('[Dev Mode] subtitle:update', text),
    onTextUpdate: () => {},
    onClosed: () => {}
  },
  models: {
    status: async () => ({ models: {}, root: '(僅 Electron 環境可用)' }),
    download: async () => { throw new Error('僅 Electron 環境可用') },
    cancel: async () => true,
    delete: async () => ({ models: {}, root: '' }),
    openFolder: async () => '',
    onProgress: () => {}
  },
  engine: {
    acquire: async () => ({ ok: true, asrLoaded: false, llmLoaded: false, warnings: [] }),
    release: async () => ({ ok: true }),
    status: async () => ({ users: {}, asrLoaded: false, llmLoaded: false })
  },
  localAsr: {
    transcribe: async () => { throw new Error('僅 Electron 環境可用') }
  },
  usage: {
    load: async () => ({ ok: true, data: {
      accounts: USAGE_PROVIDERS.map((provider, order) => ({
        id: provider,
        provider,
        accountName: provider,
        planName: provider,
        status: 'disconnected',
        accuracy: 'estimated',
        lastUpdated: new Date(0).toISOString(),
        windows: [],
        notes: '僅 Electron 環境可同步',
        order
      })),
      settings: {
        visibleProviders: [...USAGE_PROVIDERS],
        providerOrder: [...USAGE_PROVIDERS],
        bar: { kinds: ['rolling-5h', 'weekly', 'monthly'], showReset: true, showPlan: false, compact: false, hideDisconnected: false, showLastSync: true }
      },
      lastSyncedAt: null,
      diagnostics: []
    } }),
    sync: async () => ({ ok: false, error: { code: 'ELECTRON_ONLY', message: '僅 Electron 環境可同步' } }),
    saveSettings: async (settings) => ({ ok: true, data: { ...(await electronAPI.usage.load()).data, settings } })
  },
  agy: {
    status: async () => ({ ok: true, data: {
      running: false,
      host: '127.0.0.1',
      port: 8788,
      uptimeMs: 0,
      activeRequests: 0,
      baseUrl: 'http://127.0.0.1:8788/v1',
      apiKey: '',
      logBodies: false,
      credential: { connected: false, tier: '', code: 'ELECTRON_ONLY', message: '僅 Electron 環境可用' },
      db: { ready: false, lastError: '' }
    } }),
    start: async () => ({ ok: false, error: { code: 'ELECTRON_ONLY', message: '僅 Electron 環境可用' } }),
    stop: async () => ({ ok: false, error: { code: 'ELECTRON_ONLY', message: '僅 Electron 環境可用' } }),
    saveSettings: async () => ({ ok: false, error: { code: 'ELECTRON_ONLY', message: '僅 Electron 環境可用' } }),
    regenerateKey: async () => ({ ok: false, error: { code: 'ELECTRON_ONLY', message: '僅 Electron 環境可用' } }),
    logs: async () => ({ ok: true, data: { logs: [], total: 0 } }),
    stats: async () => ({ ok: true, data: {
      summary: { requests: 0, success: 0, errors: 0, input: 0, output: 0, thought: 0, cached: 0 },
      hourly: [], daily: [], models: []
    } }),
    clearLogs: async () => ({ ok: true, data: { ok: true } })
  },
  chat: {
    list: async () => [],
    get: async () => null,
    create: async () => ({ id: 'dev', title: '新對話', createdAt: 0, updatedAt: 0, messages: [] }),
    delete: async () => true,
    rename: async () => true,
    send: async () => ({ ok: false, error: '僅 Electron 環境可用' }),
    abort: async () => true,
    image: async () => '',
    onDelta: () => () => {}
  },
  translate: async (text) => text,
  tts: {
    listVoices: async () => ({
      langs: Object.keys(DEFAULT_TTS_VOICES),
      voicesByLang: {},
      defaults: { ...DEFAULT_TTS_VOICES }
    }),
    synthesize: async () => { throw new Error('僅 Electron 環境可用') },
    cancel: async () => true
  },
  window: {
    minimize: async () => true,
    toggleMaximize: async () => false,
    close: async () => true,
    isMaximized: async () => false,
    onMaximized: () => () => {}
  },
  system: {
    gpuCapability: async () => ({
      ok: false,
      name: '',
      vramMiB: 0,
      reason: '僅 Electron 環境',
      hasCudaRuntime: false,
      hasVulkan: false,
      canInstallCuda: false,
      backends: []
    }),
    refreshGpuCapability: async () => ({
      ok: false,
      name: '',
      vramMiB: 0,
      reason: '僅 Electron 環境',
      hasCudaRuntime: false,
      canInstallCuda: false,
      backends: []
    }),
    installCudaEnv: async () => ({ ok: false, message: '僅 Electron 環境' }),
    onCudaInstallProgress: () => () => {}
  },
  explorer: {
    bootstrap: async () => ({ lastPath: '', view: 'list', places: [], drives: [] }),
    saveState: async () => ({ lastPath: '', view: 'list' }),
    listDrives: async () => [],
    listDir: async () => ({ path: '', entries: [], truncated: false }),
    preview: async () => ({ path: '', image: '', tooLarge: false, size: 0 }),
    createEntry: async () => { throw new Error('僅 Electron 環境可用') },
    renameEntry: async () => { throw new Error('僅 Electron 環境可用') },
    removeEntry: async () => { throw new Error('僅 Electron 環境可用') },
    openPath: async () => true,
    copyImage: async () => { throw new Error('僅 Electron 環境可用') },
    setClipboard: async () => ({ count: 0, mode: 'copy' }),
    paste: async () => ({ paths: [] }),
    watch: async () => ({ watching: false, path: '' }),
    unwatch: async () => true,
    uffsStatus: async () => ({
      installed: false,
      version: '',
      daemon: { running: false, warming: false, drives: 0, records: 0 },
      broker: { present: false, installed: false }
    }),
    uffsSearch: async () => ({ hits: [], truncated: false, warming: false }),
    uffsCancel: async () => true,
    folderSize: async () => ({ bytes: 0, files: 0, dirs: 0, incomplete: false, cancelled: false }),
    folderSizeCancel: async () => true,
    dirSizes: async () => ({ cancelled: false }),
    dirSizesCancel: async () => true,
    onDirSizesProgress: () => () => {},
    onChanged: () => () => {},
    onUffsProgress: () => () => {},
    onFolderSizeProgress: () => () => {}
  }
}

// ===== 設定 =====

const SETTING_DEFAULTS = {
  /** @type {'cloud'|'local'} */
  translator: 'local',
  /** 即時字幕：bilingual 雙語｜translation 僅翻譯 */
  captionDisplayMode: 'bilingual',
  /** 雲端翻譯＝聊天供應商清單裡的一組（設定 → 模型設定），模型在翻譯頁上方選 */
  chatProviders: [],
  translateProviderId: '',
  translateModelId: '',
  /** @type {'local'|'cloud'} */
  asrEngine: 'local',
  asrApiUrl: DEFAULT_ASR_API_URL,
  asrApiKey: '',
  asrModelId: DEFAULT_ASR_MODEL,
  /** 多組雲端 ASR 設定，每組底下可以有好幾顆轉錄模型（功能頁的選單就是從這裡長出來的） */
  asrClouds: [],
  ttsVoices: { ...DEFAULT_TTS_VOICES },
  /** 語速百分比偏移 -50…100 */
  ttsRate: 0,
  /** @type {'linguaforge08q4'|'indextranslate2b'} */
  localTranslateModel: 'linguaforge08q4',
  /** 本地 ASR 模型：qwen3asr（sherpa，CPU）/ qwen3asrgpu（llama-server，GPU） */
  asrModelKey: 'qwen3asr',
  /** 語音輸入：全域右 Alt 的總開關（同時決定要不要開麥克風與鍵盤 hook） */
  dictationEnabled: false,
  /** 語音輸入原音收音：關閉瀏覽器回音消除與降噪，保留英文高頻子音（耳機／好麥克風推薦） */
  dictationRawMic: false,
  /** 語音輸入的整理模型：''（不整理）／`local:<key>`／`cloud:<供應商 id>:<模型 id>` */
  dictationLlm: ''
}

/** 預設本地 ASR 模型 key（實際用哪顆由 main 讀 `asrModelKey` 決定） */
export const ASR_MODEL_KEY = 'qwen3asr'

/** 本地 ASR 模型 key 白名單（順序：推薦在前） */
export const ASR_MODEL_KEYS = ['qwen3asr', 'qwen3asrgpu']

/** 本地翻譯模型 key 白名單（順序：推薦在前） */
export const LLM_MODEL_KEYS = ['linguaforge08q4', 'indextranslate2b']

const LLM_KEY_SET = new Set(LLM_MODEL_KEYS)

/**
 * @param {unknown} v
 * @returns {'cloud'|'local'}
 */
function normalizeTranslator(v) {
  return v === 'cloud' ? 'cloud' : 'local'
}

/**
 * @param {unknown} v
 * @returns {'local'|'cloud'}
 */
function normalizeAsrEngine(v) {
  return v === 'cloud' ? 'cloud' : 'local'
}

/**
 * @param {unknown} v
 * @returns {number}
 */
function normalizeTtsRate(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.max(-50, Math.min(100, Math.round(n)))
}

/**
 * @param {unknown} v
 * @returns {'linguaforge08q4'|'indextranslate2b'}
 */
function normalizeLocalTranslateModel(v) {
  return LLM_KEY_SET.has(/** @type {string} */ (v))
    ? /** @type {'linguaforge08q4'|'indextranslate2b'} */ (v)
    : 'linguaforge08q4'
}

/**
 * @param {unknown} v
 * @returns {'qwen3asr'|'qwen3asrgpu'}
 */
function normalizeAsrModelKey(v) {
  return v === 'qwen3asrgpu' ? 'qwen3asrgpu' : 'qwen3asr'
}

/**
 * 解析實際應檢查／使用的本地翻譯模型 key（選中未下載時 fallback 到任一已下載的）
 * @param {{ localTranslateModel?: string }} settings
 * @param {Record<string, { downloaded?: boolean }>|null|undefined} modelsMap
 * @returns {string}
 */
export function resolveTranslateModelKey(settings, modelsMap) {
  const preferred = normalizeLocalTranslateModel(settings?.localTranslateModel)
  if (modelsMap?.[preferred]?.downloaded) return preferred
  for (const k of LLM_MODEL_KEYS) {
    if (modelsMap?.[k]?.downloaded) return k
  }
  return preferred
}

/**
 * 一次取得所有設定
 * @returns {Promise<typeof SETTING_DEFAULTS>}
 */
export async function getSettings() {
  const entries = await Promise.all(
    Object.entries(SETTING_DEFAULTS).map(async ([key, def]) => [
      key,
      await electronAPI.store.get(key, def)
    ])
  )
  const raw = Object.fromEntries(entries)
  return {
    ...raw,
    translator: normalizeTranslator(raw.translator),
    asrEngine: normalizeAsrEngine(raw.asrEngine),
    ttsRate: normalizeTtsRate(raw.ttsRate),
    ttsVoices: raw.ttsVoices || { ...DEFAULT_TTS_VOICES },
    localTranslateModel: normalizeLocalTranslateModel(raw.localTranslateModel),
    asrModelKey: normalizeAsrModelKey(raw.asrModelKey),
    chatProviders: Array.isArray(raw.chatProviders) ? raw.chatProviders : [],
    asrClouds: Array.isArray(raw.asrClouds) ? raw.asrClouds : []
  }
}

// ===== DOM 元素 =====
const navItems = document.querySelectorAll('.nav-tab')
// 手勢會動滑鼠又開著鏡頭：在哪一頁都要看得出來開著
window.electronAPI?.hands?.onLive?.((on) => {
  document.querySelector('.settings-nav-item[data-section="hands"]')?.classList.toggle('is-recording', on)
  const nav = document.querySelector('.nav-tab[data-page="settings"]')
  if (!nav) return
  nav.classList.toggle('is-recording', on)
  nav.title = on ? '設定（手勢滑鼠開著）' : '設定（右鍵開獨立視窗）'
})
const pages = document.querySelectorAll('.page')
const ttsRateInput = document.getElementById('ttsRateInput')
const ttsRateLabel = document.getElementById('ttsRateLabel')
const toast = document.getElementById('toast')

// ===== 初始化 =====
document.addEventListener('DOMContentLoaded', async () => {
  if (!isPageHost) initCustomSelects()
  // 導覽列的圖示與順序要在第一次畫面前就位，不等主題讀完
  initNavigation()
  await initTheme()
  initWindowControls()
  initPageWindows({ switchPage, openSettingsPage, openInFilesPage, openFolderInWorkspace, openUrlInApp, cooldown: cooldownPage,
    settingsChanged: () => {
      void initTheme()
      document.dispatchEvent(new CustomEvent('settings-changed'))
      window.dispatchEvent(new CustomEvent('axondeck:term-appearance'))
    } })
  if (!isPageHost) bindSettingsControls()
  if (!pageOwner || pageOwner === 'chat') {
    void initSidebarResize()
    initSidebarModes()
    const chat = await loadChatPage()
    chat.initChatPage()
    if (!pageOwner) {
      chat.refreshChatPage()
      loadTerminalPage().then((m) => m.refreshTerminalPage())
    }
  }
  if (!isPageHost) initNavHistory()
  if (isPageHost || !pageOwner) {
    /** 常駐外殼負責播放排程 Edge TTS 提醒與 Axon 語音朗讀，避免多頁重複播 */
    let activeSpeakAudio = null
    let activeSpeakUrl = ''
    electronAPI.axon?.onSpeakAudio?.(({ mime, data }) => {
      if (!data) return
      try {
        if (activeSpeakAudio) { activeSpeakAudio.pause(); activeSpeakAudio = null }
        if (activeSpeakUrl) { URL.revokeObjectURL(activeSpeakUrl); activeSpeakUrl = '' }
        const raw = atob(data)
        const bytes = new Uint8Array(raw.length)
        for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
        activeSpeakUrl = URL.createObjectURL(new Blob([bytes], { type: mime || 'audio/mpeg' }))
        const audio = new Audio(activeSpeakUrl)
        activeSpeakAudio = audio
        const cleanup = () => {
          if (activeSpeakUrl) { URL.revokeObjectURL(activeSpeakUrl); activeSpeakUrl = '' }
          if (activeSpeakAudio === audio) activeSpeakAudio = null
        }
        audio.addEventListener('ended', cleanup)
        audio.addEventListener('error', cleanup)
        void audio.play().catch(cleanup)
      } catch { /* 略過播放錯誤 */ }
    })
    electronAPI.axon?.onSettingsSync?.(() => {
      void initTheme()
      notifyPageSettings()
    })
  }
  // 終端機跟聊天共用這一頁：側欄的終端機清單啟動時就要接上（動態 import，不卡啟動）
  // 語音輸入的熱鍵是全域的，停在哪一頁都要收得到 → 啟動就掛，不等使用者切過去
  import('./dictation.js')
    .then((m) => m.initDictation())
    .catch((err) => console.warn('[語音輸入] 初始化失敗:', err))
  if (pageOwner && !isPageHost) {
    await electronAPI.pages.ready()
  }
})

// ===== 主題管理 =====

/** 設定頁主題卡片的選取狀態（radiogroup：只有選中那張在 Tab 順序裡） */
function paintThemePicker(theme) {
  document.querySelectorAll('#themePicker .theme-card').forEach((card) => {
    const on = card.dataset.value === theme
    card.setAttribute('aria-checked', on ? 'true' : 'false')
    card.tabIndex = on ? 0 : -1
  })
}

/**
 * @param {string} theme
 */
function applyTheme(theme) {
  const t = normalizeTheme(theme)
  document.documentElement.setAttribute('data-theme', t)
  paintThemePicker(t)
  refreshTermPreviewIfPresent()
  void syncPets(t)
}

/** 有動畫角色的主題：選到才載那支模組 */
const PET_THEMES = {
  deepseek: () => import('./deepseek-pets.js'),
  nailong: () => import('./nailong-pets.js'),
}
let petsLoaded = false

/** 沒選過有角色的主題就什麼都不載；選過再換走要通知它拆掉 @param {string} theme */
async function syncPets(theme) {
  if (!PET_THEMES[theme] && !petsLoaded) return
  petsLoaded = true
  try {
    const [{ syncThemePets }, pets] = await Promise.all([import('./theme-pets.js'), PET_THEMES[theme]?.()])
    // 載入途中又換了主題就不掛，交給後面那次
    if (document.documentElement.getAttribute('data-theme') === theme) syncThemePets(pets?.default ?? null)
  } catch (err) {
    console.warn('[theme] 主題角色載入失敗', err)
  }
}

async function initTheme() {
  applyTheme(await electronAPI.store.get('theme', 'dark'))
}

/**
 * 即時套用主題（設定頁主題卡片）
 * @param {string} value
 */
async function onThemePick(value) {
  const t = normalizeTheme(value)
  applyTheme(t)
  await electronAPI.store.set('theme', t)
  notifyPageSettings()
}

/** 只綁一次：點卡片套用，方向鍵在卡片間移動並套用（radiogroup 的標準鍵盤行為） */
function initThemePicker() {
  const picker = document.getElementById('themePicker')
  if (!picker) return
  const cards = () => [...picker.querySelectorAll('.theme-card')]
  picker.addEventListener('click', (event) => {
    const card = event.target.closest('.theme-card')
    if (card) void onThemePick(card.dataset.value)
  })
  picker.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    const list = cards()
    const index = list.indexOf(document.activeElement)
    if (!step || index < 0) return
    event.preventDefault()
    const next = list[(index + step + list.length) % list.length]
    next.focus()
    void onThemePick(next.dataset.value)
  })
}

// ===== 視窗與啟動（跟主題一樣即時套用，不用按儲存）=====

/** 只綁一次，之後每次進設定頁只重讀值 */
let startupBound = false

async function loadStartupSettings() {
  const trayInput = document.getElementById('closeToTrayInput')
  const loginInput = document.getElementById('startAtLoginInput')
  const hint = document.getElementById('startupHint')
  if (!trayInput || !loginInput) return

  trayInput.checked = (await electronAPI.store.get('closeToTray', true)) !== false

  // 開機自啟動的真相在 OS，不是 store：使用者可能在工作管理員直接停用
  const startup = await electronAPI.system?.getStartup?.().catch(() => null)
  loginInput.checked = startup?.openAtLogin === true
  loginInput.disabled = startup?.supported !== true
  if (hint) {
    hint.classList.toggle('hidden', startup?.supported === true)
    hint.textContent = startup?.supported === true ? '' : '開發模式不註冊開機自啟動。'
  }

  if (startupBound) return
  startupBound = true

  trayInput.addEventListener('change', async () => {
    await electronAPI.store.set('closeToTray', trayInput.checked)
    showToast(trayInput.checked ? '關閉視窗後會留在系統匣' : '關閉視窗會結束 AxonDeck')
  })

  loginInput.addEventListener('change', async () => {
    const want = loginInput.checked
    const result = await electronAPI.system?.setStartup?.(want).catch(() => null)
    // 寫入失敗（權限／政策）就把勾勾轉回實際狀態，不要讓 UI 說謊
    loginInput.checked = result?.openAtLogin === true
    if (loginInput.checked !== want) showToast('開機自動啟動設定失敗', 'error')
    else showToast(want ? '已設定開機自動啟動' : '已取消開機自動啟動')
  })
}

// ===== 終端機外觀（設定 → 外觀；跟主題一樣即時套用，不用按儲存）=====

/** 只綁一次，之後每次進設定頁只重讀值 */
let termAppearanceBound = false

/** 目前存著的桌布檔名（換圖時要交給 main 把舊的刪掉） */
let termBgName = ''

/** 改完就叫終端機頁重讀（它自己去跟 main 要 data: URI） */
function notifyTermAppearance() {
  window.dispatchEvent(new CustomEvent('axondeck:term-appearance'))
  notifyPageSettings()
  refreshTermPreviewIfPresent()
}

/**
 * 背景圖兩列只在「自訂」主題時展開。
 * @param {string} theme
 */
function paintTermBgState(theme) {
  const rows = document.getElementById('termCustomRows')
  const nameEl = document.getElementById('termBgName')
  if (rows) rows.hidden = theme !== termThemesMod?.CUSTOM_TERM_THEME
  if (nameEl) nameEl.textContent = termBgName ? '已設定，按「選擇圖片」可以換一張' : '還沒有圖片，按「選擇圖片」挑一張'
}

async function loadTermAppearanceSettings() {
  const select = /** @type {HTMLSelectElement | null} */ (document.getElementById('termThemeSelect'))
  const pickBtn = document.getElementById('termBgPickBtn')
  const opacity = /** @type {HTMLInputElement | null} */ (document.getElementById('termBgOpacityInput'))
  const opacityLabel = document.getElementById('termBgOpacityLabel')
  if (!select || !opacity) return

  if (!termThemesMod) termThemesMod = await import('./term-themes.js')
  const { TERM_THEMES, DEFAULT_TERM_THEME, DEFAULT_TERM_BG_OPACITY, MIN_TERM_BG_OPACITY } = termThemesMod
  if (!select.options.length) {
    for (const [key, preset] of Object.entries(TERM_THEMES)) {
      const option = document.createElement('option')
      option.value = key
      option.textContent = preset.label
      select.appendChild(option)
    }
  }
  select.value = await electronAPI.store.get('termTheme', DEFAULT_TERM_THEME)
  // options 是這裡才填的，外面那次 syncCustomSelects 還沒東西可包
  syncCustomSelects()
  termBgName = String(await electronAPI.store.get('termBgImage', '') || '')
  // 跟 `normalizeAppearance` 同一套：舊設定裡低於下限的（含 0）當成沒設定過
  const saved = Math.round(Number(await electronAPI.store.get('termBgOpacity', DEFAULT_TERM_BG_OPACITY)))
  opacity.value = String(Number.isFinite(saved) && saved >= MIN_TERM_BG_OPACITY ? Math.min(100, saved) : DEFAULT_TERM_BG_OPACITY)
  if (opacityLabel) opacityLabel.textContent = `${opacity.value}%`
  paintTermBgState(select.value)
  refreshTermPreviewIfPresent()

  if (termAppearanceBound) return
  termAppearanceBound = true

  select.addEventListener('change', async () => {
    paintTermBgState(select.value)
    await electronAPI.store.set('termTheme', select.value)
    notifyTermAppearance()
  })
  // 拖曳中就先看到效果，放開才寫進 store（拖一次會觸發幾十個 input）
  opacity.addEventListener('input', () => {
    if (opacityLabel) opacityLabel.textContent = `${opacity.value}%`
    refreshTermPreviewIfPresent()
  })
  opacity.addEventListener('change', async () => {
    await electronAPI.store.set('termBgOpacity', Number(opacity.value))
    notifyTermAppearance()
  })
  pickBtn?.addEventListener('click', async () => {
    // 路徑不從這裡送：main 開系統對話框、複製檔案，只回一個檔名
    const result = await electronAPI.terminal.pickBackground(termBgName)
    if (!result?.ok) {
      if (result?.error?.message) showToast(result.error.message, 'error')
      return
    }
    if (!result.data) return
    termBgName = String(result.data)
    await electronAPI.store.set('termBgImage', termBgName)
    paintTermBgState(select.value)
    notifyTermAppearance()
    showToast('終端機背景圖已更新')
  })
}

// ===== 應用程式內更新（設定 → 基本）=====

/** 只綁一次；狀態由 main 主動推播，這裡只負責畫 */
let updateBound = false

/**
 * @param {{state: string, version: string, percent: number, message: string, currentVersion: string, autoUpdate: boolean}|null} st
 */
function renderUpdateStatus(st) {
  const versionEl = document.getElementById('updateVersion')
  const statusEl = document.getElementById('updateStatus')
  const checkBtn = document.getElementById('updateCheckBtn')
  const installBtn = document.getElementById('updateInstallBtn')
  const autoInput = /** @type {HTMLInputElement|null} */ (document.getElementById('autoUpdateInput'))
  if (!versionEl || !statusEl || !checkBtn || !installBtn) return

  if (versionEl && st?.currentVersion) versionEl.textContent = `目前版本 v${st.currentVersion}`
  if (autoInput && typeof st?.autoUpdate === 'boolean') autoInput.checked = st.autoUpdate
  statusEl.textContent = st?.message || ''
  const busy = st?.state === 'checking' || st?.state === 'downloading'
  checkBtn.disabled = busy || st?.state === 'unsupported'
  // Linux 目錄版／沒有 pkexec 的 deb、rpm 不能在 App 內套用：按鈕改成開下載頁（Windows 沒有 manual，行為不變）
  checkBtn.textContent = st?.state === 'checking' ? '檢查中…' : st?.state === 'available' ? (st?.manual ? '前往下載頁' : '下載更新') : '檢查更新'
  installBtn.classList.toggle('hidden', st?.state !== 'downloaded')
  if (autoInput) autoInput.disabled = st?.state === 'unsupported'
  // 只能自己下載來裝的版本（沒簽章的 Mac、Linux 目錄版）沒有自動下載可開
  autoInput?.closest('.setting-row')?.classList.toggle('hidden', st?.manual === true)
}

async function loadUpdateSettings() {
  const checkBtn = document.getElementById('updateCheckBtn')
  const installBtn = document.getElementById('updateInstallBtn')
  const autoInput = /** @type {HTMLInputElement|null} */ (document.getElementById('autoUpdateInput'))
  if (!checkBtn || !installBtn || !autoInput) return

  renderUpdateStatus(await electronAPI.update?.status?.().catch(() => null))

  if (updateBound) return
  updateBound = true

  electronAPI.update?.onStatus?.(renderUpdateStatus)

  autoInput.addEventListener('change', async () => {
    await electronAPI.store.set('autoUpdate', autoInput.checked)
    showToast(autoInput.checked ? '有新版本會自動下載' : '已改為手動檢查更新')
  })

  checkBtn.addEventListener('click', async () => {
    renderUpdateStatus(await electronAPI.update?.check?.().catch(() => null))
  })

  installBtn.addEventListener('click', async () => {
    installBtn.disabled = true
    const ok = await electronAPI.update?.install?.().catch(() => false)
    if (ok !== true) {
      installBtn.disabled = false
      showToast(ok === 'unsaved' ? '編輯視窗還有沒儲存的修改，處理完再更新' : '安裝失敗，請重新檢查更新', 'error')
    }
  })
}

// ===== 視窗控制（frameless）=====

function initWindowControls() {
  const win = electronAPI.window
  if (!win) return

  document.getElementById('winMin')?.addEventListener('click', () => win.minimize())
  document.getElementById('winClose')?.addEventListener('click', () => win.close())

  const maxBtn = document.getElementById('winMax')
  const syncMax = (maximized) => {
    document.body.classList.toggle('is-maximized', !!maximized)
    if (maxBtn) {
      maxBtn.textContent = maximized ? '❐' : '□'
      maxBtn.setAttribute('aria-label', maximized ? '還原' : '最大化')
      maxBtn.title = maximized ? '還原' : '最大化'
    }
  }
  maxBtn?.addEventListener('click', async () => {
    const m = await win.toggleMaximize()
    syncMax(m)
  })
  win.isMaximized?.().then(syncMax).catch(() => {})
  win.onMaximized?.(syncMax)

  // 雙擊 drag spacer 切換最大化
  const toggleMax = () => maxBtn?.click()
  document.querySelector('.header-drag-spacer')?.addEventListener('dblclick', toggleMax)
  // 點 logo 用系統瀏覽器開專案的 GitHub
  document.querySelector('.brand-link')?.addEventListener('click', (event) => {
    event.preventDefault()
    const href = /** @type {HTMLAnchorElement} */ (event.currentTarget).href
    void electronAPI.workspace?.openExternal?.(href)
  })
}

// ===== 分頁導航 =====

const NAV_ORDER_KEY = 'navOrder'
/** 拖完放開的那一下也會觸發 click，不能順便切頁 */
let navSuppressClickUntil = 0

const navReorder = createListReorder({
  getList: () => document.querySelector('.header-nav'),
  itemSelector: '.nav-tab',
  ignoreSelector: 'input',
  axis: 'x',
  onCommit: () => {
    navSuppressClickUntil = performance.now() + 250
    const order = [...document.querySelectorAll('.header-nav .nav-tab')].map((el) => el.dataset.page)
    try {
      localStorage.setItem(NAV_ORDER_KEY, JSON.stringify(order))
    } catch {
      // 沒有 storage 就只是這次有效
    }
  }
})

/** 照上次拖好的順序排；存檔裡不認得的頁略過，存檔之後才新加的頁排在它原本前一顆的後面 */
function applyNavOrder() {
  let saved = []
  try {
    saved = JSON.parse(localStorage.getItem(NAV_ORDER_KEY) || '[]')
  } catch {
    saved = []
  }
  if (!Array.isArray(saved)) return
  const nav = document.querySelector('.header-nav')
  const byPage = new Map([...navItems].map((el) => [el.dataset.page, el]))
  for (const page of [...saved].reverse()) {
    const el = typeof page === 'string' ? byPage.get(page) : undefined
    if (el) nav.prepend(el)
  }
  // navItems 是 HTML 原本的順序
  ;[...navItems].forEach((el, index) => {
    if (index === 0 || saved.includes(el.dataset.page)) return
    navItems[index - 1].after(el)
  })
}

function initNavigation() {
  navItems.forEach(item => {
    item.dataset.id = item.dataset.page
    const slot = item.querySelector('.nav-icon[data-icon]')
    const icon = slot && toolIcon(slot.dataset.icon)
    if (icon) slot.appendChild(icon)
    item.addEventListener('click', () => {
      if (performance.now() < navSuppressClickUntil) return
      switchPage(item.dataset.page)
    })
    item.title = `${item.getAttribute('aria-label')}（右鍵開獨立視窗）`
    item.addEventListener('contextmenu', (event) => {
      if (!electronAPI.pages) return
      event.preventDefault()
      void navigateToPage({ page: item.dataset.page }, true)
    })
    item.addEventListener('pointerdown', navReorder.onPointerDown)
    item.addEventListener('keydown', navReorder.onKeydown)
  })
  applyNavOrder()
  // 每個功能頁各有一排導覽鈕：別頁拖過順序，這頁也跟著排，切頁才不會跳
  window.addEventListener('storage', (event) => { if (event.key === NAV_ORDER_KEY) applyNavOrder() })
  paintIcons()
  document.querySelectorAll('.settings-nav-item .nav-icon[data-icon]').forEach((slot) => {
    const icon = toolIcon(/** @type {HTMLElement} */ (slot).dataset.icon)
    if (icon) slot.appendChild(icon)
  })
  // AI 頁側欄的 Local／ChatGPT／Gemini／Claude／Grok／Arena 也用同一套圖示
  document.querySelectorAll('#chatPanel .nav-icon[data-icon]').forEach((slot) => {
    const icon = toolIcon(/** @type {HTMLElement} */ (slot).dataset.icon)
    if (icon) slot.appendChild(icon)
  })
}

/** Telegram、Arena 沒有導覽鈕，獨立視窗的標題列要自己放頁名（別頁靠自己那顆導覽鈕） @param {'telegram'|'arena'} page */
function showPopupName(page) {
  const nav = document.querySelector('.header-nav')
  if (!nav || nav.querySelector('.popup-name')) return
  const name = document.createElement('span')
  name.className = 'popup-name'
  const icon = toolIcon(page)
  if (icon) name.append(icon)
  name.append(page === 'telegram' ? 'Telegram' : 'Arena')
  nav.append(name)
}

/**
 * 聊天與工作區共用同一頁：主區要顯示哪一個由最後點選的側欄項目決定。
 * 'chat'＝對話主區、'workspace'＝工作區主區（分頁列＋終端機／編輯器／瀏覽器）、
 * 'web'＝AI 網頁版（ChatGPT／Gemini／Claude／Grok，見 ai-web-page.js）、
 * 'telegram'＝Telegram（telegram-page.js）。
 * 切分頁時保持原樣，不重置。
 * @type {'chat' | 'workspace' | 'web' | 'telegram'}
 */
let chatPaneMode = 'chat'
/** 主區真的換過一次就加一。晚回來的對話載入用這個判斷自己是不是舊的。 */
let chatPaneEpoch = 0

export function getChatPaneMode() {
  return chatPaneMode
}

export function getChatPaneEpoch() {
  return chatPaneEpoch
}

/**
 * 切換聊天頁的主區（對話／工作區）。
 * DOM 的切換是同步的——呼叫端（點側欄項目、設定頁 CLI 版本的更新按鈕）要先切再操作，
 * xterm 的 fit 才量得到尺寸；模組載入與清單重讀是背景跑。
 * @param {'chat' | 'workspace' | 'web'} mode
 */
/** 側欄寬度可拖：終端機吃的是 term-host 的 ResizeObserver，不必另外通知 */

async function initSidebarResize() {
  const { initResizer } = await import('./pane-resize.js')
  initResizer({
    handleId: 'chatSidebarResizer',
    panelSelector: '.chat-sidebar',
    cssVar: '--chat-sidebar-w',
    storageKey: 'chatSidebarWidth'
  })
  initResizer({
    handleId: 'wsRightResizer',
    panelSelector: '.ws-right',
    cssVar: '--ws-right-w',
    storageKey: 'wsRightWidth',
    invert: true
  })
}

/**
 * 側欄上面三顆鈕：決定下面列的是專案／對話／終端機。
 * 兩個清單容器（終端機清單併在專案面板下半），切換只 toggle `hidden`，
 * 既有的 chat-page／terminal-page 一行都不用改。
 */
const SIDEBAR_PANELS = {
  projects: 'projPanel',
  chats: 'chatPanel'
}

/**
 * @param {'projects' | 'chats'} mode
 */
export function setSidebarMode(mode) {
  if (!SIDEBAR_PANELS[mode]) return
  document.querySelectorAll('.sidebar-mode').forEach((btn) => {
    const on = /** @type {HTMLElement} */ (btn).dataset.mode === mode
    btn.classList.toggle('active', on)
    btn.setAttribute('aria-selected', on ? 'true' : 'false')
  })
  for (const [key, id] of Object.entries(SIDEBAR_PANELS)) {
    const panel = document.getElementById(id)
    if (panel) panel.hidden = key !== mode
  }
  try {
    localStorage.setItem('chatSidebarMode', mode)
  } catch {
    // 沒有 storage 就只是這次有效
  }
  if (mode === 'projects') loadWorkspacePage().then((m) => m.refreshWorkspacePage())
}

function initSidebarModes() {
  document.querySelectorAll('.sidebar-mode').forEach((btn) => {
    btn.addEventListener('click', () => {
      setSidebarMode(/** @type {'projects'|'chats'} */ (/** @type {HTMLElement} */ (btn).dataset.mode))
    })
  })
  let saved = ''
  try {
    saved = localStorage.getItem('chatSidebarMode') || ''
  } catch {
    saved = ''
  }
  // 舊版存過 'terminals'：終端機已併進專案面板；'browser' 已搬成獨立的瀏覽器頁
  if (saved === 'terminals') saved = 'projects'
  setSidebarMode(/** @type {'projects'|'chats'} */ (
    SIDEBAR_PANELS[saved] ? saved : 'chats'
  ))
}

/**
 * 離開 Browser／Telegram 不用 display:none：webview 會丟掉畫好的圖塊，切回來整頁重畫（毛玻璃多的網站最長一幀 50–110ms）。
 * 改成凍結在原位置、原尺寸（含 is-browser 才有的 padding）透明疊到底下，切回來尺寸不變、直接接著畫。
 * @param {HTMLElement} main
 * @param {boolean} show
 */
function parkPane(main, show) {
  if (show) {
    main.classList.remove('hidden', 'is-parked')
    main.style.cssText = ''
    main.inert = false
    return
  }
  if (main.classList.contains('hidden') || main.classList.contains('is-parked')) return
  const box = main.getBoundingClientRect()
  const holder = /** @type {HTMLElement | null} */ (main.offsetParent)
  const origin = holder?.getBoundingClientRect()
  const { padding, gap } = getComputedStyle(main)
  Object.assign(main.style, {
    left: `${box.left - (origin?.left || 0) - (holder?.clientLeft || 0)}px`,
    top: `${box.top - (origin?.top || 0) - (holder?.clientTop || 0)}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    padding,
    gap
  })
  main.classList.add('is-parked')
  main.inert = true
}

/** 點過 Telegram 才載它的程式；之後每次換主區都告訴它看不看得到（閒置釋放、記聊天室都看這個） */
let telegramOpened = false
/** 點過網頁版 AI 才載它的程式；切離網頁模式時同步通知，讓最後那顆也能計時休眠 */
let aiWebOpened = false

function syncTelegramPane(mode) {
  const telegramMain = document.getElementById('telegramMain')
  if (telegramMain) parkPane(telegramMain, mode === 'telegram')
  document.getElementById('chatPanel')?.classList.toggle('is-telegram', mode === 'telegram')
  telegramOpened ||= mode === 'telegram'
  if (!telegramOpened) return
  import('./telegram-page.js').then((m) => {
    m.setTelegramPaneVisible(chatPaneMode === 'telegram')
    if (mode === 'telegram') void m.refreshTelegramPage()
  })
}

export function setChatPaneMode(mode) {
  if (mode !== 'chat' && mode !== 'workspace' && mode !== 'web' && mode !== 'telegram') return
  if (chatPaneMode !== mode) chatPaneEpoch += 1
  chatPaneMode = mode
  syncTelegramPane(mode) // 先量好尺寸再動別的主區
  document.getElementById('aiWebMain')?.classList.toggle('hidden', mode !== 'web')
  if (mode !== 'web') document.getElementById('chatPanel')?.classList.remove('is-arena')
  if (mode === 'web') aiWebOpened = true
  if (aiWebOpened) import('./ai-web-page.js').then((m) => m.setAiWebPaneVisible(chatPaneMode === 'web'))
  const chatMain = document.getElementById('chatMain')
  const termMain = document.getElementById('termMain')
  const layout = document.querySelector('#page-chat .chat-layout')
  const wsRight = document.getElementById('wsRight')
  const wsRightResizer = document.getElementById('wsRightResizer')
  if (chatMain) chatMain.classList.toggle('hidden', mode !== 'chat')
  if (termMain) termMain.classList.toggle('hidden', mode !== 'workspace')
  document.getElementById('wsShell')?.classList.toggle('hidden', mode !== 'workspace')
  if (layout) layout.classList.toggle('is-workspace', mode === 'workspace')
  if (wsRight) wsRight.classList.toggle('hidden', mode !== 'workspace')
  if (wsRightResizer) wsRightResizer.classList.toggle('hidden', mode !== 'workspace')
  void loadSiLayout().then((m) => m.syncSiLayout(mode))
  // 工作區主區剛從 display:none 顯現，xterm 要等這一幀才 fit 得準
  if (mode === 'workspace') {
    loadTerminalPage().then((m) => m.refreshTerminalPage())
  }
  // Arena 獨立視窗也走這裡，但那裡看不到額度條
  if (!pageOwner || pageOwner === 'chat') loadQuotaBar().then((m) => m.refreshQuotaBar())
  noteLocation()
}

/**
 * 切換主分頁
 * @param {string} pageName
 */
export function switchPage(pageName, subtab = '') {
  // Local SI 已移進設定頁：舊呼叫點（或外部事件）統一導向設定頁的 Local SI 區段
  if (pageName === 'hfmodels') {
    const target = subtab === 'runtime'
      ? 'hfmodels-runtime'
      : subtab === 'recommend'
        ? 'hfmodels-recommend'
        : subtab === 'discover'
          ? 'hfmodels-discover'
          : 'hfmodels'
    return openSettingsPage(target)
  }
  if (pageOwner && pageName !== pageOwner) {
    void navigateToPage({ page: pageName, subtab })
    return
  }
  navItems.forEach(item => {
    const on = item.dataset.page === pageName
    item.classList.toggle('active', on)
    if (on) item.setAttribute('aria-current', 'page')
    else item.removeAttribute('aria-current')
  })
  pages.forEach(page => {
    const on = page.id === `page-${pageName}`
    page.classList.toggle('active', on)
    page.inert = !on
  })
  if (pageName === 'chat' || siLayout) void loadSiLayout().then((m) => m.setSiHeaderVisible(pageName === 'chat'))
  // 先啟動新頁 acquire，再 release 舊頁，避免中間 owner 歸零觸發 unload＋重付 warm
  if (pageName === 'chat') {
    void loadChatPage().then((m) => m.refreshChatPage())
    // 聊天、終端機與工作區同頁：三邊的清單與狀態都要接上
    loadTerminalPage().then((m) => m.refreshTerminalPage())
    loadWorkspacePage().then((m) => m.refreshWorkspacePage())
    setChatPaneMode(chatPaneMode)
  }
  // 只有 Telegram、Arena 的獨立視窗會切到這兩頁（別的頁在上面就轉給 main 了）
  if (pageName === 'telegram' || pageName === 'arena') showPopupName(pageName)
  if (pageName === 'telegram') import('./telegram-page.js').then((m) => m.mountTelegramPopup())
  if (pageName === 'arena') import('./ai-web-page.js').then((m) => m.mountArenaPopup())
  if (pageName === 'browser') import('./browser-page.js').then((m) => m.showBrowserPage())
  if (pageName === 'explorer') loadExplorerPage().then((m) => m.refreshExplorerPage())
  if (pageName === 'speech') {
    import('./speech-page.js').then((m) => m.refreshSpeechPage())
  }
  if (pageName === 'imagegen') import('./imagegen-page.js').then((m) => m.refreshImagegenPage())
  if (pageName === 'sysmon') loadSysmonPage().then((m) => m.refreshSysmonPage())
  if (pageName === 'axon') loadAxonPage().then((m) => m.refreshAxonPage())
  if (pageName === 'stt') {
    loadSttPage().then((m) => {
      m.refreshSttPage()
      activateSttSubtab()
    })
  }
  if (pageName === 'translate') {
    loadTranslatePage().then((m) => m.prewarmTranslatePage())
    void loadTtsForm()
  }
  if (pageName === 'settings') {
    // 有沒存的修改就不重灌草稿（切頁回來、再點一次「設定」都不能把剛打的字洗掉）
    loadSettingsForm({ keepDraft: settingsDirty })
    // 切回來時捲動位置沒變，觀察器不會再通知一次：還看得到的即時區自己接上
    for (const section of settingsInView) refreshLiveSection(section)
  }
  cooldownPage(pageName)
  noteLocation()
}

function cooldownPage(pageName = '') {
  if (pageName !== 'stt') liveCaption?.cooldownEngine()
  if (pageName !== 'translate') translatePage?.cooldownTranslatePage()
  // 取樣器常駐：離開這一頁只收壓力測試與面板，不停 probe / nvidia-smi
  if (pageName !== 'sysmon') sysmonPage?.cooldownSysmonPage()
  if (pageName !== 'axon') axonPage?.cooldownAxonPage()
  // 反代、Local SI、收音與鏡頭、手勢滑鼠都在設定頁裡：離開設定頁就收輪詢與預覽（不關 Local SI router）
  if (pageName !== 'settings') Object.keys(LIVE_SECTIONS).forEach(cooldownLiveSection)
  if (pageName !== 'explorer') explorerPage?.cooldownExplorerPage()
}

const HF_SUBTAB_ALIAS = {
  'hfmodels-recommend': 'recommend',
  'hfmodels-runtime': 'runtime',
  'hfmodels-discover': 'discover',
  recommend: 'recommend',
  runtime: 'runtime'
}

/**
 * 供聊天／翻譯／生圖等頁的「前往設定」呼叫。
 * @param {'cloud'|'hfmodels'|'hfmodels-recommend'|'hfmodels-runtime'|'hfmodels-discover'|'basic'|'appearance'|'phone'|'cli'|'agy'|'grok'|'dictation'|'studio'|'hands'|'install'} [section]
 */
export function openSettingsPage(section = 'cloud') {
  if (pageOwner && pageOwner !== 'settings') return navigateToPage({ page: 'settings', subtab: section })
  switchPage('settings')
  const hfSubtab = HF_SUBTAB_ALIAS[section] || ''
  const target = hfSubtab ? 'hfmodels' : section
  activateSettingsSection(target)
  if (hfSubtab) void loadHfPage().then((mod) => mod.openSubtab(hfSubtab))
}

/** 點導航捲動中，別讓捲動時亮燈跳過中間每一區 */
let settingsSpyLock = 0
/** 點導航要去的那一區；使用者自己捲了就清掉 */
let settingsAim = ''

/** 導航亮起目前看到的那一區 */
function markSettingsNav(target) {
  document.querySelectorAll('#settingsNav .settings-nav-item').forEach((item) => {
    const on = item.dataset.section === target
    item.classList.toggle('active', on)
    if (on) item.setAttribute('aria-current', 'location')
    else item.removeAttribute('aria-current')
  })
}

/** 載入該區的內容（捲到或點導航都走同一條） */
function loadSettingsSection(target) {
  if (target === 'appearance') { refreshTermPreviewIfPresent(); return null }
  if (target === 'phone') return import('./phone-setting.js').then((mod) => mod.showPhoneSetting())
  if (target === 'transfer') return import('./transfer-setting.js').then((mod) => mod.showTransferSetting())
  if (target === 'hfmodels') return loadHfPage().then((mod) => mod.start())
  if (target === 'install') return import('./app-installer-page.js').then((mod) => mod.openInstallerPage())
  if (target === 'cli') return loadCcSwitchPage().then((mod) => mod.refreshVersionsSection())
  return null
}

/**
 * 設定是一整頁：捲到指定那一區，導航跟著亮
 * @param {string} target
 * @param {boolean} [smooth]
 */
function activateSettingsSection(target, smooth = false) {
  const scroll = document.getElementById('settingsScroll')
  const section = document.getElementById(`set-${target}`)
  if (!scroll || !section) return
  markSettingsNav(target)
  clearTimeout(settingsSpyLock)
  settingsAim = target
  const go = (behavior) => {
    const top = section.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
    scroll.scrollTo({ top: Math.max(0, top - 12), behavior })
  }
  const loading = loadSettingsSection(target)
  settingsSpyLock = setTimeout(() => {
    settingsSpyLock = 0
    // 捲動途中上面的區才載入、變高，會停在目標上方：補正一次
    if (settingsAim === target) go('auto')
  }, smooth ? 900 : 50)
  if (loading) void loading.then(() => { if (!settingsSpyLock && settingsAim === target) go('auto') }).catch(() => {})
  go(smooth ? 'smooth' : 'auto')
}

/** 捲動時：最後一個頂端已經過了視窗上緣的那一區算「目前這區」；捲到底就是最後一區 */
function spySettingsSection(scroll, sections) {
  if (settingsSpyLock || !sections.length) return
  const edge = scroll.getBoundingClientRect().top + 96
  const atBottom = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2
  const current = atBottom ? sections.at(-1) : sections.filter((s) => s.getBoundingClientRect().top <= edge).at(-1) || sections[0]
  markSettingsNav(current.dataset.section)
}

/** 只在看得到時才輪詢或開預覽的區；cooldown 不載入還沒用過的模組 */
const LIVE_SECTIONS = {
  hfmodels: { refresh: () => loadHfPage().then((mod) => mod.start()), cooldown: () => hfPage?.stop() },
  dictation: { refresh: () => import('./dictation-page.js').then((mod) => mod.refreshDictationPage()), cooldown: () => {} },
  agy: { refresh: () => loadAgyPage().then((mod) => mod.refreshAgyPage()), cooldown: () => agyPage?.cooldownAgyPage() },
  studio: { refresh: () => loadStudioPage().then((mod) => mod.refreshStudioPage()), cooldown: () => studioPage?.cooldownStudioPage() },
  hands: { refresh: () => loadHandsPage().then((mod) => mod.refreshHandsPage()), cooldown: () => handsPage?.cooldownHandsPage() }
}
/** 目前捲得到的設定區 @type {Set<string>} */
const settingsInView = new Set()

const refreshLiveSection = (target) => void LIVE_SECTIONS[target]?.refresh()
const cooldownLiveSection = (target) => LIVE_SECTIONS[target]?.cooldown()

/** 某一區捲進畫面才載入：CLI 版本、安裝清單第一次看到才查；即時區離開畫面就停 */
function onSettingsSectionVisible(target, visible) {
  if (visible) settingsInView.add(target)
  else settingsInView.delete(target)
  if (!visible) { cooldownLiveSection(target); return }
  // 在背景預載時不算看到，等真的切過來再接上
  if (!document.hidden) refreshLiveSection(target)
  void loadSettingsSection(target)
}

/**
 * 設定頁左側導航：點了捲過去、捲動時跟著亮；各區進畫面才載入
 */
function initSettingsNav() {
  const nav = document.getElementById('settingsNav')
  const scroll = document.getElementById('settingsScroll')
  if (!nav || !scroll) return
  // macOS 沒有收音與鏡頭：虛擬鏡頭要 Apple 付費簽章的系統延伸功能，虛擬麥克風要另裝音訊驅動
  if (electronAPI.platform === 'darwin') document.querySelectorAll('#settingsNav [data-section="studio"], #set-studio').forEach((el) => el.remove())
  const sections = [...scroll.querySelectorAll('.settings-section')]
  nav.querySelectorAll('.settings-nav-item').forEach((item) => {
    item.addEventListener('click', () => activateSettingsSection(item.dataset.section, true))
  })
  for (const type of ['wheel', 'pointerdown', 'keydown']) scroll.addEventListener(type, () => { settingsAim = '' }, { passive: true })
  let frame = 0
  scroll.addEventListener('scroll', () => {
    if (frame) return
    frame = requestAnimationFrame(() => { frame = 0; spySettingsSection(scroll, sections) })
  }, { passive: true })
  // 頁面藏起來（display:none）也算離開畫面：離開設定頁 AGY 自己收輪詢，回來再接上
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) onSettingsSectionVisible(entry.target.dataset.section, entry.isIntersecting)
  }, { root: scroll })
  sections.forEach((section) => seen.observe(section))
  markSettingsNav(sections[0]?.dataset.section)
}

// ===== 設定管理 =====

/**
 * 啟動時只綁事件，不打 nvidia-smi／掃模型檔。
 * 表單內容在進設定頁時才 loadSettingsForm。
 */
function bindSettingsControls() {
  if (ttsRateInput) {
    ttsRateInput.addEventListener('input', () => {
      updateTtsRateLabel(Number(ttsRateInput.value))
    })
    // 拖曳中只改標籤；放開才寫入。朗讀讀的是 store。
    ttsRateInput.addEventListener('change', () => {
      void electronAPI.store.set('ttsRate', normalizeTtsRate(Number(ttsRateInput.value)))
    })
  }


  document.querySelectorAll('.tts-preview-btn').forEach((btn) => {
    btn.addEventListener('click', () => previewVoice(/** @type {HTMLButtonElement} */ (btn)))
  })
  document.querySelectorAll('select[data-tts-lang]').forEach((sel) => {
    sel.addEventListener('change', () => {
      void electronAPI.store.set('ttsVoices', readTtsVoicesFromForm())
    })
  })

}

/** @type {{ langs: string[], voicesByLang: Record<string, {id:string,label:string}[]>, defaults: Record<string,string> } | null} */
let ttsVoiceCatalog = null

async function populateTtsVoiceSelects() {
  try {
    ttsVoiceCatalog = await electronAPI.tts.listVoices()
  } catch {
    ttsVoiceCatalog = {
      langs: Object.keys(DEFAULT_TTS_VOICES),
      voicesByLang: {},
      defaults: { ...DEFAULT_TTS_VOICES }
    }
  }
  document.querySelectorAll('select[data-tts-lang]').forEach((sel) => {
    const lang = sel.dataset.ttsLang
    const list = ttsVoiceCatalog?.voicesByLang?.[lang] || []
    sel.innerHTML = ''
    if (list.length === 0) {
      const id = DEFAULT_TTS_VOICES[lang]
      const opt = document.createElement('option')
      opt.value = id
      opt.textContent = id
      sel.appendChild(opt)
      return
    }
    for (const v of list) {
      const opt = document.createElement('option')
      opt.value = v.id
      opt.textContent = v.label
      sel.appendChild(opt)
    }
  })
}

/**
 * @param {Record<string, string>} voices
 */
function applyTtsVoicesToForm(voices) {
  const v = { ...DEFAULT_TTS_VOICES, ...(voices || {}) }
  document.querySelectorAll('select[data-tts-lang]').forEach((sel) => {
    const lang = sel.dataset.ttsLang
    const want = v[lang] || DEFAULT_TTS_VOICES[lang]
    if ([...sel.options].some((o) => o.value === want)) sel.value = want
  })
}

/**
 * @returns {Record<string, string>}
 */
function readTtsVoicesFromForm() {
  const out = { ...DEFAULT_TTS_VOICES }
  document.querySelectorAll('select[data-tts-lang]').forEach((sel) => {
    const lang = sel.dataset.ttsLang
    if (sel.value) out[lang] = sel.value
  })
  return out
}

/** 後進的載入蓋掉先發的，避免連點翻譯頁時舊值寫回畫面 */
let ttsLoadGen = 0

/** 進入翻譯頁時把語音與語速灌進表單。改值由控制項自己寫入 store。 */
async function loadTtsForm() {
  const gen = ++ttsLoadGen
  if (!ttsVoiceCatalog?.voicesByLang || !Object.keys(ttsVoiceCatalog.voicesByLang).length) {
    await populateTtsVoiceSelects()
  }
  if (gen !== ttsLoadGen) return
  const [voices, rateRaw] = await Promise.all([
    electronAPI.store.get('ttsVoices', { ...DEFAULT_TTS_VOICES }),
    electronAPI.store.get('ttsRate', 0)
  ])
  if (gen !== ttsLoadGen) return
  const rate = normalizeTtsRate(rateRaw)
  if (ttsRateInput) {
    ttsRateInput.value = String(rate)
    updateTtsRateLabel(rate)
  }
  applyTtsVoicesToForm(voices || DEFAULT_TTS_VOICES)
  syncCustomSelects()
}

// ===== 語音試聽 =====

function setPreviewIdle(btn) {
  btn.textContent = '試聽'
  setIcon(btn, 'play')
}

/** 同時只播一段：再按一次（或按別顆）就把上一段收掉 */
/** @type {{ audio: HTMLAudioElement, url: string, btn: HTMLButtonElement } | null} */
let previewPlaying = null

function stopPreview() {
  if (!previewPlaying) return
  const { audio, url, btn } = previewPlaying
  previewPlaying = null
  audio.pause()
  URL.revokeObjectURL(url)
  setPreviewIdle(btn)
  btn.setAttribute('aria-pressed', 'false')
}

/**
 * 用「現在選到但還沒儲存」的語音與語速唸一句範例。
 * 文字由 main 決定（固定表），這裡只送 lang／voice／rate。
 * @param {HTMLButtonElement} btn
 */
async function previewVoice(btn) {
  const lang = btn.dataset.ttsPreview
  const wasThisOne = previewPlaying?.btn === btn
  stopPreview()
  if (wasThisOne) return
  if (typeof electronAPI.tts?.preview !== 'function') {
    showToast('目前環境不支援語音試聽', 'error')
    return
  }

  const select = document.querySelector(`select[data-tts-lang="${lang}"]`)
  const voice = select?.value || ''
  const rate = normalizeTtsRate(ttsRateInput ? Number(ttsRateInput.value) : 0)

  btn.disabled = true
  btn.textContent = '載入中…'
  try {
    await electronAPI.tts.cancel?.()
    const res = await electronAPI.tts.preview(lang, voice, rate)
    const url = URL.createObjectURL(new Blob([res.data], { type: res.mime || 'audio/mpeg' }))
    const audio = new Audio(url)
    previewPlaying = { audio, url, btn }
    btn.textContent = '停止'
    setIcon(btn, 'stop')
    btn.setAttribute('aria-pressed', 'true')
    audio.addEventListener('ended', stopPreview)
    audio.addEventListener('error', stopPreview)
    await audio.play()
  } catch (e) {
    stopPreview()
    showToast(`試聽失敗：${cleanIpcError(e)}`, 'error')
  } finally {
    btn.disabled = false
    if (previewPlaying?.btn !== btn) setPreviewIdle(btn)
  }
}

/**
 * @param {number} rate
 */
function updateTtsRateLabel(rate) {
  if (!ttsRateLabel) return
  const mult = 1 + normalizeTtsRate(rate) / 100
  ttsRateLabel.textContent = `${mult.toFixed(2)}×`
}

let segmentsInited = false
/** 設定頁有沒存的修改（「基本」那區即時套用，不算） */
let settingsDirty = false

let settingsSaveTimer = 0
let settingsRevision = 0
let settingsSaving = false
registerRetireGuard(() => !settingsDirty && !settingsSaving)

function markSettingsDirty(event) {
  const target = event.target instanceof HTMLElement ? event.target : null
  if (!target?.closest('#set-cloud')) return
  settingsDirty = true
  settingsRevision += 1
  document.getElementById('cloudSaveStatus').textContent = '正在儲存…'
  clearTimeout(settingsSaveTimer)
  settingsSaveTimer = setTimeout(() => void saveSettings(), event.type === 'input' ? 450 : 0)
}

/**
 * 從 store 重灌設定表單
 */
async function loadSettingsForm({ keepDraft = false } = {}) {

  const theme = normalizeTheme(document.documentElement.getAttribute('data-theme'))

  if (!segmentsInited) {
    initThemePicker()
    initSettingsNav()
    const scroll = document.getElementById('settingsScroll')
    for (const type of ['input', 'change']) scroll?.addEventListener(type, markSettingsDirty)
    scroll?.addEventListener('focusout', () => { if (settingsDirty) void saveSettings() })
    // 功能頁切走後背景計時器會被節流好幾秒：那顆 450ms 的存檔延到之後才跑，
    // 會拿這頁的舊草稿蓋掉這段期間別處寫進來的供應商（聊天頁掃描、AGY 自動加的那筆）。切走當下就存
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden' || !settingsDirty) return
      clearTimeout(settingsSaveTimer)
      void saveSettings()
    })
    segmentsInited = true
  }
  paintThemePicker(theme)

  syncCustomSelects()
  await loadStartupSettings()
  await loadTermAppearanceSettings()
  await loadUpdateSettings()
  if (!keepDraft) await (await loadCloudSetting()).loadCloudProviders()
}

const loadCloudSetting = () => import('./cloud-providers-setting.js')

async function saveSettings() {
  if (!settingsDirty || settingsSaving) return
  settingsSaving = true
  const revision = settingsRevision
  const status = document.getElementById('cloudSaveStatus')
  try {
    const cloud = await loadCloudSetting()
    const problem = cloud.cloudProvidersError()
    if (problem) { status.textContent = problem; return }
    await cloud.saveCloudProviders()
    if (revision === settingsRevision) {
      settingsDirty = false
      status.textContent = '已自動儲存'
    }
    document.dispatchEvent(new CustomEvent('settings-changed'))
    notifyPageSettings()
  } catch (error) {
    status.textContent = `尚未儲存：${cleanIpcError(error)}`
  } finally {
    settingsSaving = false
    if (revision !== settingsRevision) void saveSettings()
  }
}

/**
 * 去除 Electron IPC 錯誤前綴
 */
export function cleanIpcError(error) {
  return String(error.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

// ===== Toast 訊息 =====

/**
 * 顯示 Toast 訊息
 * @param {string} message - 訊息內容
 * @param {string} type - 類型 (success/error)
 */
let toastTimer = null

/** @param {number} [duration] 0＝不自己消失，等 `hideToast` 收 */
export function showToast(message, type = 'success', duration = 3000) {
  const toastMessage = toast.querySelector('.toast-message')
  toastMessage.textContent = platformWords(message)

  toast.className = 'toast ' + type
  toast.classList.remove('hidden')
  // 收起再叫出來才會排到最上層：彈窗（showModal）比任何 z-index 都高，不這樣提示會被它蓋住
  if (toast.matches(':popover-open')) toast.hidePopover()
  toast.showPopover()

  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = duration ? setTimeout(() => {
    toast.classList.add('hidden')
    toastTimer = null
  }, duration) : null
}

/** 收掉還掛著的提示；給了 message 就只收同一句（中間被別的提示蓋掉就不動它） */
export function hideToast(message) {
  if (message !== undefined && toast.querySelector('.toast-message').textContent !== platformWords(message)) return
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = null
  toast.classList.add('hidden')
}
