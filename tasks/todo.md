# AxonDeck todo
最後更新：2026-12-27

> 交接、現況、待辦都在本檔（嚴格 ≤100 行）；規則與地雷見 [AGENTS.md](../AGENTS.md)，判斷原則見 [lessons.md](./lessons.md)，功能說明見 README。壓縮前的完整歷史：`git log -- CONTEXT.md tasks/todo.md`。

## 現況（交接）

- AxonDeck（v1.40 前叫 VoiceInk）：跨平台（Windows 主力＋macOS＋Linux）Electron AI 工作台，Vanilla JS＋Vite，Electron 43.7.5；準備發行 v2.0.0（版號已升、**尚未 push／tag／發布**；發行前必修 `ccswitch/migrate.js`＋`cloud-providers.js` `withDefaults`：①舊供應商三格留空或選到用途非 chat 的模型時，搬移後 Claude Code 會悄悄改送到另一家（別家金鑰與費用）→ 三格全空不寫 `claudeModels`／`claudePending`、自訂留空補 Claude 預設模型、選過的模型改成 chat；②內建四家同網址不同金鑰，舊的那把會不見 → 另加一筆；③模型名手打 `[1m]` 每次 400 → 剝掉並設 context1m；④舊 `oauthAccounts` 權杖沒刪。修完重跑 lint／測試、重打安裝檔再發；發行後盯 release-linux arm64，新原生程式第一次編）。Windows 資料在 `%APPDATA%/axondeck/`（舊安裝沿用 `voiceink`）。2026-12-06 macOS 移植（`feat/macos-port`）併進 master，與既有 Linux 移植整合成三平台，規則見 AGENTS「三平台開發」。
- 十三頁 `data-page`（含 `axon`、`hands`、`studio`）：`chat`（SI：Agent／Chat，主區 `setChatPaneMode('chat'|'workspace'|'web'|'telegram'|'tools')`；對話參數為貼著按鈕的浮動彈窗 `.chat-params-popover`，改了自動存）、`browser`、`explorer`、`stt`、`translate`、`speech`、`imagegen`（iframe Miroxen）、`sysmon`、`hfmodels`（Local SI）、`settings`。導覽順序 localStorage `navOrder`，圖示 `ws-tool-icons.js`。SI 版面由 `si-layout.js` 管：標題列兩顆收合左右側欄（localStorage），專案模式額度條搬進 `#termMain` 底、三顆入口 `#quotaDock`（供應商／用量統計／合併後的 Port·資源，無手動同步與 Port 重整鈕，皆自動更新）搬到右側欄底（右欄收起／≤900px 回條上），抽屜高度由 `fitDrawer` 量成蓋滿上方那塊。原 CC Proxy 頁已拆：供應商／用量統計是額度條抽屜、MCP／子代理（`cc-agents.js`）／外掛（`cc-plugins.js`）／Skills／規則檔（可一鍵同步到各家，`skills.syncRules`）／Hooks（唯讀，`cc-loaded.js`）是「AI 設定」（`tools` 主畫面，分頁一次看一種，外框、篩選與每列長相在 `cc-tools-view.js` 的 `itemRow`）、AGY 與 CLI 版本在設定頁，邏輯仍在 `ccswitch-page.js`。設定頁是一整頁（基本、外觀、模型設定、反向代理、CLI 版本、安裝），左側導航點了捲過去、捲動時跟著亮；各區進畫面才載入（`IntersectionObserver`，AGY 離開畫面就停輪詢）。
- 2026-12-01 精簡：`scripts/` 只留建置工具與 AGENTS「驗證方式」表列的核心守門腳本（其餘 226 支測試／探針已刪，查 git log 可取回），程式碼總行數 21.9 萬→16.7 萬。
- GPU 可重建圖片快取預設 64 MiB（`main.js` 的 `force-gpu-mem-discardable-limit-mb`，啟動參數可覆寫）；未做長時重度媒體回歸。2026-12-18：背景頁滿 1 分鐘放掉畫面＋外殼被蓋住不畫，各頁逛過後停在設定頁實測 306→82 MB；agy 背景更新器跳黑視窗已關；agy 輸入框卡 `Read loop` 雜訊會自動重畫清掉。
- 2026-12-22 終端機通知改「送出一次最多講一次」；側欄／分頁狀態改用 AI CLI 自己報的（五家在 Windows 實測，v1.98.2；要重開終端機宿主才全部生效，規則見 AGENTS 終端機段）。

