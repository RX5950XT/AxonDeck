const { contextBridge, ipcRenderer, webUtils } = require('electron')

/**
 * 安全地將 API 暴露給 Renderer Process
 */
contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  isMac: process.platform === 'darwin',
  pages: {
    ready: () => ipcRenderer.invoke('pages:ready'),
    history: (delta) => ipcRenderer.invoke('pages:history', delta),
    navigate: (request, detach = false) => ipcRenderer.invoke('pages:navigate', request, detach),
    onNavigate: (callback) => {
      const handler = (_event, value) => callback(value)
      ipcRenderer.on('pages:navigate', handler)
      return () => ipcRenderer.removeListener('pages:navigate', handler)
    },
    onState: (callback) => {
      const handler = (_event, value) => callback(value)
      ipcRenderer.on('pages:state', handler)
      return () => ipcRenderer.removeListener('pages:state', handler)
    },
    onVisibility: (callback) => {
      const handler = (_event, value) => callback(value)
      ipcRenderer.on('pages:visibility', handler)
      return () => ipcRenderer.removeListener('pages:visibility', handler)
    },
    onAppFocus: (callback) => {
      const handler = (_event, value) => callback(value === true)
      ipcRenderer.on('pages:appFocus', handler)
      return () => ipcRenderer.removeListener('pages:appFocus', handler)
    }
  },
  screenTranslate: {
    open: (options) => ipcRenderer.invoke('screenTranslate:open', options),
    pause: (paused) => ipcRenderer.invoke('screenTranslate:pause', paused),
    resize: (bounds) => ipcRenderer.invoke('screenTranslate:resize', bounds),
    close: () => ipcRenderer.invoke('screenTranslate:close'),
    status: () => ipcRenderer.invoke('screenTranslate:status'),
    onState: (callback) => {
      const handler = (_event, state) => callback(state)
      ipcRenderer.on('screenTranslate:state', handler)
      return () => ipcRenderer.removeListener('screenTranslate:state', handler)
    }
  },
  pdfTranslate: {
    pick: () => ipcRenderer.invoke('pdfTranslate:pick'),
    inspect: (filename) => ipcRenderer.invoke('pdfTranslate:inspect', filename),
    pasteImage: (payload) => ipcRenderer.invoke('pdfTranslate:pasteImage', payload),
    start: (options) => ipcRenderer.invoke('pdfTranslate:start', options),
    cancel: (jobId) => ipcRenderer.invoke('pdfTranslate:cancel', jobId),
    status: () => ipcRenderer.invoke('pdfTranslate:status'),
    save: (jobId) => ipcRenderer.invoke('pdfTranslate:save', jobId),
    clearCache: () => ipcRenderer.invoke('pdfTranslate:clearCache'),
    onProgress: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('pdfTranslate:progress', handler)
      return () => ipcRenderer.removeListener('pdfTranslate:progress', handler)
    }
  },
  appInstaller: {
    status: () => ipcRenderer.invoke('appInstaller:status'),
    refresh: () => ipcRenderer.invoke('appInstaller:refresh'),
    start: (request) => ipcRenderer.invoke('appInstaller:start', request),
    upgradeAll: () => ipcRenderer.invoke('appInstaller:upgradeAll'),
    icons: () => ipcRenderer.invoke('appInstaller:icons'),
    onState: (callback) => {
      const handler = (_event, state) => callback(state)
      ipcRenderer.on('appInstaller:state', handler)
      return () => ipcRenderer.removeListener('appInstaller:state', handler)
    }
  },
  cloudTts: {
    status: () => ipcRenderer.invoke('cloudTts:status'),
    generate: (options) => ipcRenderer.invoke('cloudTts:generate', options),
    cancel: (options) => ipcRenderer.invoke('cloudTts:cancel', options)
  },
  breeze: {
    status: () => ipcRenderer.invoke('breeze:status'),
    generate: (options) => ipcRenderer.invoke('breeze:generate', options),
    cancel: (options) => ipcRenderer.invoke('breeze:cancel', options),
    unload: () => ipcRenderer.invoke('breeze:unload'),
    pickAudio: (options) => ipcRenderer.invoke('breeze:pickAudio', options),
    voices: () => ipcRenderer.invoke('breeze:voices'),
    saveVoice: (options) => ipcRenderer.invoke('breeze:saveVoice', options),
    removeVoice: (options) => ipcRenderer.invoke('breeze:removeVoice', options),
    saveAudio: (options) => ipcRenderer.invoke('breeze:saveAudio', options),
    importRecording: (options) => ipcRenderer.invoke('breeze:importRecording', options),
    trimAudio: (options) => ipcRenderer.invoke('breeze:trimAudio', options),
    saveTake: (options) => ipcRenderer.invoke('breeze:saveTake', options),
    loadTake: (options) => ipcRenderer.invoke('breeze:loadTake', options),
    listTakes: () => ipcRenderer.invoke('breeze:listTakes'),
    removeTake: (options) => ipcRenderer.invoke('breeze:removeTake', options),
    onChunk: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('breeze:chunk', handler)
      return () => ipcRenderer.removeListener('breeze:chunk', handler)
    },
    onStatus: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('breeze:status', handler)
      return () => ipcRenderer.removeListener('breeze:status', handler)
    },
    onProgress: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('breeze:progress', handler)
      return () => ipcRenderer.removeListener('breeze:progress', handler)
    }
  },
  /**
   * 取得本機檔案絕對路徑（Electron 32+ 取代 File.path）
   * @param {File} file
   * @returns {string}
   */
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  },
  // ===== 設定儲存 =====
  store: {
    get: (key, defaultValue) => ipcRenderer.invoke('store:get', key, defaultValue),
    set: (key, value) => ipcRenderer.invoke('store:set', key, value)
  },

  // ===== 字幕視窗控制 =====
  subtitle: {
    show: () => ipcRenderer.invoke('subtitle:show'),
    close: () => ipcRenderer.invoke('subtitle:close'),
    /** @param {string | { id?: string, source?: string, translation?: string, action?: string, text?: string }} payload */
    update: (payload) => ipcRenderer.invoke('subtitle:update', payload),
    setOpacity: (value) => ipcRenderer.invoke('subtitle:setOpacity', value),
    onTextUpdate: (callback) => {
      const handler = (event, text) => callback(text)
      ipcRenderer.on('subtitle:text', handler)
      return () => ipcRenderer.removeListener('subtitle:text', handler)
    },
    onClosed: (callback) => {
      const handler = () => callback()
      ipcRenderer.on('subtitle:closed', handler)
      return () => ipcRenderer.removeListener('subtitle:closed', handler)
    }
  },

  // ===== 引擎生命週期（warm / unload via refcount）=====
  engine: {
    acquire: (owner, needs) => ipcRenderer.invoke('engine:acquire', owner, needs || {}),
    release: (owner) => ipcRenderer.invoke('engine:release', owner),
    status: () => ipcRenderer.invoke('engine:status')
  },

  // ===== 本地模型管理 =====
  miroxen: {
    status: (options) => ipcRenderer.invoke('miroxen:status', options),
    start: () => ipcRenderer.invoke('miroxen:start'),
    stop: () => ipcRenderer.invoke('miroxen:stop'),
    openOutput: () => ipcRenderer.invoke('miroxen:openOutput'),
    api: () => ipcRenderer.invoke('miroxen:api'),
    setLan: (enabled) => ipcRenderer.invoke('miroxen:setLan', enabled === true)
  },
  models: {
    status: () => ipcRenderer.invoke('models:status'),
    download: (key) => ipcRenderer.invoke('models:download', key),
    cancel: (key) => ipcRenderer.invoke('models:cancel', key),
    delete: (key) => ipcRenderer.invoke('models:delete', key),
    openFolder: (key) => ipcRenderer.invoke('models:openFolder', key),
    onProgress: (callback) => {
      const handler = (event, progress) => callback(progress)
      ipcRenderer.on('models:progress', handler)
      return () => ipcRenderer.removeListener('models:progress', handler)
    }
  },

  // ===== 本地 ASR 與翻譯 =====
  localAsr: {
    transcribe: (req) => ipcRenderer.invoke('localAsr:transcribe', req),
    /** 長檔串流轉錄（main 端 ffmpeg 切段） */
    transcribeFile: (req) => ipcRenderer.invoke('localAsr:transcribeFile', req),
    cancelFileTranscribe: () => ipcRenderer.invoke('localAsr:cancelFileTranscribe'),
    onFileProgress: (callback) => {
      const handler = (_event, progress) => callback(progress)
      ipcRenderer.on('localAsr:fileProgress', handler)
      return () => ipcRenderer.removeListener('localAsr:fileProgress', handler)
    }
  },
  translate: (text, targetLang, opts) =>
    ipcRenderer.invoke('translate', text, targetLang, opts || {}),

  // ===== Edge TTS =====
  tts: {
    listVoices: () => ipcRenderer.invoke('tts:listVoices'),
    /**
     * @param {string} text
     * @param {string} lang  zh-TW | zh-CN | en | ja | ko
     * @param {{ chunkIndex?: number }} [opts]
     * @returns {Promise<{ mime: string, data: Uint8Array, chunkIndex: number, totalChunks: number, gen: number }>}
     */
    synthesize: (text, lang, opts) =>
      ipcRenderer.invoke('tts:synthesize', {
        text,
        lang,
        chunkIndex: opts?.chunkIndex
      }),
    /**
     * 設定頁試聽：唸 main 固定的範例句，用還沒儲存的語音／語速
     * @param {string} lang
     * @param {string} voice  必須在 main 的語音白名單內，否則退回該語言預設
     * @param {number} rate   -50…100
     */
    preview: (lang, voice, rate) => ipcRenderer.invoke('tts:preview', { lang, voice, rate }),
    cancel: () => ipcRenderer.invoke('tts:cancel')
  },

  // ===== 主視窗控制（frameless）=====
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onMaximized: (callback) => {
      const handler = (_event, value) => callback(value)
      ipcRenderer.on('window:maximized', handler)
      return () => ipcRenderer.removeListener('window:maximized', handler)
    },
    // webview 裡按滑鼠側鍵、網頁自己已經退到底：-1 上一頁、1 下一頁（main 的 nav:side）
    onSideNav: (callback) => {
      const handler = (_event, delta) => callback(delta)
      ipcRenderer.on('nav:side', handler)
      return () => ipcRenderer.removeListener('nav:side', handler)
    }
  },

  // ===== 系統／LLM 能力 =====
  system: {
    getStartup: () => ipcRenderer.invoke('system:getStartup'),
    setStartup: (enabled) => ipcRenderer.invoke('system:setStartup', enabled === true),
    gpuCapability: () => ipcRenderer.invoke('system:gpuCapability'),
    refreshGpuCapability: () => ipcRenderer.invoke('system:refreshGpuCapability'),
    installCudaEnv: () => ipcRenderer.invoke('system:installCudaEnv'),
    onCudaInstallProgress: (callback) => {
      const handler = (_event, progress) => callback(progress)
      ipcRenderer.on('system:cudaInstallProgress', handler)
      return () => ipcRenderer.removeListener('system:cudaInstallProgress', handler)
    }
  },

  // ===== 應用程式內更新 =====
  // 版本來源（GitHub Releases）固定在 main，renderer 只能問狀態、按檢查與安裝
  update: {
    status: () => ipcRenderer.invoke('update:status'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    onStatus: (callback) => {
      const handler = (_event, status) => callback(status)
      ipcRenderer.on('update:status', handler)
      return () => ipcRenderer.removeListener('update:status', handler)
    }
  },

  // ===== 額度儀錶板 =====
  // 所有憑證、URL、SQL 與 provider 選擇都固定在 main；此處不接受任意來源參數。
  usage: {
    load: () => ipcRenderer.invoke('usage:load'),
    sync: () => ipcRenderer.invoke('usage:sync'),
    saveSettings: (settings) => ipcRenderer.invoke('usage:saveSettings', settings),
    redeemReset: (provider, creditId) => ipcRenderer.invoke('usage:redeemReset', provider, creditId),
    claudeSwitch: (id) => ipcRenderer.invoke('usage:claudeSwitch', id),
    claudeRemove: (id) => ipcRenderer.invoke('usage:claudeRemove', id),
    claudeLogin: () => ipcRenderer.invoke('usage:claudeLogin'),
    claudeLoginCancel: () => ipcRenderer.invoke('usage:claudeLoginCancel')
  },

  // ===== 反向代理（Antigravity＋Grok 共用一個埠與金鑰） =====
  // 憑證、上游 URL 與 project id 都留在 main；這裡只傳得到 port／開關這種無害設定。
  agy: {
    status: () => ipcRenderer.invoke('agy:status'),
    start: () => ipcRenderer.invoke('agy:start'),
    stop: () => ipcRenderer.invoke('agy:stop'),
    /** @param {{ port: number, logBodies: boolean }} settings */
    saveSettings: (settings) => ipcRenderer.invoke('agy:saveSettings', settings),
    regenerateKey: () => ipcRenderer.invoke('agy:regenerateKey'),
    /** @param {{ limit?: number, protocol?: string, onlyErrors?: boolean }} query */
    logs: (query) => ipcRenderer.invoke('agy:logs', query),
    /** @param {{ range?: '6h'|'24h'|'7d'|'30d'|'all' }} [query] 範圍在 main 驗證 */
    stats: (query) => ipcRenderer.invoke('agy:stats', query),
    models: (force) => ipcRenderer.invoke('agy:models', force === true),
    clearLogs: () => ipcRenderer.invoke('agy:clearLogs'),
    /** 端到端自我測試：自動挑模型，從本機閘道真的送一則訊息 */
    test: () => ipcRenderer.invoke('agy:test')
  },

  // ===== 終端機 =====
  // shell 與啟動指令都只傳 key（執行檔路徑在 main 的固定表）；工作目錄一律走系統對話框。
  terminal: {
    /** @returns {Promise<{ ok: boolean, data?: { shells: object[], presets: object[], maxSessions: number } }>} */
    catalog: () => ipcRenderer.invoke('terminal:catalog'),
    list: () => ipcRenderer.invoke('terminal:list'),
    conversation: (id, cursor) => ipcRenderer.invoke('terminal:conversation', id, cursor),
    /** 全螢幕 CLI 的內部捲軸。文字、角色與第幾次出現由清單來，路徑不從 renderer 收。 */
    navJump: (id, req) => ipcRenderer.invoke('terminal:navJump', id, req),
    hostState: () => ipcRenderer.invoke('terminal:hostState'),
    restartHost: () => ipcRenderer.invoke('terminal:restartHost'),
    /** @param {{ shell?: string, preset?: string, cwd?: string, title?: string }} req */
    create: (req) => ipcRenderer.invoke('terminal:create', req || {}),
    rename: (id, title) => ipcRenderer.invoke('terminal:rename', id, title),
    delete: (id) => ipcRenderer.invoke('terminal:delete', id),
    /** @param {string[]} ids 側欄拖曳後的完整順序 */
    /** 掛上分頁；回傳目前畫面快照與 seq（早於 seq 的 data 事件要丟掉） */
    open: (id, cols, rows) => ipcRenderer.invoke('terminal:open', id, cols, rows),
    write: (id, data) => ipcRenderer.invoke('terminal:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.invoke('terminal:resize', id, cols, rows),
    kill: (id) => ipcRenderer.invoke('terminal:kill', id),
    /** 貼上要讀的剪貼簿文字。**不要改用 `navigator.clipboard.readText()`**：
     *  那支要視窗有焦點，沒焦點直接 reject，Ctrl+V 就變成沒反應。 */
    clipboardText: () => ipcRenderer.invoke('terminal:clipboardText'),
    /** 複製選取的文字（同上，走 main 才不受焦點影響） */
    clipboardWrite: (text) => ipcRenderer.invoke('terminal:clipboardWrite', text),
    /** 剪貼簿裡的截圖：main 存成 PNG 後回 `{ path, width, height }`，沒有圖片回 null。
     *  終端機貼的是那條路徑——CLI 讀得到圖，比丟 `^V` 讓它自己翻剪貼簿可靠。 */
    clipboardImage: () => ipcRenderer.invoke('terminal:clipboardImage'),
    /** 終端機桌布：讀回 data: URI（檔案在 main 手上，renderer 只認得檔名） */
    background: (name) => ipcRenderer.invoke('terminal:background', name),
    /** 換桌布：走系統對話框選圖，回新檔名；舊的那張由 main 刪掉 */
    pickBackground: (previous) => ipcRenderer.invoke('terminal:pickBackground', previous),
    resolveLinks: (id, texts) => ipcRenderer.invoke('terminal:resolveLinks', id, texts),
    revealLink: (id, text, line) => ipcRenderer.invoke('terminal:revealLink', id, text, line),
    /** 終端機裡即將開出來的視窗（Ctrl+G 的記事本）抬到最前面 */
    raiseChildWindow: () => ipcRenderer.invoke('terminal:raiseChildWindow'),
    /** 這顆終端機綁定的對話目前用掉多少上下文：`{ used, max }`（max 未知是 null）或 null */
    context: (id) => ipcRenderer.invoke('terminal:context', id),
    /** 背景 agent 做完（`done`）或等人（`waiting`）時跳系統通知 */
    notifyAgent: (id, kind, title) => ipcRenderer.invoke('terminal:notifyAgent', id, kind, title),
    /** 使用者點了那則通知：切回那個終端機。 @param {(payload: { id: string }) => void} handler */
    onReveal: (handler) => {
      const wrapped = (_event, payload) => handler(payload)
      ipcRenderer.on('terminal:reveal', wrapped)
      return () => ipcRenderer.removeListener('terminal:reveal', wrapped)
    },
    // Ctrl+G 開的編輯分頁：送出＝寫回那個暫存檔並放走卡住的 CLI；取消只放走
    editorSave: (id, content) => ipcRenderer.invoke('terminal:editorSave', id, content),
    editorCancel: (id) => ipcRenderer.invoke('terminal:editorCancel', id),
    onEditRequest: (handler) => {
      ipcRenderer.on('terminal:editRequest', handler)
      return () => ipcRenderer.removeListener('terminal:editRequest', handler)
    },
    /** @param {(payload: { id: string, seq: number, data: string }) => void} callback */
    onData: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('terminal:data', handler)
      return () => ipcRenderer.removeListener('terminal:data', handler)
    },
    /** @param {(payload: { id: string, state: string, exitCode: number | null }) => void} callback */
    onStatus: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('terminal:status', handler)
      return () => ipcRenderer.removeListener('terminal:status', handler)
    },
    /**
     * Claude hook 歸約出的狀態。`state: null`＝這個終端機目前沒有 hook 追蹤中的 Claude。
     * @param {(payload: { id: string, state: 'working'|'waiting'|'idle'|null }) => void} handler
     * @returns {() => void}
     */
    onAgent: (handler) => {
      const wrapped = (_event, payload) => handler(payload)
      ipcRenderer.on('terminal:agent', wrapped)
      return () => ipcRenderer.removeListener('terminal:agent', wrapped)
    },
    /** 同一個終端機改綁到另一段對話。面板關著也要重讀。 @param {(payload: { id: string, sessionId: string, title?: string }) => void} handler */
    onSession: (handler) => {
      const wrapped = (_event, payload) => handler(payload)
      ipcRenderer.on('terminal:session', wrapped)
      return () => ipcRenderer.removeListener('terminal:session', wrapped)
    },
    /** Grok 對話標題更新。 @param {(payload: { id: string, title: string }) => void} handler */
    onTitle: (handler) => {
      const wrapped = (_event, payload) => handler(payload)
      ipcRenderer.on('terminal:title', wrapped)
      return () => ipcRenderer.removeListener('terminal:title', wrapped)
    }
  },

  // ===== 專案工作區 =====
  // 只送 projectId 與專案內的相對路徑；絕對路徑一律由 main 從 store 取，
  // 「加入專案」的資料夾由系統對話框選。
  workspace: {
    listProjects: () => ipcRenderer.invoke('workspace:listProjects'),
    /** 開系統對話框選資料夾；取消回 null */
    addProject: () => ipcRenderer.invoke('workspace:addProject'),
    /**
     * 拖資料夾進專案區。files 由 drop event 來（OS 給的路徑，用
     * `getPathForFile` 轉換），main 端仍逐一走 store.create 的驗證。
     * @param {File[]} files
     */
    addDropped: (files) => (
      ipcRenderer.invoke(
        'workspace:addDropped',
        Array.from(files)
          .map((f) => { try { return webUtils.getPathForFile(f) || '' } catch { return '' } })
          .filter(Boolean)
      )
    ),
    /**
     * 從檔案頁的右鍵選單把資料夾加進專案。路徑是 explorer 剛列出來的真實路徑，
     * main 端仍逐一走 store.create 的驗證（要存在、要是資料夾、重複就回既有那筆）。
     * @param {string[]} paths
     */
    addFolders: (paths) => (
      ipcRenderer.invoke(
        'workspace:addDropped',
        (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p.trim())
      )
    ),
    renameProject: (id, name) => ipcRenderer.invoke('workspace:renameProject', id, name),
    removeProject: (id) => ipcRenderer.invoke('workspace:removeProject', id),
    /** @param {Array<string | { id: string, folderId: string }>} ids 側欄順序與分類 */
    reorderProjects: (ids) => ipcRenderer.invoke('workspace:reorderProjects', ids),
    listFolders: () => ipcRenderer.invoke('workspace:listFolders'),
    createFolder: (name) => ipcRenderer.invoke('workspace:createFolder', name),
    updateFolder: (id, patch) => ipcRenderer.invoke('workspace:updateFolder', id, patch),
    removeFolder: (id) => ipcRenderer.invoke('workspace:removeFolder', id),
    reorderFolders: (ids) => ipcRenderer.invoke('workspace:reorderFolders', ids),
    /** 專案根目錄（拿去當終端機的 cwd） */
    saveTabsState: (id, tabsState) => ipcRenderer.invoke('workspace:saveTabsState', id, tabsState),
    getTabsState: (id) => ipcRenderer.invoke('workspace:getTabsState', id),
    getFileMtime: (id, relPath) => ipcRenderer.invoke('workspace:getFileMtime', id, relPath),
    /** @param {string} relPath 專案內的相對路徑，一律用 `/` */
    listDir: (id, relPath) => ipcRenderer.invoke('workspace:listDir', id, relPath),
    readFile: (id, relPath) => ipcRenderer.invoke('workspace:readFile', id, relPath),
    bigOpen: (id, relPath) => ipcRenderer.invoke('workspace:bigOpen', id, relPath),
    bigRows: (id, relPath, start, count) => ipcRenderer.invoke('workspace:bigRows', id, relPath, start, count),
    bigLine: (id, relPath, line) => ipcRenderer.invoke('workspace:bigLine', id, relPath, line),
    bigFind: (id, relPath, query, afterRow, matchCase) => ipcRenderer.invoke('workspace:bigFind', id, relPath, query, afterRow, matchCase),
    /** HTML 預覽網址；content 是編輯器手上（可能還沒存）的那一版 */
    previewHtml: (id, relPath, content) => ipcRenderer.invoke('workspace:previewHtml', id, relPath, content),
    /** @param {'pdf' | 'xlsx'} target Office 文件轉成原始版面的 PDF，或重算過的 xlsx */
    convertOffice: (id, relPath, target) => ipcRenderer.invoke('workspace:convertOffice', id, relPath, target),
    /** @param {number} [expectedMtimeMs] 開檔當下磁碟的版本；對不上 main 回 STALE。不帶＝強制覆寫 */
    writeFile: (id, relPath, content, expectedMtimeMs) => (
      ipcRenderer.invoke('workspace:writeFile', id, relPath, content, expectedMtimeMs)
    ),
    /** 新增檔案／資料夾；名稱由 main 的 `checkName` 收斂（不准含分隔符號） */
    createEntry: (id, relDir, name, dir) => (
      ipcRenderer.invoke('workspace:createEntry', id, relDir, name, dir)
    ),
    /** 檔案樹拖曳搬檔（兩個都是專案內的相對路徑） */
    moveEntry: (id, fromRel, toRelDir) => (
      ipcRenderer.invoke('workspace:moveEntry', id, fromRel, toRelDir)
    ),
    /**
     * 從外面拖檔案／資料夾進專案。paths 是 `getPathForFile` 轉好的絕對路徑，
     * 目的地仍是專案內相對資料夾（空字串＝根目錄）。
     * @param {string} id
     * @param {string} relDir
     * @param {string[]} paths
     */
    /** 把檔案頁剪貼簿的東西貼進專案的某個資料夾（relDir 空字串＝專案根目錄） */
    pasteClipboard: (id, relDir, systemPaths) => ipcRenderer.invoke(
      'workspace:pasteClipboard',
      id,
      relDir,
      (Array.isArray(systemPaths) ? systemPaths : []).filter((p) => typeof p === 'string' && p.trim()).slice(0, 50)
    ),
    /** 叫 main 對這一頁執行「貼上」，好讓 paste 事件帶出 Windows 複製的檔案清單 */
    triggerPaste: () => ipcRenderer.invoke('workspace:triggerPaste'),
    importDropped: (id, relDir, paths) => (
      ipcRenderer.invoke(
        'workspace:importDropped',
        id,
        relDir,
        (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p.trim())
      )
    ),
    renameEntry: (id, relPath, name) => (
      ipcRenderer.invoke('workspace:renameEntry', id, relPath, name)
    ),
    removeEntry: (id, relPath) => ipcRenderer.invoke('workspace:removeEntry', id, relPath),
    /** 專案內搜尋：mode='name' 檔名／'content' 內容（純字串，main 不收 regex） */
    /** 快速開檔（Ctrl+P）用的檔案清單，只有相對路徑 */
    listFiles: (id) => ipcRenderer.invoke('workspace:listFiles', id),
    search: (id, query, caseSensitive, mode) => (
      ipcRenderer.invoke('workspace:search', id, query, caseSensitive, mode)
    ),
    /** 這台機器正在聽的本機 TCP 埠（跟專案無關） */
    listPorts: () => ipcRenderer.invoke('workspace:listPorts'),
    reveal: (id, relPath) => ipcRenderer.invoke('workspace:reveal', id, relPath),
    /** 用系統預設程式開啟專案裡的檔案（`.exe` ＝把它跑起來） */
    openEntry: (id, relPath) => ipcRenderer.invoke('workspace:openEntry', id, relPath),
    scriptCommand: (id, relPath, terminalId) => ipcRenderer.invoke('workspace:scriptCommand', id, relPath, terminalId),
    /** 用系統瀏覽器開（main 只放行 http(s)） */
    openExternal: (url) => ipcRenderer.invoke('workspace:openExternal', url),
    extensionsMenu: (guestId, anchor, extensionId) => ipcRenderer.invoke('workspace:extensionsMenu', guestId, anchor, extensionId),
    browserPopout: (url, title, guestId, slot) => ipcRenderer.invoke('workspace:browserPopout', url, title, guestId, slot),
    /** 彈出的獨立視窗被最小化或關閉：網頁收回原本的分頁位置 */
    onBrowserDock: (callback) => {
      const handler = (_event, info) => callback(info)
      ipcRenderer.on('browserPopout:dock', handler)
      return () => ipcRenderer.removeListener('browserPopout:dock', handler)
    },
    extensionActions: (guestId) => ipcRenderer.invoke('workspace:extensionActions', guestId),
    /** 這個擴充功能現在載入了沒（新分頁頁面要它在才開得起來） */
    extensionReady: (extensionId) => ipcRenderer.invoke('workspace:extensionReady', extensionId),
    extensionActivate: (guestId, extensionId, anchor) => ipcRenderer.invoke('workspace:extensionActivate', guestId, extensionId, anchor),
    extensionShortcuts: () => ipcRenderer.invoke('workspace:extensionShortcuts'),
    extensionRunShortcut: (guestId, input) => ipcRenderer.invoke('workspace:extensionRunShortcut', guestId, input),
    onBrowserShortcut: (callback) => {
      const handler = (_event, action, guestId) => callback(String(action), Number(guestId))
      ipcRenderer.on('workspace:browserShortcut', handler)
      return () => ipcRenderer.removeListener('workspace:browserShortcut', handler)
    },
    /** 擴充功能的圖示、徽章或安裝狀態變了 */
    onExtensionsChanged: (callback) => {
      const handler = () => callback()
      ipcRenderer.on('workspace:extensionsChanged', handler)
      return () => ipcRenderer.removeListener('workspace:extensionsChanged', handler)
    },
    /** 擴充功能的快速鍵要開 popup：(擴充功能 ID, 哪顆 webview) */
    onExtensionCommand: (callback) => {
      const handler = (_event, extensionId, guestId) => callback(String(extensionId), Number(guestId))
      ipcRenderer.on('workspace:extensionCommand', handler)
      return () => ipcRenderer.removeListener('workspace:extensionCommand', handler)
    },
    gitStatus: (id) => ipcRenderer.invoke('workspace:gitStatus', id),
    gitLog: (id) => ipcRenderer.invoke('workspace:gitLog', id),
    /** 暫存／取消暫存／捨棄（捨棄救不回來，renderer 要二次確認） */
    gitStage: (id, relPath) => ipcRenderer.invoke('workspace:gitStage', id, relPath),
    gitUnstage: (id, relPath) => ipcRenderer.invoke('workspace:gitUnstage', id, relPath),
    gitStageAll: (id) => ipcRenderer.invoke('workspace:gitStageAll', id),
    gitDiscard: (id, relPath) => ipcRenderer.invoke('workspace:gitDiscard', id, relPath),
    gitCommit: (id, message, stageAll) => (
      ipcRenderer.invoke('workspace:gitCommit', id, message, stageAll)
    ),
    gitPush: (id) => ipcRenderer.invoke('workspace:gitPush', id),
    gitPull: (id) => ipcRenderer.invoke('workspace:gitPull', id),
    gitDiff: (id, relPath, staged) => ipcRenderer.invoke('workspace:gitDiff', id, relPath, staged),
    /** git worktree：renderer 只送名字，實際路徑由 main 組 */
    worktreeList: (id) => ipcRenderer.invoke('workspace:worktreeList', id),
    worktreeOverview: (id) => ipcRenderer.invoke('workspace:worktreeOverview', id),
    worktreeFileVersions: (id, relPath, leftTree, rightTree) => (
      ipcRenderer.invoke('workspace:worktreeFileVersions', id, relPath, leftTree, rightTree)
    ),
    worktreeAdd: (id, name, base) => ipcRenderer.invoke('workspace:worktreeAdd', id, name, base),
    worktreeAdopt: (id, treePath) => ipcRenderer.invoke('workspace:worktreeAdopt', id, treePath),
    worktreeCheck: (id, treePath) => ipcRenderer.invoke('workspace:worktreeCheck', id, treePath),
    worktreeRemove: (id, treePath) => ipcRenderer.invoke('workspace:worktreeRemove', id, treePath),
    setSetupScript: (id, relPath) => ipcRenderer.invoke('workspace:setSetupScript', id, relPath),
    worktreeSetupCommand: (id, terminalId) => ipcRenderer.invoke('workspace:worktreeSetupCommand', id, terminalId),
    gitBranches: (id) => ipcRenderer.invoke('workspace:gitBranches', id),
    gitCompareBranch: (id, ref) => ipcRenderer.invoke('workspace:gitCompareBranch', id, ref),
    gitFileVersionsAgainst: (id, relPath, ref) => (
      ipcRenderer.invoke('workspace:gitFileVersionsAgainst', id, relPath, ref)
    ),
    gitFileVersionsInCommit: (id, relPath, hash) => (
      ipcRenderer.invoke('workspace:gitFileVersionsInCommit', id, relPath, hash)
    ),
    /** diff 編輯器要的 original／modified 兩份完整內容 */
    gitFileVersions: (id, relPath, staged) => ipcRenderer.invoke('workspace:gitFileVersions', id, relPath, staged),
    agentSessions: (id) => ipcRenderer.invoke('workspace:agentSessions', id),
    agentResume: (id, agent, sessionId) => (
      ipcRenderer.invoke('workspace:agentResume', id, agent, sessionId)
    ),
    /** @param {string} agent 只認 main 固定表裡的 key */
    agentSessionDetail: (id, agent, sessionId, cursor) => (
      ipcRenderer.invoke('workspace:agentSessionDetail', id, agent, sessionId, cursor)
    ),
    /**
     * 結束前 main 會來要一次「把草稿寫完」。`beforeunload` 那條救不了非同步儲存
     * （視窗一關就沒了），所以由 main 等這一輪跑完再往下拆。
     * @param {() => void} callback
     */
    onFlushDrafts: (callback) => {
      const handler = () => callback()
      ipcRenderer.on('workspace:flushDrafts', handler)
      return () => ipcRenderer.removeListener('workspace:flushDrafts', handler)
    },
    /** @param {boolean} ok false＝草稿沒存成功，main 會取消這次結束 */
    draftsFlushed: (ok) => ipcRenderer.send('workspace:draftsFlushed', ok === true),
    /** 監看目前這個專案的資料夾（一次只看一個） */
    watch: (id) => ipcRenderer.invoke('workspace:watch', id),
    unwatch: () => ipcRenderer.invoke('workspace:unwatch'),
    /**
     * 專案資料夾有東西變了。payload：`{ projectId, paths, git, overflow }`
     * @param {(payload: object) => void} callback
     */
    onChanged: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('workspace:changed', handler)
      return () => ipcRenderer.removeListener('workspace:changed', handler)
    }
  },

  // ===== Claude Code 工作台 =====
  // 網址與金鑰、檔案路徑、CLI 的 npm 套件名都由 main 決定；
  // 例外是 OpenCode 自訂供應商的網址與金鑰：使用者自己填，main 驗過才寫進 opencode.json。
  ccswitch: {
    testMcp: (req) => ipcRenderer.invoke('ccswitch:testMcp', req),
    /** MCP 範本 */
    catalog: () => ipcRenderer.invoke('ccswitch:catalog'),
    /** Claude Code 現在用官方訂閱還是模型設定、三格選了誰、有哪些模型可選（不含金鑰） */
    claudeSource: () => ipcRenderer.invoke('ccswitch:claudeSource'),
    /** @param {'official' | 'models'} source */
    activateClaude: (source) => ipcRenderer.invoke('ccswitch:activateClaude', source),
    /** @param {{ opus: object|null, sonnet: object|null, haiku: object|null, context1m: boolean }} selection 每格 `{ providerId, model }` */
    saveClaudeModels: (selection) => ipcRenderer.invoke('ccswitch:saveClaudeModels', selection),
    /** 三格的模型各送一句話走完整條路；回 `[{ model, ok, error, ms }]` */
    testClaudeModels: () => ipcRenderer.invoke('ccswitch:testClaudeModels'),

    /** OpenCode 的供應商與模型（不含金鑰） @param {boolean} [withCatalog] 順便問 CLI 內建型錄，較慢 */
    openCodeConfig: (withCatalog) => ipcRenderer.invoke('ccswitch:openCodeConfig', withCatalog),
    /** @param {object} req `{ id, … }` 修改、`{ name, baseUrl, apiKey, models }` 自訂新增 */
    saveOpenCodeProvider: (req) => ipcRenderer.invoke('ccswitch:saveOpenCodeProvider', req),
    removeOpenCodeProvider: (id) => ipcRenderer.invoke('ccswitch:removeOpenCodeProvider', id),
    setOpenCodeProviderEnabled: (id, enabled) => ipcRenderer.invoke('ccswitch:setOpenCodeProviderEnabled', id, enabled),
    /** @param {string} model `供應商/模型`；空字串＝自動 */
    setOpenCodeModel: (model) => ipcRenderer.invoke('ccswitch:setOpenCodeModel', model),

    mcpHomes: () => ipcRenderer.invoke('ccswitch:mcpHomes'),
    /** @param {string} [home] 不帶視同 claude */
    listMcp: (home) => ipcRenderer.invoke('ccswitch:listMcp', home),
    /** @param {string} home @param {string} id @param {object} spec @param {boolean} enabled */
    saveMcp: (home, id, spec, enabled) => ipcRenderer.invoke('ccswitch:saveMcp', home, id, spec, enabled),
    toggleMcp: (home, id, enabled) => ipcRenderer.invoke('ccswitch:toggleMcp', home, id, enabled),
    deleteMcp: (home, id) => ipcRenderer.invoke('ccswitch:deleteMcp', home, id),

    skillHomes: () => ipcRenderer.invoke('ccswitch:skillHomes'),
    /** @param {string} home */
    listSkills: (home) => ipcRenderer.invoke('ccswitch:listSkills', home),
    readSkill: (home, name) => ipcRenderer.invoke('ccswitch:readSkill', home, name),
    setSkillEnabled: (home, name, enabled) => ipcRenderer.invoke('ccswitch:setSkillEnabled', home, name, enabled),
    deleteSkill: (home, name, enabled) => ipcRenderer.invoke('ccswitch:deleteSkill', home, name, enabled),
    memoryFiles: (home) => ipcRenderer.invoke('ccswitch:memoryFiles', home),
    readMemory: (home, file) => ipcRenderer.invoke('ccswitch:readMemory', home, file),
    writeMemory: (home, file, content) => ipcRenderer.invoke('ccswitch:writeMemory', home, file, content),
    syncRules: (home, file, content) => ipcRenderer.invoke('ccswitch:syncRules', home, file, content),
    memoryBackupDir: () => ipcRenderer.invoke('ccswitch:memoryBackupDir'),

    /** 自訂子代理；id＝相對路徑去掉副檔名 */
    listAgents: (home) => ipcRenderer.invoke('ccswitch:listAgents', home),
    readAgent: (home, id) => ipcRenderer.invoke('ccswitch:readAgent', home, id),
    createAgent: (home, req) => ipcRenderer.invoke('ccswitch:createAgent', home, req),
    updateAgent: (home, id, content) => ipcRenderer.invoke('ccswitch:updateAgent', home, id, content),
    setAgentEnabled: (home, id, enabled) => ipcRenderer.invoke('ccswitch:setAgentEnabled', home, id, enabled),
    deleteAgent: (home, id) => ipcRenderer.invoke('ccswitch:deleteAgent', home, id),

    /** 外掛；裝／移除／開關由 main 叫各家自己的 CLI 做 */
    listPlugins: (home) => ipcRenderer.invoke('ccswitch:listPlugins', home),
    readPlugin: (home, id) => ipcRenderer.invoke('ccswitch:readPlugin', home, id),
    setPluginEnabled: (home, id, enabled) => ipcRenderer.invoke('ccswitch:setPluginEnabled', home, id, enabled),
    installPlugin: (home, spec) => ipcRenderer.invoke('ccswitch:installPlugin', home, spec),
    removePlugin: (home, id) => ipcRenderer.invoke('ccswitch:removePlugin', home, id),

    /** 這家 AI 還會從別處載入什麼（唯讀）；kind＝skills／agents／mcp／hooks */
    listLoaded: (home, kind) => ipcRenderer.invoke('ccswitch:listLoaded', home, kind),
    readLoaded: (home, kind, id) => ipcRenderer.invoke('ccswitch:readLoaded', home, kind, id),

    /** 逐一跑 `<工具> --version` 並查 npm registry；離線時仍回本機版本 */
    checkVersions: () => ipcRenderer.invoke('ccswitch:checkVersions'),
    /** @param {string} key main 背景安裝或更新，只收固定工具 key */
    runCliTask: (key) => ipcRenderer.invoke('ccswitch:runCliTask', key),
    cliTaskStatus: (key) => ipcRenderer.invoke('ccswitch:cliTaskStatus', key)
  },

  // ===== 本機 token 用量統計 =====
  // 記錄檔路徑、SQL 與時間範圍都固定在 main；這裡只送得出 range key（單價由 main 自動更新）。
  codeusage: {
    /** @param {{ range?: string, provider?: string }} query range 是 main 的白名單 */
    stats: (query) => ipcRenderer.invoke('codeusage:stats', query || {}),
    /** 掃描本機 session 記錄（第一次很久，之後只讀新增的部分） */
    sync: () => ipcRenderer.invoke('codeusage:sync')
  },

  // ===== 系統監控 =====
  // PowerShell 腳本、nvidia-smi 參數、taskkill 參數都固定在 main；
  // 這裡只送得出取樣間隔的 key、要結束的 pid，以及由系統對話框選出來的目錄。
  sysmon: {
    status: () => ipcRenderer.invoke('sysmon:status'),
    /** 這個 App 各部分的 CPU／記憶體（額度條的「資源」） */
    appResources: () => ipcRenderer.invoke('sysmon:appResources'),
    /** @param {'fast'|'normal'|'slow'} intervalKey main 端有白名單，未知值退回 normal */
    start: (intervalKey) => ipcRenderer.invoke('sysmon:start', intervalKey),
    stop: () => ipcRenderer.invoke('sysmon:stop'),
    idle: () => ipcRenderer.invoke('sysmon:idle'),
    /** 一次性硬體清單（CPU／主機板／BIOS／記憶體模組／GPU／實體碟／磁碟區） */
    inventory: () => ipcRenderer.invoke('sysmon:inventory'),
    /** 選到某一列才查路徑／擁有者；每輪都查會多 284ms */
    detail: (pid) => ipcRenderer.invoke('sysmon:detail', pid),
    /** 一批 pid 的指令列、說明、發行者與服務（開起來就不會變，每個 pid 問一次就好） */
    processInfo: (pids) => ipcRenderer.invoke('sysmon:processInfo', pids),
    /** @param {number | number[]} pid @param {{ force?: boolean, tree?: boolean }} opts 不強制＝請程式自己關；tree＝連子程序 */
    kill: (pid, opts) => ipcRenderer.invoke('sysmon:kill', pid, { force: opts?.force === true, tree: opts?.tree === true }),
    enableSensors: () => ipcRenderer.invoke('sysmon:enableSensors'),
    /** 代裝 PawnIO 核心驅動：下載網址與安裝參數都在 main，這裡送不出任何字串 */
    installPawnIo: () => ipcRenderer.invoke('sysmon:installPawnIo'),
    /** 開 PawnIO 官方安裝頁；網址是 main 的固定常數，這裡送不出任何字串 */
    openPawnIoPage: () => ipcRenderer.invoke('sysmon:openPawnIoPage'),
    // 壓力測試跑在 main（renderer 的 Worker 會跟畫面搶排程，也配不到大塊記憶體）
    cpuStress: (run, threads) => ipcRenderer.invoke('sysmon:cpuStress', run === true, threads),
    memStress: (run, gb) => ipcRenderer.invoke('sysmon:memStress', run === true, gb),
    stressStatus: () => ipcRenderer.invoke('sysmon:stressStatus'),
    gpuStress: (active) => ipcRenderer.invoke('sysmon:gpuStress', active === true),
    /** @param {{ drive: string, sizeMb: number }} req renderer 只送磁碟代號，路徑由 main 組 */
    diskBench: (req) => ipcRenderer.invoke('sysmon:diskBench', req || {}),
    cancelDiskBench: () => ipcRenderer.invoke('sysmon:cancelDiskBench'),
    /** 掃一顆磁碟或一個資料夾的空間樹。path 必須是絕對路徑，main 會再驗一次 */
    diskTree: (rootPath) => ipcRenderer.invoke('sysmon:diskTree', rootPath),
    diskTreeCancel: () => ipcRenderer.invoke('sysmon:diskTreeCancel'),
    // 風扇控制：只送 identifier 與數字，main 會對照即時通道清單驗過
    fanList: () => ipcRenderer.invoke('sysmon:fanList'),
    fanEnable: (on) => ipcRenderer.invoke('sysmon:fanEnable', on === true),
    fanSetChannel: (id, patch) => ipcRenderer.invoke('sysmon:fanSetChannel', id, patch || {}),
    fanIdentify: (id) => ipcRenderer.invoke('sysmon:fanIdentify', id),
    fanResetAll: () => ipcRenderer.invoke('sysmon:fanResetAll'),
    fanTaskStatus: () => ipcRenderer.invoke('sysmon:fanTaskStatus'),
    fanTaskInstall: () => ipcRenderer.invoke('sysmon:fanTaskInstall'),
    ocStatus: () => ipcRenderer.invoke('sysmon:ocStatus'),
    ocSetDraft: (patch) => ipcRenderer.invoke('sysmon:ocSetDraft', patch || {}),
    ocApply: (opts) => ipcRenderer.invoke('sysmon:ocApply', { confirmed: opts?.confirmed === true }),
    ocAuthorize: () => ipcRenderer.invoke('sysmon:ocAuthorize'),
    ocReset: () => ipcRenderer.invoke('sysmon:ocReset'),

    /** @param {(payload: { type: string, data: any }) => void} callback */
    onEvent: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('sysmon:event', handler)
      return () => ipcRenderer.removeListener('sysmon:event', handler)
    }
  },

  // ===== 收音與鏡頭 =====
  // kind 是 'mic' | 'camera'；網址、路徑與安裝參數都在 main。
  studio: {
    status: () => ipcRenderer.invoke('studio:status'),
    configure: (kind, patch) => ipcRenderer.invoke('studio:configure', kind, patch || {}),
    watch: (kind, on) => ipcRenderer.invoke('studio:watch', kind, on === true),
    download: (kind) => ipcRenderer.invoke('studio:download', kind),
    cancelDownload: () => ipcRenderer.invoke('studio:cancelDownload'),
    installCable: () => ipcRenderer.invoke('studio:installCable'),
    openCablePage: () => ipcRenderer.invoke('studio:openCablePage'),
    openCameraSettings: () => ipcRenderer.invoke('studio:openCameraSettings'),
    installCamera: () => ipcRenderer.invoke('studio:installCamera'),
    uninstallCamera: () => ipcRenderer.invoke('studio:uninstallCamera'),
    sample: () => ipcRenderer.invoke('studio:sample'),
    pickImage: () => ipcRenderer.invoke('studio:pickImage'),
    /** @param {(payload: any) => void} callback */
    onEvent: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('studio:event', handler)
      return () => ipcRenderer.removeListener('studio:event', handler)
    }
  },

  // ===== 手勢滑鼠 =====
  hands: {
    status: () => ipcRenderer.invoke('hands:status'),
    configure: (patch) => ipcRenderer.invoke('hands:configure', patch || {}),
    start: () => ipcRenderer.invoke('hands:start'),
    stop: () => ipcRenderer.invoke('hands:stop'),
    watch: (on) => ipcRenderer.invoke('hands:watch', on === true),
    openSettings: () => ipcRenderer.invoke('hands:openSettings'),
    /** 手勢開著沒有：先給一次現在的，之後變了再給；每一頁都收得到 @param {(on: boolean) => void} callback */
    onLive: (callback) => {
      const handler = (_event, on) => callback(on === true)
      ipcRenderer.on('hands:live', handler)
      void ipcRenderer.invoke('hands:live').then((result) => callback(result?.data === true)).catch(() => {})
      return () => ipcRenderer.removeListener('hands:live', handler)
    },
    /** @param {(payload: any) => void} callback */
    onEvent: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('hands:event', handler)
      return () => ipcRenderer.removeListener('hands:event', handler)
    }
  },

  // ===== 匯出與匯入 =====
  transfer: {
    status: () => ipcRenderer.invoke('transfer:status'),
    scan: () => ipcRenderer.invoke('transfer:scan'),
    exportTo: (ids, password) => ipcRenderer.invoke('transfer:export', ids, password),
    reveal: () => ipcRenderer.invoke('transfer:reveal'),
    choose: () => ipcRenderer.invoke('transfer:choose'),
    inspect: (password) => ipcRenderer.invoke('transfer:inspect', password),
    importFrom: (ids) => ipcRenderer.invoke('transfer:import', ids),
    cancel: () => ipcRenderer.invoke('transfer:cancel'),
    restart: () => ipcRenderer.invoke('transfer:restart'),
    openOld: () => ipcRenderer.invoke('transfer:openOld'),
    clearOld: () => ipcRenderer.invoke('transfer:clearOld'),
    onProgress: (callback) => { ipcRenderer.on('transfer:progress', (_event, payload) => callback(payload)) }
  },

  // ===== 手機連線 =====
  remote: {
    status: () => ipcRenderer.invoke('remote:status'),
    configure: (patch) => ipcRenderer.invoke('remote:configure', patch),
    pair: () => ipcRenderer.invoke('remote:pair'),
    cancelPair: () => ipcRenderer.invoke('remote:cancelPair'),
    renameDevice: (id, name) => ipcRenderer.invoke('remote:renameDevice', id, name),
    removeDevice: (id) => ipcRenderer.invoke('remote:removeDevice', id),
    ringDevice: (id) => ipcRenderer.invoke('remote:ringDevice', id),
    /** 手機正在用自己寬度的終端機 */
    heldSizes: () => ipcRenderer.invoke('remote:heldSizes'),
    takeBack: (id) => ipcRenderer.invoke('remote:takeBack', id),
    onStatus: (callback) => { ipcRenderer.on('remote:status', (_event, payload) => callback(payload)) },
    onPaired: (callback) => { ipcRenderer.on('remote:paired', (_event, payload) => callback(payload)) },
    /** 手機動了專案、終端機或設定：重抓 */
    onChanged: (callback) => { ipcRenderer.on('remote:changed', (_event, payload) => callback(payload)) },
    onTermSize: (callback) => { ipcRenderer.on('remote:termSize', (_event, payload) => callback(payload)) }
  },

  // ===== Axon（AI 助手）=====
  axon: {
    state: () => ipcRenderer.invoke('axon:state'),
    open: (id, before) => ipcRenderer.invoke('axon:open', id, before || 0),
    /** @param {{ id?: string, text: string, quotes?: string[], files: string[], images: string[] }} message */
    send: (message) => ipcRenderer.invoke('axon:send', message),
    stop: (id) => ipcRenderer.invoke('axon:stop', id),
    answer: (askId, value) => ipcRenderer.invoke('axon:answer', askId, value),
    createChannel: (input) => ipcRenderer.invoke('axon:createChannel', input),
    updateChannel: (id, patch) => ipcRenderer.invoke('axon:updateChannel', id, patch),
    removeChannel: (id) => ipcRenderer.invoke('axon:removeChannel', id),
    createCategory: (name) => ipcRenderer.invoke('axon:createCategory', name),
    renameCategory: (id, name) => ipcRenderer.invoke('axon:renameCategory', id, name),
    removeCategory: (id) => ipcRenderer.invoke('axon:removeCategory', id),
    toggleBookmark: (payload) => ipcRenderer.invoke('axon:toggleBookmark', payload),
    removeBookmark: (id) => ipcRenderer.invoke('axon:removeBookmark', id),
    openOverlay: (mode) => ipcRenderer.invoke('axon:openOverlay', mode || 'type'),
    testGlow: () => ipcRenderer.invoke('axon:testGlow'),
    openFolder: (id) => ipcRenderer.invoke('axon:openFolder', id || ''),
    openPlace: (which) => ipcRenderer.invoke('axon:openPlace', which),
    image: (id, name) => ipcRenderer.invoke('axon:image', id, name),
    cancelSchedule: (id) => ipcRenderer.invoke('axon:cancelSchedule', id),
    tuneSchedule: (id, action) => ipcRenderer.invoke('axon:tuneSchedule', id, action),
    configure: (patch) => ipcRenderer.invoke('axon:configure', patch),
    recordHotkey: (on) => ipcRenderer.invoke('axon:recordHotkey', on),
    resources: () => ipcRenderer.invoke('axon:resources'),
    saveMemory: (text, base) => ipcRenderer.invoke('axon:saveMemory', text, base),
    viewing: (id) => ipcRenderer.invoke('axon:viewing', id || ''),
    voiceStart: (threadId) => ipcRenderer.invoke('axon:voiceStart', threadId || 'daily'),
    voiceStop: () => ipcRenderer.invoke('axon:voiceStop'),
    voiceAudio: (b64) => ipcRenderer.send('axon:voiceAudio', b64),
    wakeInstall: () => ipcRenderer.invoke('axon:wakeInstall'),
    wakeRemove: () => ipcRenderer.invoke('axon:wakeRemove'),
    gazeCalibrate: () => ipcRenderer.invoke('axon:gazeCalibrate'),
    gazeCancelCalibration: () => ipcRenderer.invoke('axon:gazeCancelCalibration'),
    gazeClearCalibration: () => ipcRenderer.invoke('axon:gazeClearCalibration'),
    onSpeakAudio: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('axon:speakAudio', handler)
      return () => ipcRenderer.removeListener('axon:speakAudio', handler)
    },
    onSettingsSync: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('axon:settingsSync', handler)
      return () => ipcRenderer.removeListener('axon:settingsSync', handler)
    },
    /** @param {(payload: any) => void} callback */
    onEvent: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('axon:event', handler)
      return () => ipcRenderer.removeListener('axon:event', handler)
    },
    /** @param {(payload: any) => void} callback */
    onVoice: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('axon:voice', handler)
      return () => ipcRenderer.removeListener('axon:voice', handler)
    }
  },

  // ===== 使用時長（Tai 相容庫）=====
  // kind 與日期在 main 驗過；執行檔路徑與 SQL 不出 main。
  screentime: {
    status: () => ipcRenderer.invoke('screentime:status'),
    /** @param {{ kind: 'app'|'web', from: string, to: string }} q 日期 YYYY-MM-DD，含頭尾 */
    insight: (q) => ipcRenderer.invoke('screentime:insight', q),
    /** @param {number[]} ids 應用編號 @returns 編號 → 圖示 data URL */
    icons: (ids) => ipcRenderer.invoke('screentime:icons', ids),
    /** @param {{ kind?: 'app'|'web', stamp?: string }} q */
    drill: (q) => ipcRenderer.invoke('screentime:drill', q || {}),
    /** @param {{ kind: 'app'|'web', from: string, to: string }} q */
    exportCsv: (q) => ipcRenderer.invoke('screentime:export', q),
    openFolder: () => ipcRenderer.invoke('screentime:openFolder')
  },

  // ===== HF模型（本機 llama.cpp router）=====
  // 這裡送得出去的只有 repoId／變體 id／模型 id：下載網址由 main 從 repoId 組，
  // router 的 api key 不出 main。要匯入本機檔案也是 main 開對話框，這裡沒有路徑參數。
  hfmodels: {
    /** @param {string} query @param {'downloads'|'likes'|'lastModified'} [sort] */
    search: (query, sort, filters) => ipcRenderer.invoke('hfmodels:search', query, sort, filters),
    /** 一個 repo 有哪些量化變體、哪些已經裝了 */
    inspect: (repoId) => ipcRenderer.invoke('hfmodels:inspect', repoId),
    /** 還沒下載就先算「跑不跑得動」（main 用 HTTP Range 抓檔頭前 1MB） */
    preview: (repoId, variantId) => ipcRenderer.invoke('hfmodels:preview', repoId, variantId),
    /** 詳情面板：模型卡、README、每個量化的大小與可行性 */
    detail: (repoId) => ipcRenderer.invoke('hfmodels:detail', repoId),
    install: (repoId, variantId) => ipcRenderer.invoke('hfmodels:install', repoId, variantId),
    cancelInstall: (variantId) => ipcRenderer.invoke('hfmodels:cancelInstall', variantId),
    list: () => ipcRenderer.invoke('hfmodels:list'),
    remove: (id) => ipcRenderer.invoke('hfmodels:remove', id),
    /** 走系統對話框選 .gguf（沒有路徑參數） */
    import: () => ipcRenderer.invoke('hfmodels:import'),
    /** 模型資料夾的路徑（renderer 用 App 的檔案頁開，使用者要自己把 gguf 拖進去） */
    openFolder: () => ipcRenderer.invoke('hfmodels:openFolder'),
    /** 手動拖檔進去之後重新掃描 */
    rescan: () => ipcRenderer.invoke('hfmodels:rescan'),
    /** @param {string} id @param {{ requested?: object, rawArgs?: string }} patch */
    updateSettings: (id, patch) => ipcRenderer.invoke('hfmodels:updateSettings', id, patch),
    /** 重跑官方的 llama-fit-params（實際載一次模型量記憶體） */
    refreshFit: (id) => ipcRenderer.invoke('hfmodels:refreshFit', id),
    /** 實測調校：跑 llama-bench 比幾組候選參數 */
    tune: (id) => ipcRenderer.invoke('hfmodels:tune', id),
    /** 一鍵自動調參：fit 量記憶體 → bench 實測挑最快 */
    autoTune: (id) => ipcRenderer.invoke('hfmodels:autoTune', id),
    /** 執行環境＋裝置＋CPU＋資料夾＋有沒有 token 一次給 */
    hardware: () => ipcRenderer.invoke('hfmodels:hardware'),
    /** 走系統對話框換模型資料夾（沒有路徑參數） */
    chooseDir: () => ipcRenderer.invoke('hfmodels:chooseDir'),
    /** HF Token 只寫不讀：回的是 { hasToken } */
    setToken: (token) => ipcRenderer.invoke('hfmodels:setToken', token),
    tokenStatus: () => ipcRenderer.invoke('hfmodels:tokenStatus'),
    /** 只回 { running, port }——金鑰留在 main */
    runtimeStatus: () => ipcRenderer.invoke('hfmodels:runtimeStatus'),
    startRuntime: () => ipcRenderer.invoke('hfmodels:startRuntime'),
    stopRuntime: () => ipcRenderer.invoke('hfmodels:stopRuntime'),
    device: () => ipcRenderer.invoke('hfmodels:device'),
    /** 重算每顆模型的參數並重啟 router（preset 只在啟動時讀） */
    applyPresets: () => ipcRenderer.invoke('hfmodels:applyPresets'),
    loadModel: (id) => ipcRenderer.invoke('hfmodels:loadModel', id),
    unloadModel: (id) => ipcRenderer.invoke('hfmodels:unloadModel', id),
    /** 儀表板：GPU／用量／本機端點／log（沒有 api key） */
    dashboard: () => ipcRenderer.invoke('hfmodels:dashboard'),
    /** @param {(payload: { type: string, [k: string]: any }) => void} callback 下載進度等事件 */
    onEvent: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('hfmodels:event', handler)
      return () => ipcRenderer.removeListener('hfmodels:event', handler)
    }
  },

  // ===== 錄音機的錄音檔／即時字幕的逐字稿 =====
  // 回傳一律 { ok, data } / { ok, error }；檔名與 id 由 main 驗樣式，組不出別的路徑
  sttArchive: {
    recordings: () => ipcRenderer.invoke('sttArchive:recordings'),
    /** 只收 rec-<13 位毫秒>.webm，路徑由 main 組 @param {string} name */
    resolveRecording: (name) => ipcRenderer.invoke('sttArchive:resolveRecording', name),
    /** @param {string} name @param {Uint8Array} bytes */
    appendRecording: (name, bytes) => ipcRenderer.invoke('sttArchive:appendRecording', name, bytes),
    readRecording: (name) => ipcRenderer.invoke('sttArchive:readRecording', name),
    deleteRecording: (name) => ipcRenderer.invoke('sttArchive:deleteRecording', name),
    openRecordings: () => ipcRenderer.invoke('sttArchive:openRecordings'),
    transcripts: () => ipcRenderer.invoke('sttArchive:transcripts'),
    /** @param {string} id @param {{ key: string, source: string, translation: string }} entry */
    appendTranscript: (id, entry) => ipcRenderer.invoke('sttArchive:appendTranscript', id, entry),
    readTranscript: (id) => ipcRenderer.invoke('sttArchive:readTranscript', id),
    deleteTranscript: (id) => ipcRenderer.invoke('sttArchive:deleteTranscript', id),
    fileTranscripts: () => ipcRenderer.invoke('sttArchive:fileTranscripts'),
    /** @param {{ name: string, text: string }} entry */
    saveFileTranscript: (entry) => ipcRenderer.invoke('sttArchive:saveFileTranscript', entry),
    readFileTranscript: (id) => ipcRenderer.invoke('sttArchive:readFileTranscript', id),
    deleteFileTranscript: (id) => ipcRenderer.invoke('sttArchive:deleteFileTranscript', id)
  },

  // ===== 語音輸入（全域右 Alt）=====
  // 熱鍵、ASR 模型、整理用的供應商與剪貼簿都在 main；這裡只送得出錄好的 PCM 與字典字串。
  dictation: {
    status: () => ipcRenderer.invoke('dictation:status'),
    /** 依 store 的 dictationEnabled 重新掛上／拔掉全域熱鍵 */
    refresh: () => ipcRenderer.invoke('dictation:refresh'),
    /**
     * 錄完一段就送進來：ASR → 字典 → LLM 整理 → 貼到游標處 → 存紀錄
     * @param {{ samples: Float32Array, sampleRate: number, durationMs: number }} req
     */
    submit: (req) => ipcRenderer.invoke('dictation:submit', req),
    /** @param {{ limit?: number }} [query] */
    records: (query) => ipcRenderer.invoke('dictation:records', query || {}),
    deleteRecord: (id) => ipcRenderer.invoke('dictation:deleteRecord', id),
    clearRecords: () => ipcRenderer.invoke('dictation:clearRecords'),
    dictionary: () => ipcRenderer.invoke('dictation:dictionary'),
    /** @param {{ from: string, to: string }} entry */
    saveTerm: (entry) => ipcRenderer.invoke('dictation:saveTerm', entry),
    deleteTerm: (from) => ipcRenderer.invoke('dictation:deleteTerm', from),
    vocabulary: () => ipcRenderer.invoke('dictation:vocabulary'),
    addVocabulary: (raw) => ipcRenderer.invoke('dictation:addVocabulary', raw),
    removeVocabulary: (word) => ipcRenderer.invoke('dictation:removeVocabulary', word),
    /** @param {(payload: { type: string, data: any }) => void} callback */
    onEvent: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('dictation:event', handler)
      return () => ipcRenderer.removeListener('dictation:event', handler)
    },

    // --- 桌面指示器（另一扇視窗）---
    // 主視窗把「正在錄／音量多大／出什麼錯」推給 main，main 再決定指示器要不要出現、
    // 出現在哪一面螢幕。指示器那一側只收畫面資料，送得出去的只有 ✕／✓ 與翻譯語言。
    /** @param {{ state: string, level?: number, message?: string }} payload */
    hudState: (payload) => ipcRenderer.invoke('dictation:hudState', payload),
    /** `translate:<語言>`＝改翻譯語言，空的＝不翻譯 @param {'cancel'|'stop'|'pointerIn'|'pointerOut'|`translate:${string}`|`area:${string}`} action */
    hudAction: (action) => ipcRenderer.invoke('dictation:hudAction', action),
    /** @param {(payload: { state: string, level: number, message: string, translate?: object }) => void} callback */
    onHud: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('dictation:hud', handler)
      return () => ipcRenderer.removeListener('dictation:hud', handler)
    }
  },

  // ===== 聊天（雲端串流）=====
  chat: {
    /** @returns {Promise<Array<{ id: string, title: string, updatedAt: number, folderId: string, messageCount: number, streaming: boolean }>>} */
    list: () => ipcRenderer.invoke('chat:list'),
    get: (id) => ipcRenderer.invoke('chat:get', id),
    /** @param {string} [folderId] 放進哪個資料夾（空＝未分類）；取樣參數由 main 帶預設值 */
    create: (folderId, site) => ipcRenderer.invoke('chat:create', folderId, site),
    setWebUrl: (id, url) => ipcRenderer.invoke('chat:setWebUrl', id, url),
    setWebTitle: (id, title, url) => ipcRenderer.invoke('chat:setWebTitle', id, title, url),
    delete: (id) => ipcRenderer.invoke('chat:delete', id),
    rename: (id, title) => ipcRenderer.invoke('chat:rename', id, title),
    /** @param {Array<string | { id: string, folderId: string }>} items 側欄拖曳後的完整順序；main 只接受既有 id */
    reorder: (items) => ipcRenderer.invoke('chat:reorder', items),
    setParams: (id, params) => ipcRenderer.invoke('chat:setParams', id, params),
    editMessage: (id, index, text) => ipcRenderer.invoke('chat:editMessage', id, index, text),
    deleteMessage: (id, index) => ipcRenderer.invoke('chat:deleteMessage', id, index),
    fork: (id, index) => ipcRenderer.invoke('chat:fork', id, index),
    export: (id) => ipcRenderer.invoke('chat:export', id),
    folders: () => ipcRenderer.invoke('chat:folders'),
    createFolder: (name) => ipcRenderer.invoke('chat:createFolder', name),
    updateFolder: (id, patch) => ipcRenderer.invoke('chat:updateFolder', id, patch),
    deleteFolder: (id) => ipcRenderer.invoke('chat:deleteFolder', id),
    /** @param {string[]} ids 資料夾拖曳後的順序；main 只接受既有 id */
    reorderFolders: (ids) => ipcRenderer.invoke('chat:reorderFolders', ids),
    moveToFolder: (id, folderId) => ipcRenderer.invoke('chat:moveToFolder', id, folderId),
    scanModels: (providerId) => ipcRenderer.invoke('chat:scanModels', providerId),
    /**
     * 模型選單的選項（含 main 合成的「本機模型」那一組）。
     * 不要改回自己讀 `chatProviders`——那樣看不到本機模型。
     */
    providerOptions: () => ipcRenderer.invoke('chat:providerOptions'),
    /**
     * model 與歷史都由 main 決定，這裡只給對話 id、文字與圖片 data URL
     * @param {{ reqId: string, conversationId: string, text?: string, images?: string[], regenerate?: boolean }} req
     * @returns {Promise<{ ok: boolean, content?: string, aborted?: boolean, error?: string }>}
     */
    send: (req) => ipcRenderer.invoke('chat:send', req),
    abort: (reqId) => ipcRenderer.invoke('chat:abort', reqId),
    /**
     * 讀回附件圖片（main 驗證檔名，renderer 拿不到路徑）
     * @param {string} name
     * @returns {Promise<string>} data URL，失敗回空字串
     */
    image: (name) => ipcRenderer.invoke('chat:image', name),
    saveImage: (name) => ipcRenderer.invoke('chat:saveImage', name),
    /** @param {(payload: { reqId: string, text: string, kind: 'content'|'reasoning' }) => void} callback */
    onDelta: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('chat:delta', handler)
      return () => ipcRenderer.removeListener('chat:delta', handler)
    },
    /** AI 取好標題時通知 @param {(payload: { conversationId: string, title: string }) => void} callback */
    onTitle: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('chat:title', handler)
      return () => ipcRenderer.removeListener('chat:title', handler)
    }
  },

  // ===== 獨立編輯視窗（只能讀寫 main 替這扇窗開的那個檔案）=====
  editorFile: {
    /** @param {string} [encoding] 指定編碼重開；不給就自動判斷 */
    load: (encoding) => ipcRenderer.invoke('editorFile:load', encoding),
    /** @param {string} [encoding] 換成這個編碼存（utf8／utf8bom／utf16le） */
    save: (content, mtimeMs, encoding) => ipcRenderer.invoke('editorFile:save', content, mtimeMs, encoding),
    saveAs: (content) => ipcRenderer.invoke('editorFile:saveAs', content),
    openPicked: () => ipcRenderer.invoke('editorFile:openPicked'),
    readDisk: () => ipcRenderer.invoke('editorFile:readDisk'),
    previewHtml: (content) => ipcRenderer.invoke('editorFile:previewHtml', content),
    reveal: () => ipcRenderer.invoke('editorFile:reveal'),
    copyPath: () => ipcRenderer.invoke('editorFile:copyPath'),
    clipboardText: () => ipcRenderer.invoke('editorFile:clipboardText'),
    stat: () => ipcRenderer.invoke('editorFile:stat'),
    openLink: (link) => ipcRenderer.invoke('editorFile:openLink', link),
    bigOpen: () => ipcRenderer.invoke('editorFile:bigOpen'),
    bigRows: (start, count) => ipcRenderer.invoke('editorFile:bigRows', start, count),
    bigLine: (line) => ipcRenderer.invoke('editorFile:bigLine', line),
    bigFind: (query, afterRow, matchCase) => ipcRenderer.invoke('editorFile:bigFind', query, afterRow, matchCase),
    setDirty: (dirty) => ipcRenderer.invoke('editorFile:setDirty', dirty),
    close: () => ipcRenderer.invoke('editorFile:close'),
    onCloseRequest: (callback) => {
      const handler = () => callback()
      ipcRenderer.on('editorFile:closeRequest', handler)
      return () => ipcRenderer.removeListener('editorFile:closeRequest', handler)
    }
  },

  // ===== 整機檔案總管（絕對路徑由 main 的 explorer/paths.js 收斂）=====
  explorer: {
    bootstrap: () => ipcRenderer.invoke('explorer:bootstrap'),
    saveState: (patch) => ipcRenderer.invoke('explorer:saveState', patch),
    savePlaces: (list) => ipcRenderer.invoke('explorer:savePlaces', list),
    addPlace: (spec) => ipcRenderer.invoke('explorer:addPlace', spec),
    removePlace: (id) => ipcRenderer.invoke('explorer:removePlace', id),
    connectShare: (spec) => ipcRenderer.invoke('explorer:connectShare', spec),
    pickFolder: () => ipcRenderer.invoke('explorer:pickFolder'),
    resolvePath: (target) => ipcRenderer.invoke('explorer:resolvePath', target),
    /** 解壓縮：items 是 .zip 本身或壓縮檔裡的項目；toDir 省略＝解到壓縮檔旁邊 */
    extract: (items, toDir) => ipcRenderer.invoke('explorer:extract', items, toDir),
    createShortcut: (target, toDir) => ipcRenderer.invoke('explorer:createShortcut', target, toDir),
    listDrives: () => ipcRenderer.invoke('explorer:listDrives'),
    driveInfo: () => ipcRenderer.invoke('explorer:driveInfo'),
    listDevices: () => ipcRenderer.invoke('explorer:listDevices'),
    onDevicesChanged: (callback) => {
      const handler = () => callback()
      ipcRenderer.on('explorer:devicesChanged', handler)
      return () => ipcRenderer.removeListener('explorer:devicesChanged', handler)
    },
    listDir: (dirPath, opts) => ipcRenderer.invoke('explorer:listDir', dirPath, opts),
    preview: (filePath) => ipcRenderer.invoke('explorer:preview', filePath),
    /** 大預覽：Markdown、文字、程式碼、json、csv（太長只給開頭） */
    readText: (filePath) => ipcRenderer.invoke('explorer:readText', filePath),
    /** 大預覽：網頁檔的站台網址（`vi-preview://`） */
    previewHtml: (filePath) => ipcRenderer.invoke('explorer:previewHtml', filePath),
    onPreviewEscape: (callback) => {
      const handler = () => callback()
      ipcRenderer.on('explorer:previewEscape', handler)
      return () => ipcRenderer.removeListener('explorer:previewEscape', handler)
    },
    /** 大預覽的來源網址（`vi-media://`）。側欄小預覽才用 `inspect` 的 data: URI（卡 2MB）。 */
    mediaUrl: (filePath) => ipcRenderer.invoke('explorer:mediaUrl', filePath),
    inspect: (filePath) => ipcRenderer.invoke('explorer:inspect', filePath),
    details: (filePath) => ipcRenderer.invoke('explorer:details', filePath),
    createEntry: (dirPath, name, dir) => ipcRenderer.invoke('explorer:createEntry', dirPath, name, dir),
    renameEntry: (target, name) => ipcRenderer.invoke('explorer:renameEntry', target, name),
    removeEntry: (target, opts) => ipcRenderer.invoke('explorer:removeEntry', target, opts),
    removeEntries: (items, opts) => ipcRenderer.invoke('explorer:removeEntries', items, opts),
    restoreEntry: (key) => ipcRenderer.invoke('explorer:restoreEntry', key),
    purgeEntry: (key) => ipcRenderer.invoke('explorer:purgeEntry', key),
    emptyRecycle: () => ipcRenderer.invoke('explorer:emptyRecycle'),
    openPath: (target) => ipcRenderer.invoke('explorer:openPath', target),
    fileIcon: (target, opts) => ipcRenderer.invoke('explorer:fileIcon', target, opts),
    /** 把選取的檔案交給 Windows 的原生拖放（拖進瀏覽器上傳框、桌面）。
     *  只能在 dragstart 當下呼叫，promise 要等使用者放手才 resolve。
     *  @param {string[]} list */
    startDrag: (list) => ipcRenderer.invoke('explorer:startDrag', list),
    shellMenu: (spec) => ipcRenderer.invoke('explorer:shellMenu', spec),
    shellInvoke: (token, cmd, dir) => ipcRenderer.invoke('explorer:shellInvoke', token, cmd, dir),
    shellRelease: (token) => ipcRenderer.invoke('explorer:shellRelease', token),
    /** Linux 限定：右鍵「解壓縮到這裡」同名確認、內容視窗、改權限（Windows 回 UNSUPPORTED） */
    linuxShellConfirm: (id, accept) => ipcRenderer.invoke('explorer:linuxShellConfirm', id, accept),
    linuxProperties: (list) => ipcRenderer.invoke('explorer:linuxProperties', list),
    linuxPropertiesSize: (list, token) => ipcRenderer.invoke('explorer:linuxPropertiesSize', list, token),
    linuxPropertiesCancel: (token) => ipcRenderer.invoke('explorer:linuxPropertiesCancel', token),
    linuxChmod: (target, mode) => ipcRenderer.invoke('explorer:linuxChmod', target, mode),
    onLinuxPropertiesSize: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('explorer:linuxPropertiesSize', handler)
      return () => ipcRenderer.removeListener('explorer:linuxPropertiesSize', handler)
    },
    copyImage: (filePath) => ipcRenderer.invoke('explorer:copyImage', filePath),
    setClipboard: (items, mode) => ipcRenderer.invoke('explorer:setClipboard', items, mode),
    clipboardState: () => ipcRenderer.invoke('explorer:clipboardState'),
    paste: (toDir) => ipcRenderer.invoke('explorer:paste', toDir),
    dropEntries: (items, toDir, mode) => ipcRenderer.invoke('explorer:dropEntries', items, toDir, mode),
    operationCancel: (id) => ipcRenderer.invoke('explorer:operationCancel', id),
    operationRetry: (id) => ipcRenderer.invoke('explorer:operationRetry', id),
    operationUndo: (id) => ipcRenderer.invoke('explorer:operationUndo', id),
    operationState: () => ipcRenderer.invoke('explorer:operationState'),
    setOperationPolicy: (opts) => ipcRenderer.invoke('explorer:setOperationPolicy', opts),
    watch: (dirPath) => ipcRenderer.invoke('explorer:watch', dirPath),
    watchDirs: (dirPaths) => ipcRenderer.invoke('explorer:watchDirs', dirPaths),
    unwatch: () => ipcRenderer.invoke('explorer:unwatch'),
    uffsStatus: () => ipcRenderer.invoke('explorer:uffsStatus'),
    /** @param {string} pattern @param {object} [filters] 類型／日期／大小／位置篩選，由 main 驗證 */
    uffsSearch: (pattern, filters) => ipcRenderer.invoke('explorer:uffsSearch', pattern, filters || {}),
    uffsCancel: () => ipcRenderer.invoke('explorer:uffsCancel'),
    uffsEnsure: (opts) => ipcRenderer.invoke('explorer:uffsEnsure', opts),
    folderSize: (dirPath, token) => ipcRenderer.invoke('explorer:folderSize', dirPath, token),
    folderSizeCancel: (token) => ipcRenderer.invoke('explorer:folderSizeCancel', token),
    /** 背景算子資料夾大小；lane 'main'｜'second'，同 lane 新的取消舊的 */
    dirSizes: (dirPath, lane) => ipcRenderer.invoke('explorer:dirSizes', dirPath, lane),
    dirSizesCancel: (lane) => ipcRenderer.invoke('explorer:dirSizesCancel', lane),
    onChanged: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('explorer:changed', handler)
      return () => ipcRenderer.removeListener('explorer:changed', handler)
    },
    onUffsProgress: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('explorer:uffsProgress', handler)
      return () => ipcRenderer.removeListener('explorer:uffsProgress', handler)
    },
    onDirSizesProgress: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('explorer:dirSizesProgress', handler)
      return () => ipcRenderer.removeListener('explorer:dirSizesProgress', handler)
    },
    onFolderSizeProgress: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('explorer:folderSizeProgress', handler)
      return () => ipcRenderer.removeListener('explorer:folderSizeProgress', handler)
    },
    onOperation: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('explorer:operation', handler)
      return () => ipcRenderer.removeListener('explorer:operation', handler)
    }
  }
})