### 跨模組架構
- 每頁一個 WebContentsView（`page-windows.js`），主視窗外殼是 `index.html?host=1`；`app.js` 先 import `page-content.js` 移除非本頁 `.page`，外置對話框用 `data-page-content`。maximize／restore 要重設 view 尺寸；外殼標題列不設拖曳區。
- 預載與回收：第一頁好了 12 秒後只預載最常用 1 頁（`recentPages().slice(0, 1)`）；非 `chat` 功能頁隱藏滿 10 分鐘且無背景工作（`registerRetireGuard`）自動回收 renderer；量切頁用 `probe-page-switch.js`。
- 2026-12-15 效能與 Rust 重構：擴充功能＋網頁分區改首次使用才載；檔案總管殼層改 Rust `axondeck-shell.exe`（33.5→0.33 MB、`listDir` 0.8ms）；清掉重複打包進 asar 的 `resources/*`、`@xterm` 與舊 .NET `AxonDeckHook.exe`（`app.asar` 187→134 MB＋外層少 10 MB）；感測器改按需啟動與離頁 2 分鐘自動停；打包版改跑 Vite 多頁 `dist/renderer/`（單一來源 `index.html` 建置期拆 12 份，外殼 208→6.4 KB；`main.css` 361→120 KB、共用 CSS 292→93.5 KB，9 頁冷切平均 325→166 ms）；`main.js` 延後載入非首窗模組；網頁版 AI 改 15 分鐘休眠（含切走最後一顆）、背景上限 2 顆、背景靜止 10 秒後停輪詢。
- 跨頁動作一律 `openInFilesPage`／`openUrlInApp`／`switchPage`；main 推送用 `sendToPages` 廣播給每個 `index.html`。滑鼠側鍵 `nav-history.js`＋main `pages.history`（回歸 `e2e-side-nav-cdp.js`）。
- 子程序（git、worktree、procs-json）走 utilityProcess `proc-broker.js`；IPC 外殼 `ipc-invoke.js`（`{ ok, data|error }`），`lint-ipc.js` 擋三清單對不上。
- CDP 測試三坑：切頁獨立一個 eval（`scripts/lib/page-cdp.js`）；模擬推送要廣播每個 `index.html`；`--hidden` 視窗不畫，量測先 `showInactive()`。
- 設定頁「模型設定」區把整份草稿（`cloud-providers-setting.js` 的 `draft`）寫回 `cloudProviders`：頁面 hidden 時有未存修改要立刻存，否則舊草稿蓋掉別頁寫入；「反向代理」那筆由主程序 `keepProxy` 保住，不吃草稿。舊自訂供應商搬移時帶著 `wire`（anthropic／chat／responses）與 `xApiKey`，拿掉會打錯協議。
- 共用小工具（新寫的別再抄一份）：獨立 electron-store 檔用 `serial-store.js`（懶載入＋排隊寫）；帶 `code`／`userMessage` 的錯誤用 `user-error.js` 的 `fail`；PowerShell 路徑與單引號跳脫用 `powershell.js`；本機反代的鑑權／啟停／SSE／自我測試在 `local-proxy-http.js`（`createProxyServer` 路由表）；AGY／Grok 設定頁骨架是 renderer `proxy-page.js`。

### 模組地圖（`src/main/` 除非註明）
- 聊天／網頁 AI／瀏覽器：`chat*.js`、`ai-web.js`（`SITES`／`CHAT_PATHS`）、`grok-clearance.js`、`browser-*.js`、`crx-*.js`、`web-context-menu.js`；renderer `chat-*.js`、`ai-web-page.js`、`browser-page.js`、`webview-warm.js`。
- 工作區與終端機：`workspace/`（files `resolveIn`、git、agents、agent-context、worktree、worktree-overview、media `vi-media://`、office-convert）、`terminal/`（service 門面→獨立宿主／Rust `axondeck-term`）。
- 檔案頁：`explorer/`（fs、recycle、uffs、zip、mtp、dir-sizes、media-thumbs、shell sidecar）；Windows 檔案總管縮圖 `native/axondeck-thumbs`；編輯器 `editor-window.js`／`big-text.js`；原生播放器 `native/axondeck-probe/src/bin/axondeck-media/`。
- 額度與供應商：`usage/`（七家額度、claude-accounts（Mac 登入資料在鑰匙圈：預設資料夾叫 `Claude Code-credentials`，指定資料夾再加 `-`＋路徑 sha256 前 8 碼，讀寫走 `claude-auth.js`，寫入一定要帳號名）、quota-watch／alerts／warmup）、`codeusage/`（解析全在 Rust：`usage-scan`＋Antigravity CLI `agy-usage`（rusqlite blob 串流）；pricing `RULES_VERSION = 18`；單價以 `models-dev.js` 每 12 小時抓的原廠報價為準（含長上下文級距），內建表是離線底，單價按鈕已拿掉）、`ccswitch/`（providers＝Claude Code 三格模型、migrate、opencode-models＝OpenCode 供應商與模型開關，畫面在 renderer `cc-claude-source.js`／`cc-opencode.js`、設定頁 `claude-models-setting.js`；OpenCode 設定位置認 `OPENCODE_CONFIG_DIR`／`XDG_CONFIG_HOME`；各家設定檔一律用 `claude-settings.js#writeTextFile` 寫：跟著符號連結、沿用權限、新檔 0600；mcp、toml-edit、gateway、skills、skills 刪除：捷徑只拿掉捷徑、本尊丟回收筒並清掉指向它的捷徑、agents＝自訂子代理，停用改副檔名 `.disabled`，因為 Claude 會掃子資料夾、plugins＝外掛，裝移開關叫各家 CLI；Codex 只改 config.toml 的 enabled、不給移除，手動驗證要設 `CODEX_HOME`，它不理 `USERPROFILE`、loaded＝唯讀列出共用資料夾／外掛／帳號／CLI 內建還會帶進來的 Skills、MCP、子代理與 Hooks，問各家 CLI 不自己猜；OpenCode 只問已開著的服務，`--standalone` 沒載完就回答、數量會飄）、`agy/`（設定頁「反向代理」，埠 8788；`server.js` 依模型名分流：`grok-*`→`grokproxy/`、`gpt-*`／`codex-*`（gpt-oss 除外）→`gptproxy/`（讀 `~/.codex/auth.json` 的 ChatGPT OAuth，打 `chatgpt.com/backend-api/codex`，只列 `visibility: list`），兩家共用 `agy/responses-proxy.js` 管線；日誌三家各一份由 `merged-logs.js` 合併）。供應商抽屜 2026-12-07 拿掉 Codex／Grok 兩筆（閘道仍支援 `cli` 路由），改走「反向代理」那筆（preset `agy`，一律播種）。
- 本地推論：`hfmodels/`（hub、gguf、fit、download、presets、runtime router、archs）、`models.js`（固定版本＋SHA-256）、`local-llm-router.js`、`asr-select`。
- 翻譯：`glossary.js`、`screen-translate/`、`pdf-translate/`（worker.py 隔離 Python）；語音：`breeze-tts/`、`cloud-tts/`、`dictation/`、`file-transcribe`、`live-pipeline.js`（renderer）。
- 其他：`miroxen/`、`sysmon/`（Rust 取樣器＋LHM 提權 sidecar）、`screentime/`、`app-installer/`、`updater.js`。原生：`native/axondeck-probe`（Rust：probe／term／media／shell；三平台都附 `axondeck-probe`）、`sysmon-sensors`（.NET）。2026-12-21（v1.98.0 已發，三平台 CI＋發行 workflow 全過）：VAD 改 Rust（`probe vad`，30 秒 600→150 ms）；用量 JS 解析器刪除、只剩 Rust（`test-code-usage.js` 直接跑 probe，CI 先編 probe 再跑測試）；Antigravity CLI 用量改 `agy-usage`（增量 2 s→0.05 s）；磁碟清單改 `probe drives`（PowerShell 0.64 s→0.04 s）；工作區檔名搜尋／快速開檔走目錄改 `probe walk`（家目錄 2.4 s→0.22 s）；呼叫 probe 共用 `native-probe.js#runProbe`；刪掉被 Rust 取代的舊退路（.NET 殼層／熱鍵、`probe.ps1`／`observer.ps1`、JS 搜尋／資料夾大小、PowerShell 程序清單／抬窗／手機清單／找 Tai）。probe 2.2 MB（多了 bundled SQLite）。Linux 取樣器 `linux-probe.js` 刻意留 JS（每輪 10 ms，WSL 驗不了真硬體）。WSL 跑 Linux 測試：Linux probe 暫放 `resources/probe/`（跑完刪）、`NODE_PATH=~/axondeck-linux-modules/node_modules`（Linux 版 node-pty），47/47 過。

### 各模組重點決策（細節查 git log 與 AGENTS 地雷）
- 網頁版 AI：分區 `persist:ai-<site>`（`SITES[].partition` 可借別家：Notebook／Flow／Flow Music／Antigravity 遠端共用 Gemini 的 Google 登入，對話路徑是推測的），`setupSession` 偽裝 Chrome；Grok 借 Edge／Chrome 拿 `cf_clearance`，其他看到 challenge 改回原 UA 重載。閒置 15 分鐘或背景超過 2 顆釋放 webview（切離網頁模式／功能頁／視窗隱藏也計時；有草稿／生成中／上翻／出聲不收，切回照網址重建）；`pollAiWebStatus` 只輪詢正在看、生成中或剛切走 10 秒內；`installRenderBoost` 先量高度再加 `content-visibility`。
- 內建瀏覽器：最近 2 顆 `.webview-warm` 透明疊放（display:none 丟圖塊），背景 1 小時 `sleepIdle`。擴充功能只限 `persist:wsbrowser`，商店頁自補 `webstorePrivate`／`management`（要定義成不可改）；擴充快速鍵 `crx-commands.js`、網頁與外殼快捷鍵 `browser-shortcuts.js`（含頁內尋找／縮放）；管理頁 `axon-extensions://`（「我的擴充功能」與「鍵盤快速鍵」獨立兩頁）。
- 工作區：檔案樹與檔案頁共用剪貼簿（`pasteAny` 比系統剪貼簿簽章），拖曳走 `explorer.startDrag`。AI 記錄五家（OpenCode 2 讀 `session_v2`，用量兩表合讀；agy 有些對話的 `workspace_uris` 是空的，靠 `history.jsonl`／`last_conversations.json` 認回資料夾；子代理紀錄（Claude `<對話>/subagents/`、Grok `session_kind: subagent*`、Codex `parent_thread_id`）不列，否則佔滿每家 30 筆名額；Codex 壓縮的 `.jsonl.zst` 也讀）。終端機 PTY 在獨立宿主，重開只斷線；AI 預設免批准（Claude、agy 另開 `--remote-control`；Codex 遙控要 daemon、OpenCode 走 `pair`，不加），旗標集中在 `terminal/store.js` 的 `AUTO`，`agents.js` 的 resume 字串只當 writeSession 的辨識記號；WebGL 最多 8 個，不可切走就 dispose。
- 檔案預覽：PDF（含 Office 原始版面、檔案頁 Quick Look）共用 renderer `pdf-viewer.js`：連續捲動、符合寬度／整頁、只畫附近頁、TextLayer 可選字、連結層（目錄跳頁／網址走 window.open）、切分頁記住頁與倍率（`tab.pdfView`）；Ctrl+F／F3 搜尋在 `pdf-search.js`（忽略大小寫與空白）。左側目錄 `doc-toc.js`：PDF 用內建書籤（沒有就不出現），Markdown 用 h1–h4（少於 2 個不出現），開關記在 localStorage `docTocOpen`，外框 <520px 自動收；Markdown 預覽改由 `.mdv-body` 捲動與縮放。cmaps／standard_fonts／`wasm/*_nowasm_fallback.js` 有打包（CSP 沒開 wasm，`useWasm: false`）；pdf.js 6 文件用 `loadingTask.destroy()` 收、沒有 `convertToViewportRectangle`。2026-12-14 實測：圖片 10 種、影音 8 種、md、html、Office 12 種、加密／損壞 PDF、600 頁搜尋 0.6 秒。CDP 沙箱視窗 `visibilityState` 是 hidden，真滑鼠拖選測不了。
- 編輯器：一檔一窗、存檔帶 mtime、暫存檔再 rename；>256MB 唯讀分段；HTML 預覽走不開 CORS 的 `vi-preview://`；改 `editor-formats.json` 要重編 `axondeck-media.exe` 並升 marker（現在 '4'）。
- 檔案頁：>300 項改 Rust `list-dir`；縮圖 mpv／magick＋`thumb-cache`（512 MB）；預設關聯寫 UserChoice＋Latest Hash，備份在 `association-backups/`。
- 額度／用量：額度顯示設定是額度條 ⚙ 的抽屜（`DRAWERS.settings`，change 就自動存、點外面收）；quota-watch 5 分鐘 tick、30 分鐘同步；預熱自動偵測（`warmup.js` 的 `needsWarm`：5h 窗口沒在跑就送，成功冷卻 4 小時、失敗 1 小時；每週用完、方案沒有 5h 就不送）；窗口是 5h／週／月照上游給的長度分（`shared.js` 的 `windowKind`，Codex 免費只有 30 天），上游沒回的不補假的「已用盡」，設定只存每家布林（舊版時間清單非空＝開），AGY 兩池各一個窗口、直接打上游（Gemini 用 hydrogen-low、Claude 池用 sonnet-low）；記憶體一律算獨占量。用量游標記 `contrib`、刪檔進 `archive`；三份 SQLite 來源走 worker（`readAllInWorker`，AGY CLI 對話檔 27GB 在主程序讀會凍住 App）；Grok 子代理預設跳過（`resolveSubagents`），Claude resume／fork 跨檔去重。AGY：歷史工具呼叫附 `thoughtSignature`；生圖不可帶 `maxOutputTokens`；`USER_AGENT` 須報 `antigravity/cli/x.y.z`。Gemini 池（Neon／Carbon／Hydrogen；Argon 11/30 已下架，舊名導到同檔 Hydrogen）與 Claude 池各有 5h＋週兩道，額度說明照抄上游 group description（介面不出現 GPT：池名寫 Claude、GPT-OSS 從說明濾掉）；隱藏 3.8／3.5 Flash、3.1-flash-lite／3-flash／2.5-flash 整條線（`isHiddenModel`），預設與退路改 Gemini 4；設定頁「模型設定」的內建「反向代理」供應商（id `builtin_antigravity`）在反代啟動／查型錄時自動換成可用模型、掃描也回同一份（含生圖與 Grok 本體，`syncCloudProvider`／`cloudProviderModels`，寫回走 main 的 `saveCloudProviders` 收斂選用）；單模型 quotaInfo 是「卡住它的那道」，靠重置時間分 5h／週；prod 端點是另一組舊額度，以 sandbox／daily 為準；連線測試用 hydrogen-low。 Grok（同一個反代端點）：上游 `cli-chat-proxy.grok.com` 只收 Responses 串流（chat/completions 403），Chat／Anthropic 本機轉換；憑證讀 `~/.grok/auth.json`；`<模型>-<強度>` 別名對 `reasoning.effort`；402＝週額度用完；日誌 `grok-proxy-logs.db`（`agy/logs.js` 的 `createLogStore`）；測試 `test-grok-proxy.js`。 重置次數 Codex＋Antigravity 兩家（`usage:redeemReset(provider, id)`）：agy 走未公開的 `v1internal:claimBankedQuotaReset`（`usage/antigravity-reset.js`，按下先即時查一次再送、只送一次），次數在 `retrieveUserQuotaSummary` 的 `bankedResets`，沒收到過就整欄不出現；Claude 只准網頁／桌面版／手機按、Grok 沒有這功能（2026-12-25 查）。
- Local SI：llama.cpp 固定 b11913＋Unlimited-OCR-2 疊加包（HF `RX5950XT/Unlimited-OCR-2-GGUF` 的 `llama.cpp-bin/`）；推論一律 llama-server router；NVIDIA ≥8184 MiB 用 GPU；`archs.js` 升 llama 要重抄；`MOE_ARCHS` 新架構要補。
- 翻譯：PDF worker 逐頁 PP-DocLayoutV3→翻譯→替換；OCR 只能單序列（`parallel = 1`、`special = on`）；掃描擦字用蓋色矩形；`pdfruntime` 固定 Python 3.12.12／Paddle 3.3.1／PyMuPDF 1.28.2，`--require-hashes`。`node-edge-tts` 固定 1.2.12；微軟會隨機回 429，`edge-tts.js` 自動重試 4 次。
- 文字轉語音：Breeze 只聽 loopback 隨機埠、不進 router；每句過 `audio-clean.js`（runaway 換種子重做 ≤2 次）；串流 `speech-stream.js`；版本最多 50。
- 語音轉文字：即時字幕每次重辨識整句、停頓定稿；值格式 `local:<key>`／`cloud:<設定 id>:<模型 id>`。語音輸入（v1.92.0+）：`audio.js` Silero VAD 只留人聲＋80Hz 高通＋正規化、`autoDetect: true` 支援中英夾雜、膠囊可選翻譯 8 種語言（沒有「輸出語言」設定了，中文一律繁體）、常用詞熱詞表（本地 Qwen3-ASR 走 `/chat/completions` `system` context）、前後補音與 `dictationRawMic`、前景視窗情境整理；整理模型保留使用者口吻、不改公文腔，改動幅度跟原文亂的程度成正比；達 20 字多帶「合併重複、理順順序」原則；AI 圈詞彙內建在 `text.js` 的 `AI_TERMS`／`AI_MISHEARD`（只進整理 prompt，不顯示、不進 ASR 的 prompt，聽錯對照只帶原文有出現的）。整理另帶 10 分鐘內前 3 句認話題；prompt 規定名稱、型號、版本號讀音對不上就照抄、不准編，陳述句不加問號。實測（12 句合成音）：錄音一併交給整理模型聽沒有比較準、還會換掉專有名詞，別再試；辨識錯字率 whisper-large-v3-turbo 7.4%、`microsoft/mai-transcribe-2.5` 2.8%，整理 `deepseek-v4.1-flash` 比 `gemini-3.5-flash-lite` 少亂編。辨識提示要送對供應商（`cloud-asr.js` `promptField`）：turbo 由 PrimeIntellect／Groq／DeepInfra 接手，以前只給 Groq 所以常漏掉，補上後 7.2%→4.6%（常用詞裡有那些專名時）；DeepInfra 不可帶提示（回空白）、最上層 `prompt` 會蓋掉分家的；MAI（Azure）用 `phraseList` 帶熱詞＋AI 英文詞，2.3%→1.8%，專名加進常用詞再到 0.7%。常用詞上限 400（使用者存了 AI 詞＋蔚藍檔案角色名約 200 個）：雲端整理全帶、本地只帶前 60、MAI 詞表含內建詞 180 個（再多會變差）、Whisper 只吃前 200 字。
- 外觀（2026-12-19）：App 主題 `dark`／`black`（純黑）／`light`／`christmas`／`nailong`（淺色：蛋黃鋪底＋眼睛綠當主色；`theme-nailong.css`、`nailong-pets.js`；22 支透明 webm 在 `src/renderer/assets/nailong/` 隨 App 打包，Grok 生關鍵格＋RIFE 補幀＋藍底去背、裁到底邊＝腳底；角色權利屬第七印象，同人非商用）／`deepseek`（淺色：鯨魚藍×女僕蕾絲波浪＋海洋泡泡底紋；`theme-deepseek.css`、`deepseek-pets.js`；比照奶龍打包 22 支精緻重繪透明 VP9 webm＋`swatch.webp` 在 `src/renderer/assets/deepseek/`，全 10 頁 18 處＋10 款標題列探頭，離線可用，已移除 jsDelivr CSP；角色「大肥魚」CC BY-NC-SA 4.0 同人非商用。兩款共用 `theme-pets.js` 掛載／暫停／拆除）（主題清單與原生底色在 `src/shared/app-themes.mjs`，所有視窗由 `src/main/app-theme.js` 統一通知，彈窗用 `themed-prompt.js`；新視窗與新增主題照 AGENTS.md「主題一致」逐項檢查；聖誕是松綠面板＋深藍→深紫夜空＋綠松林（使用者不要全綠也不要全藍），場景是四層 z-index -1 偽元素：`html::before` 松林、`body::before/after`＋`html::after` 三層雪只動 transform／translate，燈串 `.header::after` 是內含 SMIL 的 SVG，減少動態時換靜態版）。終端機主題 15 種含 16 色 ANSI（key 要跟 main `TERM_THEME_VALUES` 對齊），背景圖只屬於 `custom`，沒有「移除」（`clearBackground` IPC 已刪），舊設定有圖的由 `migrateTermCustomTheme` 一次改成 custom。設定頁是一整頁，區塊不會有 `.active`：別再拿它判斷可見（預覽與反代輪詢曾因此從不更新）。
- 瀏覽器（2026-12-17）：從 SI 側欄搬成獨立頁 `page-browser`（導覽列第二顆，main `KEEP_ALIVE`＋`WEBVIEW_PAGES`），沿用 chat-layout 的側欄樣式；外連路由：AI 頁沒專案的轉 `navigate({ page: 'browser' })`，main `openInProjectBrowser` 從瀏覽器頁分頁開的直接到瀏覽器頁。webview 第一個網址走 `browser-guest-src.js`：擴充已載好就直接設，否則等擴充＋`did-attach` 才換（v1.93.0 新分頁全白的根因）。
- 安裝分頁：Windows 後端共用名額 `PARALLEL=3`（`acquire`／`release`，其餘 `queued`），全部更新也走同一佇列；做完的重查合併（`rescan` 的 `followUp`）且不重查官方版本；前端逐卡鎖定與卡片內進度（`syncRows`），清單只在 `checkedAt` 變才重畫。
- 系統監控：取樣器看著時 2 秒、沒人看 30 秒；處理程序分應用程式／背景（`apps.rs`），記憶體欄＝私有工作集。
- Telegram：住在 SI 主區，排隊載（`loadInTurn`）、卡住 60 秒重載、閒置 1 小時第一格以外導 about:blank。webview 滑鼠按下時 main 補 `host.focus()+guest.focus()`：點訊息文字不會換焦點格、視窗回前景 Electron 把焦點給外殼，Ctrl+C／`role:'copy'` 會打錯格。
- 狀態列：`axondeck-probe statusline`（statusline.rs）兼任 Claude／AGY／Grok 狀態列，`terminal/cli-statusline.js` 只替沒設的人裝、每家只決定一次（`claude-hook/statusline.json`）；指令不加引號（PowerShell 不認 `"x.exe" arg`）。Claude 的 `used_percentage` 分母是自動壓縮門檻 40 萬，不是 1M。
- 更新／發版：`electron:build` 走 `pack-preview.js --release`（lint→磁碟根 NSIS→驗 asar／`app-update.yml`／latest.yml→同步回 dist）；`gh release create` 後 `release-macos.yml`／`release-linux.yml` 自動附加 Mac／Linux 資產（兩支都實跑過：v1.90.0 用 `ref=master` 補發，共 20 個檔），Mac 那支順便把 `.github/release-downloads.md` 接到發行說明。步驟與應有檔案清單見 AGENTS「發行流程」。
- 三平台：平台層 `src/main/platform/{windows,darwin,linux}.js`；終端機 Windows named pipe 宿主、macOS Unix socket Electron 宿主、Linux 主程序 node-pty（`HOST_FILES` 載入時不可 require 清單外模組）。CI：`ci-macos.yml`（macos-15／macos-15-intel：打包＋ad-hoc＋`smoke-macos.js`＋`e2e-macos.js --local-ai`）、`ci-linux.yml`（Ubuntu lint＋單元測試）；Windows 本機驗。Mac 細節 `docs/macos-port.md`（Breeze 自編放 HF `RX5950XT/Breeze-TTS-2-macOS`，Metal 掛了自動改 CPU）；Linux 發行 `docs/linux-release.md`、感測器 `docs/linux-sensors.md`。Mac 不開放生圖、螢幕／PDF 翻譯（OCR 要 patched llama.cpp）、超頻、收音與鏡頭；Linux 不開放超頻、虛擬鏡頭，OCR 要自編。合併時抓到四處 Linux 移植把 Mac 一起擋掉（安裝分頁、使用時長、Office 轉檔、預設程式查詢），新寫平台判斷照 AGENTS 寫三分支。

## 待辦
- [x] 新頁「Axon」與「手勢滑鼠」：規劃見 `docs/axon-page.md`。已完成 1（主對話＋Discord 頻道／分類、全面互通與互發訊息、可互溝子代理 `subagents.mjs`、追問、收藏、獨立排程／設定頁、免核准安全關卡）、2A（懸浮視窗、六套主題、多螢幕切換、框選截圖、跨檔回看、快捷鍵、亮邊）、2B（端到端語音、靜音過濾＋25s 心跳防 `idle_timeout`、三模式持續看畫面、即時花費與無縫輪換）、2C（本機喚醒詞、排程 Edge TTS、全 App 橋接含 Local SI 與 Miroxen、實體螢幕發光框選、Live×Agent 雙向協同）、2D（三平台多螢幕扭頭跟隨與快速校準）、3（三平台 Computer Use；2026-12-26 再提速：做完自動等載入並附按鈕編號、`url` 直接開使用者的瀏覽器、`focus` 切視窗、隱藏桌面啟動即回畫面；2026-12-27 使用者一碰滑鼠鍵盤 AI 就停手、等他開口才續做，Mac／Linux 也會看網頁載入好了沒；Wayland 問不到「誰在最前面、多久沒動」所以背景操作不等人；前景真人操作與 Mac 實機待試）與 4（三平台手勢滑鼠＋同頁 5 關互動練習場＋三處共用同一顆鏡頭 `camera/hub.rs`）。手勢與扭頭在 Linux 用真的 AxonDeck＋假 V4L2 鏡頭（真人照片）走過：游標會動、懸浮視窗會換螢幕、鎖定會放掉鏡頭；Mac 靠 `ci-macos` 第 12 步，真鏡頭與手感待實機。Linux 在 WSL＋Xvfb 用真的 Electron 走過（Wayland 真桌面未驗）；macOS 實機看 `ci-macos`。
### 收音與鏡頭頁（`studio`，取代 NVIDIA Broadcast）
- 選型：降噪 DPDFNet-2 48k HR（CPU 單緒）、去背 RVM fp16（DirectML）／輕量 MediaPipe Selfie（CPU）、置中 YuNet。虛擬麥克風＝VB-CABLE（Windows 沒有開源、有簽章又真的會接聲音的驅動；Pack46 實機裝好，改名、護預設、自動開關都驗過）、虛擬鏡頭＝自編 MF DLL（改自 CamLights），安裝時做系統層級登記，AxonDeck 沒開也在清單裡。
- 架構：`native/axondeck-studio`（Rust）`mic`／`camera` 各一支程序，stdin/stdout 一行一個 JSON，stdin 斷就自己結束；`src/main/studio/` 管下載（`<userData>/studio`）、設定（`studio.json`）、監督、安裝。沒程式在用就放掉實體裝置與模型；去背失敗時整格不送，絕不外流原背景。
- 地雷：虛擬鏡頭共用記憶體 `Global\AxonDeckVirtualCamera` 只有 Frame Server 建得起來，自己載 DLL 測會「存取被拒」屬正常；裝 VB-CABLE 會搶預設喇叭，`guard-defaults` 負責還原；裝完由 `name-cable` 改名「AxonDeck 麥克風」（使用者原本就有的不改）；鏡頭在暗處會自己降到 5–8 張／秒，不是引擎慢。
- 實測：降噪輸出對官方算法 SNR 74.7 dB、延遲 50 ms、約 26% 單核／52 MB；去背 720p 每張約 26 ms（顯示卡滿載時）。P3M-500-NP 抽 167 張：邊緣誤差 RVM 8.5%／輕量 14.2%，重疊率 97.0%／95.5%。
- [ ] 自製麥克風的路：usbip-win2（BSD-2，驅動有微軟簽章）＋自己模擬一支 USB 麥克風，不需要音訊驅動。0.9.8.1 收資料路徑有確認的藍畫面（issue #209，2026-12-05 只修在 develop），等含修正的簽章版再評估。
- Linux（2026-12-21）只有麥克風：`pactl` 建 null sink `axondeck_mic_sink`＋remap source `axondeck_mic`（不用 root；伺服器重開後，功能開著時引擎補建），收送音走 `parec`／`pacat`（pulseaudio-utils，deb／rpm 已列 Recommends），ORT 用官方 CPU tgz。WSL 私人 PipeWire／PulseAudio＋假麥克風實測：下載→建立→自動開關→試聽→補建都過，輸出對離線降噪相似度 0.97。不做虛擬鏡頭（v4l2loopback 要 root＋Secure Boot 簽章）；macOS 整頁隱藏（要 Apple 付費簽章）。真機桌面、arm64 未驗。
- 2026-12-21 虛擬鏡頭實機驗過：Media Foundation／DirectShow 都列得到、有畫面，使用中更新、移除、重裝、App 沒開（灰畫面）都正常。「同時給兩個程式用」是 Windows 逐台鏡頭的開關（未公開 API，移除重裝會重置），頁面只帶使用者過去；打開後 Windows 會鎖定單一解析度。同一顆鏡頭對 NVIDIA Broadcast：CPU 28%／70% 單核、記憶體 488／2060 MB、顯存 182／361 MB（它的含麥克風）。
- 地雷：隱藏視窗沒有畫面更新，`<dialog>` 的 `close` 不會觸發，自動化按完確認要先截一張圖；更新 DLL 後 Frame Server 還載著舊版，要等它閒置重啟才換新。
- [ ] 真人講話的 Discord 通話（要使用者在場）。

### 2026-12-22 全專案檢查與修正（82 條，v1.98.3 已發行，三平台 20 個檔齊；Apple 晶片 runner 滿載時 job 等 15 分鐘會被取消、steps=0，`gh run rerun <id> --failed` 重排即可）
- 改到：檔案操作／編輯視窗／聊天／語音的「會弄丟東西」、超頻結構大小與讀不到出廠值就不開放、反代圖片與 429、換帳號額度、視窗當掉重開、設定檔損壞自動備份重建、背景輪詢降頻（nvidia-smi 只在看監控頁時開）、淺色對比、選單鍵盤、提示改 popover（才蓋得過彈窗）。打包版實測過：12 頁無例外、900–1100px 標題列、刪除／還原／撞名／復原、圖片分頁跟著磁碟換、編輯視窗原檔被刪、頁面當掉重開。
- 第二輪實測（假麥克風＋真模型＋真上游）：語音輸入、字幕停止、轉錄取消、瀏覽器權限、`\\localhost` 網路刪除、反代工具圖片與生圖串流都過；另修三個：翻譯中取消要立刻停、權限查詢沒問過不可回 denied、下載完重讀 router 會打斷推論（`waitForIdle`，問不到 metrics 算忙）。macOS 丟垃圾桶遇跨磁碟（EXDEV）回 `NO_RECYCLE`，跟 Windows 一樣先問再永久刪除。只剩超頻「套用」要使用者自己按。

### 需要真帳號或真硬體才驗得了
- [ ] Claude 官方訂閱多帳號：「登入新帳號」與切換未用第二個真帳號走過。 Antigravity 重置次數：等真的收到一次，按「使用」驗兌換（目前只驗過假上游＋真查詢）。
- [ ] 打包版實際登入一次 Grok；DeepSeek、Meta AI 真實登入與停止鈕標籤。
- [ ] 真 MTP 手機裝置；SATA SMART access=0（重編 probe＋SATA 碟＋管理員）；網路欄提權 sidecar 真實吞吐。
- [ ] LibreOffice 轉 PDF 實機驗（這台只有 MS Office）。
- [ ] 真 Breeze 模型邊生成邊播放聽感；即時字幕在真翻譯模型下的中途翻譯。
- [ ] Telegram 真的最小化再還原、使用者自己的群組聊天室。
- [ ] macOS 真機手動走一遍（拖放、權限提示、右 Option 熱鍵、Homebrew 安裝分頁、使用時長）；Linux 真機桌面（Wayland／X11）同。

### 需要取捨
- [ ] 感測器交接檔沒 ACL（同帳號程序可導到假管道）；`Oc.Reset` 忽略 SMU 回傳值。
- [ ] Monaco 首載競態。
- [ ] 網頁版 AI 會記住同站非對話頁。
- [ ] Browser 模式側欄 0.16s 寬度動畫未拿掉（`toggleLayoutMode` 已切模式無動畫，只留 hover）。

### 依賴
- [ ] `concurrently`→9.2.5／`shell-quote`→1.11.0（critical，只影響 `electron:dev`；發佈滿兩週再升）。
- [ ] monaco-editor 0.55→0.57（含 dompurify XSS 修正，需驗工作區編輯器）。
- [ ] electron-builder 傳遞相依（只影響建置期）。

### 既有失敗／未確認
- [ ] 終端機「突然全空白」：找到一個確定原因並修好（v1.98.5）——打包時 esbuild 壓壞 xterm 的 `requestMode`，CLI 一送 DECRQM 就卡死（codex 0.180 在 macOS 必中）；規則見 AGENTS「打包／建置」。還沒在真的 Mac 上驗；修好後若仍有人遇到再查。
- [ ] 用量整份重讀會少算 Antigravity（實測 39622→38015 次）：v1.85.4 前 `agy-logs.db` 自動刪 30 天前的列（已拿掉，AGY／Grok 反代日誌改永久保留、只剩手動清空），10/27 以前那段已刪，`keepOrphans` 只補整小時沒新資料的格，跟 CLI 同小時就補不回。

## 已知問題／刻意不處理

- 使用者決定維持：不全面拿掉毛玻璃、Telegram 不共用程序、不改 Tauri、CDP 腳本不全面改 Playwright。
- 不做：PDF 中文避頭尾（MuPDF 已照 UAX#14）、換較小 PP-DocLayout（漏公式／誤判標題）、`edge-tts` 試聽打斷朗讀（設計如此）、Edge cookie 匯入（app-bound 加密）。
- 驗證覆蓋：轉換閘道 2026-12-27 改寫後只用假上游驗過三種協議，還沒對真上游跑過；HF 大模型、CUDA 執行環境未實裝驗；Grok／Claude Google 登入只驗到登入頁。2026-12-27 全面除錯那批（30 檔）都在 Windows 假環境實測過，只剩真的拔麥克風、真鏡頭冷啟動校準、真人即時語音通話沒試。
- 限制：原生媒體不支援 DRM／MIDI、CUE 不分軌；PDF 翻譯複雜排版仍需人核對；終端機緩衝 50000 列、Grok 無輪次跳轉；Antigravity CLI 部分工具結果非明文；變聲是上游實驗功能、TTS 限研究非商用；網路欄未提權顯示「—」；Codex `--no-daemon` 修正會被 npm 更新覆蓋；安裝檔 NotSigned。
