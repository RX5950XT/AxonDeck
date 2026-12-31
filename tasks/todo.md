# AxonDeck todo
最後更新：2026-12-30

> 交接、現況、待辦都在本檔（嚴格 ≤100 行）；規則與地雷見 [AGENTS.md](../AGENTS.md)，判斷原則見 [lessons.md](./lessons.md)，功能說明見 README。壓縮前的完整歷史：`git log -- CONTEXT.md tasks/todo.md`。

## 現況（交接）

- AxonDeck（v1.40 前叫 VoiceInk）：跨平台（Windows 主力＋macOS＋Linux）Electron AI 工作台，Vanilla JS＋Vite，Electron 43.7.5；另有 Android 手機版遠端操作。目前 v2.4.0（2026-12-31）。Windows 資料在 `%APPDATA%/axondeck/`（舊安裝沿用 `voiceink`）。Logo「夜航」來源 `assets/logo.svg`，`assets/generate_icon.py` 產各尺寸。
- 十一頁 `data-page`（含 `axon`）：`chat`（SI：Agent／Chat，主區 `setChatPaneMode('chat'|'workspace'|'web'|'telegram')`；對話參數為貼著按鈕的浮動彈窗 `.chat-params-popover`，改了自動存）、`browser`、`explorer`、`stt`、`translate`、`speech`、`imagegen`（iframe Miroxen）、`sysmon`、`hfmodels`（Local SI）、`settings`。導覽順序 localStorage `navOrder`，圖示 `ws-tool-icons.js`。SI 版面由 `si-layout.js` 管：標題列兩顆收合左右側欄（localStorage），專案模式額度條搬進 `#termMain` 底。額度條的抽屜（`quota-bar.js` 的 `DRAWERS`）有四個：AI 設定（按鈕在專案側欄上面，`#quotaAiBtn`）、用量統計（條上只寫範圍／花費／tokens，開機只讀上次掃描的數字）、Port 與資源（⚙ 旁的圖示）、額度顯示設定；只蓋中間那一塊、不碰左右側欄，高度由 `fitDrawer` 量。原 CC Proxy 頁已拆：用量統計是額度條抽屜、模型管理（Claude Code 轉接＋三格、OpenCode 供應商）／MCP／子代理（`cc-agents.js`）／外掛（`cc-plugins.js`）／Skills／規則檔（可一鍵同步到各家，`skills.syncRules`）／Hooks（唯讀，`cc-loaded.js`）是「AI 設定」（抽屜 `#wsCcTools`，分頁一次看一種，外框、篩選與每列長相在 `cc-tools-view.js` 的 `itemRow`）、AGY 與 CLI 版本在設定頁，邏輯仍在 `ccswitch-page.js`。設定頁是一整頁（基本、外觀、手機連線、匯出與匯入、模型設定、反向代理、CLI 版本、收音與鏡頭、手勢滑鼠、安裝），左側導航點了捲過去、捲動時跟著亮；各區進畫面才載入（`IntersectionObserver`），反向代理、收音與鏡頭、手勢滑鼠列在 `app.js` 的 `LIVE_SECTIONS`，捲走或離開設定頁就停輪詢與預覽，切回來自己接上；看音量會開麥克風，要停留 0.6 秒才開。
- GPU 可重建圖片快取預設 64 MiB（`main.js` 的 `force-gpu-mem-discardable-limit-mb`，啟動參數可覆寫）；未做長時重度媒體回歸。背景頁滿 1 分鐘放掉畫面，外殼被蓋住就不畫。

### 跨模組架構
- 每頁一個 WebContentsView（`page-windows.js`），主視窗外殼是 `index.html?host=1`；`app.js` 先 import `page-content.js` 移除非本頁 `.page`，外置對話框用 `data-page-content`。maximize／restore 要重設 view 尺寸；外殼標題列不設拖曳區。
- 預載與回收：第一頁好了 12 秒後只預載最常用 1 頁（`recentPages().slice(0, 1)`）；非 `chat` 功能頁隱藏滿 10 分鐘且無背景工作（`registerRetireGuard`）自動回收 renderer；量切頁用 `probe-page-switch.js`。
- 載入策略：擴充功能與網頁分區首次使用才載；檔案總管殼層是 Rust `axondeck-shell.exe`；感測器按需啟動、離頁 2 分鐘自動停；打包版跑 Vite 多頁 `dist/renderer/`（單一來源 `index.html`，建置期拆 12 份）；`main.js` 延後載入非首窗模組；網頁版 AI 15 分鐘休眠、背景上限 2 顆、背景靜止 10 秒後停輪詢。
- 跨頁動作一律 `openInFilesPage`／`openUrlInApp`／`switchPage`；main 推送用 `sendToPages` 廣播給每個 `index.html`。滑鼠側鍵 `nav-history.js`＋main `pages.history`（回歸 `e2e-side-nav-cdp.js`）。
- 子程序（git、worktree、procs-json）走 utilityProcess `proc-broker.js`；IPC 外殼 `ipc-invoke.js`（`{ ok, data|error }`），`lint-ipc.js` 擋三清單對不上。
- CDP 測試三坑：切頁獨立一個 eval（`scripts/lib/page-cdp.js`）；模擬推送要廣播每個 `index.html`；`--hidden` 視窗不畫，量測先 `showInactive()`。
- 設定頁「模型設定」區把整份草稿（`cloud-providers-setting.js` 的 `draft`）寫回 `cloudProviders`：頁面 hidden 時有未存修改要立刻存，否則舊草稿蓋掉別頁寫入；「反向代理」那筆由主程序 `keepProxy` 保住，不吃草稿。舊自訂供應商搬移時帶著 `wire`（anthropic／chat／responses）與 `xApiKey`，拿掉會打錯協議。
- 共用小工具（新寫的別再抄一份）：獨立 electron-store 檔用 `serial-store.js`（懶載入＋排隊寫）；帶 `code`／`userMessage` 的錯誤用 `user-error.js` 的 `fail`；PowerShell 路徑與單引號跳脫用 `powershell.js`；本機反代的鑑權／啟停／SSE／自我測試在 `local-proxy-http.js`（`createProxyServer` 路由表）；AGY／Grok 設定頁骨架是 renderer `proxy-page.js`。

### 模組地圖（`src/main/` 除非註明）
- 聊天／網頁 AI／瀏覽器：`chat*.js`、`ai-web.js`（`SITES`／`CHAT_PATHS`）、`grok-clearance.js`、`browser-*.js`、`crx-*.js`、`web-context-menu.js`；renderer `chat-*.js`、`ai-web-page.js`、`browser-page.js`、`webview-warm.js`。
- 工作區與終端機：`workspace/`（files `resolveIn`、git、agents、agent-context、worktree、worktree-overview、media `vi-media://`、office-convert）、`terminal/`（service 門面→獨立宿主／Rust `axondeck-term`）。
- 檔案頁：`explorer/`（fs、recycle、uffs、zip、mtp、dir-sizes、media-thumbs、shell sidecar）；Windows 檔案總管縮圖 `native/axondeck-thumbs`；編輯器 `editor-window.js`／`big-text.js`；原生播放器 `native/axondeck-probe/src/bin/axondeck-media/`。
- 額度與供應商：`usage/`（七家額度、claude-accounts（Mac 登入資料在鑰匙圈：預設資料夾叫 `Claude Code-credentials`，指定資料夾再加 `-`＋路徑 sha256 前 8 碼，讀寫走 `claude-auth.js`，寫入一定要帳號名）、quota-watch／alerts／warmup）、`codeusage/`（解析全在 Rust：`usage-scan`＋Antigravity CLI `agy-usage`（rusqlite blob 串流）；pricing `RULES_VERSION = 18`；單價以 `models-dev.js` 每 12 小時抓的原廠報價為準（含長上下文級距），內建表是離線底，單價按鈕已拿掉）、`ccswitch/`（providers＝Claude Code 三格模型、migrate、opencode-models＝OpenCode 供應商與模型開關，畫面在 renderer `cc-claude-source.js`／`cc-opencode.js`（AI 設定的「模型管理」分頁）；OpenCode 設定位置認 `OPENCODE_CONFIG_DIR`／`XDG_CONFIG_HOME`；各家設定檔一律用 `claude-settings.js#writeTextFile` 寫：跟著符號連結、沿用權限、新檔 0600；mcp、toml-edit、gateway、skills、skills 刪除：捷徑只拿掉捷徑、本尊丟回收筒並清掉指向它的捷徑、agents＝自訂子代理，停用改副檔名 `.disabled`，因為 Claude 會掃子資料夾、plugins＝外掛，裝移開關叫各家 CLI；Codex 只改 config.toml 的 enabled、不給移除，手動驗證要設 `CODEX_HOME`，它不理 `USERPROFILE`、loaded＝唯讀列出共用資料夾／外掛／帳號／CLI 內建還會帶進來的 Skills、MCP、子代理與 Hooks，問各家 CLI 不自己猜；OpenCode 只問已開著的服務，`--standalone` 沒載完就回答、數量會飄）、`agy/`（設定頁「反向代理」，埠 8788；`server.js` 依模型名分流：`grok-*`→`grokproxy/`、`gpt-*`／`codex-*`（gpt-oss 除外）→`gptproxy/`（讀 `~/.codex/auth.json` 的 ChatGPT OAuth，打 `chatgpt.com/backend-api/codex`，只列 `visibility: list`），兩家共用 `agy/responses-proxy.js` 管線；日誌三家各一份由 `merged-logs.js` 合併）。Claude Code 供應商清單 2026-12-07 拿掉 Codex／Grok 兩筆（閘道仍支援 `cli` 路由），改走「反向代理」那筆（preset `agy`，一律播種）。
- 本地推論：`hfmodels/`（hub、gguf、fit、download、presets、runtime router、archs）、`models.js`（固定版本＋SHA-256）、`local-llm-router.js`、`asr-select`。
- 翻譯：`glossary.js`、`screen-translate/`、`pdf-translate/`（worker.py 隔離 Python）；語音：`breeze-tts/`、`cloud-tts/`、`dictation/`、`file-transcribe`、`live-pipeline.js`（renderer）。
- 其他：`miroxen/`、`sysmon/`（Rust 取樣器＋LHM 提權 sidecar）、`screentime/`、`app-installer/`、`updater.js`。原生：`native/axondeck-probe`（Rust：probe／term／media／shell；三平台都附 `axondeck-probe`）、`sysmon-sensors`（.NET）。VAD、用量解析（含 Antigravity CLI `agy-usage`）、磁碟清單、工作區檔名搜尋都只有 Rust 版，呼叫共用 `native-probe.js#runProbe`；CI 先編 probe 再跑測試。Linux 取樣器 `linux-probe.js` 刻意留 JS（每輪 10 ms）。WSL 跑 Linux 測試：Linux probe 暫放 `resources/probe/`（跑完刪）、`NODE_PATH` 指到 Linux 版 node-pty。
- 即時語音（2026-12-29 重做，v2.3.0）：接通從 2～15 秒降到約 1.2～2.2 秒（偶爾 4～6 秒），按下就能講；Live 只傳話、只有三個工具，答案一律背景助手給、只講一次（`voice-session.js`／`voice-desk.js`）；Axon 工具 41 個收成 16 個（2026-12-29 真模型每類都跑過）；`axondeck` 能看說明、讀寫 App 與 Axon 設定、看供應商與版本（`app-guide.js` 是可改的設定清單，新增設定要補一句說明）。手機 Axon 有語音模式，模型與思考強度是同一張面板（`brain-sheet.js`；清單由 `remote/models.js` 讀各家 CLI）。Axon 思考強度改成五段。電腦與手機各一通、互不打斷（`voice-desk.js`）。
- 匯出與匯入（2026-12-29，v2.3.0）：`transfer/`，加密單檔；真資料 3 GB 匯出 85 秒、解開 53 秒。跨系統（Windows ↔ Mac／Linux）只驗過路徑換算，沒有真機跑過。
- 手機介面（2026-12-29 重整，v2.3.0）：一支手機可配對多台電腦、一次連一台（`Vault.kt` 的 `pcs`，網頁端 `computers.js`，畫面狀態用 `kept` 依電腦分開存）；第三頁是一層一層的頁（`me-page.js` 的 `enter`）：額度卡片、用量統計、額度顯示、AI 設定，數字與圖和電腦共用 `quota-format.js`／`code-usage-parts.js`／`code-usage-charts.js`；側欄左右兩邊都能滑（`drawer.js`），長按拖曳是 `hold-drag.js`；模型與強度一律問各家 CLI，不寫死、不用打字。Agent 頁輸入框那顆直接寫「模型 · 強度」，跑著也能換（`remote/brain.js`；五家真的 CLI 都換過；Claude、Grok、agy 會記成以後的預設），上下文佔用在右上角選單。
- 手機助理、一串步驟操作手機、條件排程（2026-12-30，v2.3.0）：取代 Google 助理（角落滑入、可講可打字、Hey Axon、鎖著時聽要另外開）、`phone_control` 的 `act` 一次做一串、排程可帶條件（`schedule-check.js`）。模擬器＋真模型都跑過；APK 約 24 MB（喚醒詞引擎，只包 arm64）。
- 手機連線：`remote/`（配對、Noise 加密、遠端指令）、`mobile/`（`web/` 介面＋`android/` Kotlin 殼）、`native/axondeck-relay`（Rust 中繼站，只轉密文；架法見 README「手機版」）；Axon 工具 `phone_control`（2026-12-29 加了拿檔案、拍照、聯絡人、行事曆、簡訊、電話、回通知、使用時間、步數、藍牙裝置、亮度與靜音：`PhoneData.kt`／`PhoneSense.kt`／`PhoneFiles.kt`／`CameraActivity.kt`，模擬器＋真模型測過）、`axondeck`；設定頁「手機連線」。中繼站實測 1000 對同時掛著 17.8 MB 記憶體，程式上限 4000 條連線。所有人共用一組通行碼，不能單獨撤銷某台電腦。

### 各模組重點決策（細節查 git log 與 AGENTS 地雷）
- 網頁版 AI：分區 `persist:ai-<site>`（`SITES[].partition` 可借別家：Notebook／Flow／Flow Music／Antigravity 遠端共用 Gemini 的 Google 登入，對話路徑是推測的），`setupSession` 偽裝 Chrome；Grok 借 Edge／Chrome 拿 `cf_clearance`，其他看到 challenge 改回原 UA 重載。閒置 15 分鐘或背景超過 2 顆釋放 webview（切離網頁模式／功能頁／視窗隱藏也計時；有草稿／生成中／上翻／出聲不收，切回照網址重建）；`pollAiWebStatus` 只輪詢正在看、生成中或剛切走 10 秒內；`installRenderBoost` 先量高度再加 `content-visibility`。
- 內建瀏覽器：最近 2 顆 `.webview-warm` 透明疊放（display:none 丟圖塊），背景 1 小時 `sleepIdle`。擴充功能只限 `persist:wsbrowser`，商店頁自補 `webstorePrivate`／`management`（要定義成不可改）；擴充快速鍵 `crx-commands.js`、網頁與外殼快捷鍵 `browser-shortcuts.js`（含頁內尋找／縮放）；管理頁 `axon-extensions://`（「我的擴充功能」與「鍵盤快速鍵」獨立兩頁）。
- 工作區：檔案樹與檔案頁共用剪貼簿（`pasteAny` 比系統剪貼簿簽章），拖曳走 `explorer.startDrag`。AI 記錄五家（OpenCode 2 讀 `session_v2`，2.6 起回答內容在 `session_part`（`session_message.data.content` 是空的），用量兩表合讀；agy 有些對話的 `workspace_uris` 是空的，靠 `history.jsonl`／`last_conversations.json` 認回資料夾；子代理紀錄（Claude `<對話>/subagents/`、Grok `session_kind: subagent*`、Codex `parent_thread_id`）不列，否則佔滿每家 30 筆名額；Codex 壓縮的 `.jsonl.zst` 也讀）。終端機 PTY 在獨立宿主，重開只斷線；AI 預設免批准（Claude、agy 另開 `--remote-control`；Codex 遙控要 daemon、OpenCode 走 `pair`，不加），旗標集中在 `terminal/store.js` 的 `AUTO`，`agents.js` 的 resume 字串只當 writeSession 的辨識記號；WebGL 最多 8 個，不可切走就 dispose。
- 檔案預覽：PDF（含 Office 原始版面、檔案頁 Quick Look）共用 renderer `pdf-viewer.js`：連續捲動、符合寬度／整頁、只畫附近頁、TextLayer 可選字、連結層（目錄跳頁／網址走 window.open）、切分頁記住頁與倍率（`tab.pdfView`）；Ctrl+F／F3 搜尋在 `pdf-search.js`（忽略大小寫與空白）。左側目錄 `doc-toc.js`：PDF 用內建書籤（沒有就不出現），Markdown 用 h1–h4（少於 2 個不出現），開關記在 localStorage `docTocOpen`，外框 <520px 自動收；Markdown 預覽改由 `.mdv-body` 捲動與縮放。cmaps／standard_fonts／`wasm/*_nowasm_fallback.js` 有打包（CSP 沒開 wasm，`useWasm: false`）；pdf.js 6 文件用 `loadingTask.destroy()` 收、沒有 `convertToViewportRectangle`。2026-12-14 實測：圖片 10 種、影音 8 種、md、html、Office 12 種、加密／損壞 PDF、600 頁搜尋 0.6 秒。CDP 沙箱視窗 `visibilityState` 是 hidden，真滑鼠拖選測不了。
- 編輯器：一檔一窗、存檔帶 mtime、暫存檔再 rename；>256MB 唯讀分段；HTML 預覽走不開 CORS 的 `vi-preview://`；改 `editor-formats.json` 要重編 `axondeck-media.exe` 並升 marker（現在 '4'）。
- 檔案頁：>300 項改 Rust `list-dir`；縮圖 mpv／magick＋`thumb-cache`（512 MB）；預設關聯寫 UserChoice＋Latest Hash，備份在 `association-backups/`。
- 額度／用量：額度顯示設定是額度條 ⚙ 的抽屜（`DRAWERS.settings`，change 就自動存、點外面收）；quota-watch 5 分鐘 tick、30 分鐘同步；預熱自動偵測（`warmup.js` 的 `needsWarm`：5h 窗口沒在跑就送，成功冷卻 4 小時、失敗 1 小時；每週用完、方案沒有 5h 就不送）；窗口是 5h／週／月照上游給的長度分（`shared.js` 的 `windowKind`，Codex 免費只有 30 天），上游沒回的不補假的「已用盡」，設定只存每家布林（舊版時間清單非空＝開），AGY 兩池各一個窗口、直接打上游（Gemini 用 hydrogen-low、Claude 池用 sonnet-low）；記憶體一律算獨占量。用量游標記 `contrib`、刪檔進 `archive`；整包統計在另一條執行緒跑（`codeusage/service.js`，AGY CLI 對話檔 27GB 在主程序讀會凍住 App）；Grok 子代理預設跳過（`resolveSubagents`），Claude resume／fork 跨檔去重。AGY：歷史工具呼叫附 `thoughtSignature`；生圖不可帶 `maxOutputTokens`；`USER_AGENT` 須報 `antigravity/cli/x.y.z`。Gemini 池（Neon／Carbon／Hydrogen；Argon 11/30 已下架，舊名導到同檔 Hydrogen）與 Claude 池各有 5h＋週兩道，額度說明照抄上游 group description（介面不出現 GPT：池名寫 Claude、GPT-OSS 從說明濾掉）；隱藏 3.8／3.5 Flash、3.1-flash-lite／3-flash／2.5-flash 整條線（`isHiddenModel`），預設與退路改 Gemini 4；設定頁「模型設定」的內建「反向代理」供應商（id `builtin_antigravity`）在反代啟動／查型錄時自動換成可用模型、掃描也回同一份（含生圖與 Grok 本體，`syncCloudProvider`／`cloudProviderModels`，寫回走 main 的 `saveCloudProviders` 收斂選用）；單模型 quotaInfo 是「卡住它的那道」，靠重置時間分 5h／週；prod 端點是另一組舊額度，以 sandbox／daily 為準；連線測試用 hydrogen-low。 Grok（同一個反代端點）：上游 `cli-chat-proxy.grok.com` 只收 Responses 串流（chat/completions 403），Chat／Anthropic 本機轉換；憑證讀 `~/.grok/auth.json`；`<模型>-<強度>` 別名對 `reasoning.effort`；402＝週額度用完；日誌 `grok-proxy-logs.db`（`agy/logs.js` 的 `createLogStore`）；測試 `test-grok-proxy.js`。 重置次數 Codex＋Antigravity 兩家（`usage:redeemReset(provider, id)`）：agy 走未公開的 `v1internal:claimBankedQuotaReset`（`usage/antigravity-reset.js`，按下先即時查一次再送、只送一次），次數在 `retrieveUserQuotaSummary` 的 `bankedResets`，沒收到過就整欄不出現；Claude 只准網頁／桌面版／手機按、Grok 沒有這功能（2026-12-25 查）。
- Local SI：llama.cpp 固定 b11913＋Unlimited-OCR-2 疊加包（HF `RX5950XT/Unlimited-OCR-2-GGUF` 的 `llama.cpp-bin/`，Windows＋Linux／Mac 各 x64、arm64；`build-ocr-engine.yml` 編好並用真模型驗，升 llama 要重編重傳）；推論一律 llama-server router；NVIDIA ≥8184 MiB 用 GPU；`archs.js` 升 llama 要重抄；`MOE_ARCHS` 新架構要補。
- 翻譯：PDF worker 逐頁 PP-DocLayoutV3→翻譯→替換；OCR 只能單序列（`parallel = 1`、`special = on`）；掃描擦字用蓋色矩形；`pdfruntime` 固定 Python 3.12.12／Paddle 3.3.1／PyMuPDF 1.28.2，`--require-hashes`。`node-edge-tts` 固定 1.2.12；微軟會隨機回 429，`edge-tts.js` 自動重試 4 次。
- 文字轉語音：Breeze 只聽 loopback 隨機埠、不進 router；每句過 `audio-clean.js`（runaway 換種子重做 ≤2 次）；串流 `speech-stream.js`；版本最多 50。
- 語音轉文字：即時字幕每次重辨識整句、停頓定稿；值格式 `local:<key>`／`cloud:<設定 id>:<模型 id>`。語音輸入（v1.92.0+）：`audio.js` Silero VAD 只留人聲＋80Hz 高通＋正規化、`autoDetect: true` 支援中英夾雜、膠囊可選翻譯 8 種語言（沒有「輸出語言」設定了，中文一律繁體）、常用詞熱詞表（本地 Qwen3-ASR 走 `/chat/completions` `system` context）、前後補音與 `dictationRawMic`、前景視窗情境整理；整理模型保留使用者口吻、不改公文腔，改動幅度跟原文亂的程度成正比；達 20 字多帶「合併重複、理順順序」原則；AI 圈詞彙內建在 `text.js` 的 `AI_TERMS`／`AI_MISHEARD`（只進整理 prompt，不顯示、不進 ASR 的 prompt，聽錯對照只帶原文有出現的）。整理另帶 10 分鐘內前 3 句認話題；prompt 規定名稱、型號、版本號讀音對不上就照抄、不准編，陳述句不加問號。實測（12 句合成音）：錄音一併交給整理模型聽沒有比較準、還會換掉專有名詞，別再試；辨識錯字率 whisper-large-v3-turbo 7.4%、`microsoft/mai-transcribe-2.5` 2.8%，整理 `deepseek-v4.1-flash` 比 `gemini-3.5-flash-lite` 少亂編。辨識提示要送對供應商（`cloud-asr.js` `promptField`）：turbo 由 PrimeIntellect／Groq／DeepInfra 接手，以前只給 Groq 所以常漏掉，補上後 7.2%→4.6%（常用詞裡有那些專名時）；DeepInfra 不可帶提示（回空白）、最上層 `prompt` 會蓋掉分家的；MAI（Azure）用 `phraseList` 帶熱詞＋AI 英文詞，2.3%→1.8%，專名加進常用詞再到 0.7%。常用詞上限 400：雲端整理全帶、本地只帶前 60、MAI 詞表含內建詞 180 個（再多會變差）、Whisper 只吃前 200 字。
- 外觀（2026-12-19）：App 主題 `dark`／`black`（純黑）／`light`／`christmas`／`nailong`（淺色：蛋黃鋪底＋眼睛綠當主色；`theme-nailong.css`、`nailong-pets.js`；22 支透明 webm 在 `src/renderer/assets/nailong/` 隨 App 打包，Grok 生關鍵格＋RIFE 補幀＋藍底去背、裁到底邊＝腳底；角色權利屬第七印象，同人非商用）／`deepseek`（淺色：鯨魚藍×女僕蕾絲波浪＋海洋泡泡底紋；`theme-deepseek.css`、`deepseek-pets.js`；比照奶龍打包 22 支精緻重繪透明 VP9 webm＋`swatch.webp` 在 `src/renderer/assets/deepseek/`，全 10 頁 18 處＋10 款標題列探頭，離線可用，已移除 jsDelivr CSP；角色「大肥魚」CC BY-NC-SA 4.0 同人非商用。兩款共用 `theme-pets.js` 掛載／暫停／拆除）（主題清單與原生底色在 `src/shared/app-themes.mjs`，所有視窗由 `src/main/app-theme.js` 統一通知，彈窗用 `themed-prompt.js`；新視窗與新增主題照 AGENTS.md「主題一致」逐項檢查；聖誕是松綠面板＋深藍→深紫夜空＋綠松林（使用者不要全綠也不要全藍），場景是四層 z-index -1 偽元素：`html::before` 松林、`body::before/after`＋`html::after` 三層雪只動 transform／translate，燈串 `.header::after` 是內含 SMIL 的 SVG，減少動態時換靜態版）。終端機主題 15 種含 16 色 ANSI（key 要跟 main `TERM_THEME_VALUES` 對齊），背景圖只屬於 `custom`，沒有「移除」（`clearBackground` IPC 已刪），舊設定有圖的由 `migrateTermCustomTheme` 一次改成 custom。設定頁是一整頁，區塊不會有 `.active`：別再拿它判斷可見（預覽與反代輪詢曾因此從不更新）。
- 瀏覽器（2026-12-17）：從 SI 側欄搬成獨立頁 `page-browser`（導覽列第二顆，main `KEEP_ALIVE`＋`WEBVIEW_PAGES`），沿用 chat-layout 的側欄樣式；外連路由：AI 頁沒專案的轉 `navigate({ page: 'browser' })`，main `openInProjectBrowser` 從瀏覽器頁分頁開的直接到瀏覽器頁。webview 第一個網址走 `browser-guest-src.js`：擴充已載好就直接設，否則等擴充＋`did-attach` 才換（v1.93.0 新分頁全白的根因）。
- 安裝分頁：Windows 後端共用名額 `PARALLEL=3`（`acquire`／`release`，其餘 `queued`），全部更新也走同一佇列；做完的重查合併（`rescan` 的 `followUp`）且不重查官方版本；前端逐卡鎖定與卡片內進度（`syncRows`），清單只在 `checkedAt` 變才重畫。
- 系統監控：取樣器看著時 2 秒、沒人看 30 秒；處理程序分應用程式／背景／Windows 三段（`apps.rs`、`process-rules.js`），可展開看每一個，記憶體欄＝私有工作集。六個分頁 2026-12-31 全部重做（分檔見 AGENTS）；磁碟掃描 C 槽 42→18 秒、D 槽約 3 秒，再快要管理員權限直讀 MFT。
- Telegram：住在 SI 主區，排隊載（`loadInTurn`）、卡住 60 秒重載、閒置 1 小時第一格以外導 about:blank。webview 滑鼠按下時 main 補 `host.focus()+guest.focus()`：點訊息文字不會換焦點格、視窗回前景 Electron 把焦點給外殼，Ctrl+C／`role:'copy'` 會打錯格。
- 狀態列：`axondeck-probe statusline`（statusline.rs）兼任 Claude／AGY／Grok 狀態列，`terminal/cli-statusline.js` 只替沒設的人裝、每家只決定一次（`claude-hook/statusline.json`）；指令不加引號（PowerShell 不認 `"x.exe" arg`）。Claude 的 `used_percentage` 分母是自動壓縮門檻 40 萬，不是 1M。
- 更新／發版：步驟與應有檔案清單見 AGENTS「發行流程」。Android 正式簽章的金鑰與密碼走環境變數（`AXONDECK_KEYSTORE`、`AXONDECK_KEYSTORE_PASSWORD`、`AXONDECK_KEY_ALIAS`），金鑰弄丟就出不了能蓋過舊版的 APK；沒設時會改用 debug 簽章，發版前要驗。
- 三平台：平台層 `src/main/platform/{windows,darwin,linux}.js`；終端機 Windows named pipe 宿主、macOS Unix socket Electron 宿主、Linux 主程序 node-pty（`HOST_FILES` 載入時不可 require 清單外模組）。CI：`ci-macos.yml`（macos-15／macos-15-intel：打包＋ad-hoc＋`smoke-macos.js`＋`e2e-macos.js --local-ai`）、`ci-linux.yml`（Ubuntu lint＋單元測試）；Windows 本機驗。Mac 細節 `docs/macos-port.md`（Breeze 自編放 HF `RX5950XT/Breeze-TTS-2-macOS`，Metal 掛了自動改 CPU）；Linux 發行 `docs/linux-release.md`、感測器 `docs/linux-sensors.md`。Mac 不開放生圖、超頻、收音與鏡頭，Intel Mac 與 Linux arm64 另外沒有 PDF 翻譯（Paddle 沒出／3.3.1 會當掉，上游 #78757 已修，出新版就開 arm64）；Linux 不開放虛擬鏡頭。新寫平台判斷照 AGENTS 寫三分支。

- 四平台稽核（2026-12-28，v2.2.0）：Linux 專案監看改 `workspace/watch-linux.js`（只看資料夾、跳過 node_modules）；一次選取上限統一 `explorer/paths.js` 的 `MAX_SELECTION`；埠號面板 Windows 用 `netstat -ano`（加 `-p TCP` 會漏掉只聽 `::1` 的 Vite）；螢幕翻譯在 Linux 用透明視窗＋擷取瞬間藏內容（`setOpacity` 在 Linux 無效，透明視窗不可套 `appTheme.follow`），Wayland 不開放。Linux 版在 WSL 的 Xvfb＋xfwm4 逐頁實跑過。從 pwsh 7 啟動會繼承它的 `PSModulePath`、害 5.1 的 `Expand-Archive` 失敗還回報成功，`main.js` 開頭已濾掉。
- 介面重整（2026-12-28，v2.2.0）：Port 面板獨立成 `port-panel.js`（網頁一塊一塊可點、其他服務依程式歸組；`workspace/ports.js` 會帶網頁 `<title>`）；圖示按鈕寫 `data-ic="名稱"`、程式裡換圖用 `setIcon()`（`ws-tool-icons.js`，畫在 `::before`，改文字不會清掉）；高度與留白用 `themes.css` 的 `--control-h`／`--control-h-sm`／`--page-pad`／`--page-gap`；缺模型或金鑰用 `paintReadiness()`／`.translate-banner` 給一句話＋直達按鈕，不寫「請到某頁」。少跳視窗：名字原地打（`inline-edit.js`）、幾格一起填用 `inline-form.js`、簡單確認按兩下（`press-twice.js`），`askInput` 已拿掉。離螢幕截圖用 CDP `Page.captureScreenshot`，`capturePage` 會裁掉右邊。
- 平台對齊（2026-12-28，v2.2.0）：Linux 終端機改獨立宿主（WSL 用真 Electron 驗過 deb 與 AppImage 兩種）；Linux 處理程序的 GPU／VRAM 走 `sysmon/gpu-procs-linux.js`（fdinfo＋`nvidia-smi pmon`，只用假資料驗過）；Mac 處理程序的 I/O、執行緒走 `proc-io`（只過型別檢查，等 `ci-macos`）；Mac／Linux 網路磁碟走 `explorer/network-share.js`（系統問帳密、等掛載，沒接過真 NAS）。Mac 的 OCR 版 llama.cpp 與 Linux 的 OCR／Miroxen 引擎都還沒有現成檔可下載。

## 待辦
- [ ] 待 Mac 實機：額度條讀鑰匙圈（Claude、Antigravity 的 `gemini`／`antigravity` 項目）、⌘ 快捷鍵與 ⌥ 拖曳複製（2026-12-28 只在 Windows 模擬過）。
- [ ] Axon 與手勢滑鼠（設計見 `docs/axon-page.md`，功能都已完成）待實機：Mac 與 Linux 真桌面（Wayland 問不到「誰在最前面、多久沒動」，背景操作不等人）、Mac 真鏡頭與手感、前景操控的真人操作。
- [ ] 手機 App 內更新（v2.4.0）：Pixel 6a 從 2.3.0 更新到 GitHub 上真的 2.3.1 跑過：24 MB 下載 4 秒、配對還在；斷線會復原（模擬器）。待驗其他廠牌會不會多跳確認。
- [ ] 手機助理待真機驗：真人喊「Hey Axon」（只用合成語音在 Pixel 6a 驗過 46/48）、鎖著時喊、開著一整天的耗電。
- [ ] 手機版待真機驗：語音模式（擴音回音、切到別的 App 或關螢幕後聽不聽得懂真人講話；麥克風權限、唸答案、斷線自動接回 2026-12-29 已在 Pixel 6a 驗過）、掃 QR 的鏡頭畫面、拍照（附件與 Axon 的 `photo`）與相簿、鬧鐘、播放鍵、開機自動接回、從檔案安裝時的「受限制的設定」。
### 收音與鏡頭（設定頁的 `set-studio`，取代 NVIDIA Broadcast）
- 選型：降噪 DPDFNet-2 48k HR（CPU 單緒）、去背 RVM fp16（DirectML）／輕量 MediaPipe Selfie（CPU）、置中 YuNet。虛擬麥克風＝VB-CABLE（Windows 沒有開源、有簽章又真的會接聲音的驅動；Pack46 實機裝好，改名、護預設、自動開關都驗過）、虛擬鏡頭＝自編 MF DLL（改自 CamLights），安裝時做系統層級登記，AxonDeck 沒開也在清單裡。
- 架構：`native/axondeck-studio`（Rust）`mic`／`camera` 各一支程序，stdin/stdout 一行一個 JSON，stdin 斷就自己結束；`src/main/studio/` 管下載（`<userData>/studio`）、設定（`studio.json`）、監督、安裝。沒程式在用就放掉實體裝置與模型；去背失敗時整格不送，絕不外流原背景。
- 地雷：虛擬鏡頭共用記憶體 `Global\AxonDeckVirtualCamera` 只有 Frame Server 建得起來，自己載 DLL 測會「存取被拒」屬正常；裝 VB-CABLE 會搶預設喇叭，`guard-defaults` 負責還原；裝完由 `name-cable` 改名「AxonDeck 麥克風」（使用者原本就有的不改）；鏡頭在暗處會自己降到 5–8 張／秒，不是引擎慢。
- [ ] 自製麥克風的路：usbip-win2（BSD-2，驅動有微軟簽章）＋自己模擬一支 USB 麥克風，不需要音訊驅動。0.9.8.1 收資料路徑有確認的藍畫面（issue #209，2026-12-05 只修在 develop），等含修正的簽章版再評估。
- Linux（2026-12-21）只有麥克風：`pactl` 建 null sink `axondeck_mic_sink`＋remap source `axondeck_mic`（不用 root；伺服器重開後，功能開著時引擎補建），收送音走 `parec`／`pacat`（pulseaudio-utils，deb／rpm 已列 Recommends），ORT 用官方 CPU tgz。WSL 私人 PipeWire／PulseAudio＋假麥克風實測：下載→建立→自動開關→試聽→補建都過，輸出對離線降噪相似度 0.97。不做虛擬鏡頭（v4l2loopback 要 root＋Secure Boot 簽章）；macOS 整區拿掉（要 Apple 付費簽章）。真機桌面、arm64 未驗。
- 地雷：隱藏視窗沒有畫面更新，`<dialog>` 的 `close` 不會觸發，自動化按完確認要先截一張圖；更新 DLL 後 Frame Server 還載著舊版，要等它閒置重啟才換新。
- [ ] 真人講話的 Discord 通話（要使用者在場）。
### 需要真帳號或真硬體才驗得了
- [ ] Claude 官方訂閱多帳號：「登入新帳號」與切換未用第二個真帳號走過。 Antigravity 重置次數：等真的收到一次，按「使用」驗兌換（目前只驗過假上游＋真查詢）。
- [ ] 打包版實際登入一次 Grok；DeepSeek、Meta AI 真實登入與停止鈕標籤。
- [ ] 真 MTP 手機裝置；SATA SMART access=0（重編 probe＋SATA 碟＋管理員）；網路欄提權 sidecar 真實吞吐。
- [ ] LibreOffice 轉 PDF 實機驗。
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
- [ ] monaco-editor 0.55→0.57（含 dompurify XSS 修正，需驗工作區編輯器）。 electron-builder 傳遞相依只影響建置期。
### 既有失敗／未確認
- [ ] 終端機「突然全空白」：找到一個確定原因並修好（v1.98.5）——打包時 esbuild 壓壞 xterm 的 `requestMode`，CLI 一送 DECRQM 就卡死（codex 0.180 在 macOS 必中）；規則見 AGENTS「打包／建置」。還沒在真的 Mac 上驗；修好後若仍有人遇到再查。
- [ ] 用量整份重讀會少算 Antigravity（實測 39622→38015 次）：v1.85.4 前 `agy-logs.db` 自動刪 30 天前的列（已拿掉，AGY／Grok 反代日誌改永久保留、只剩手動清空），10/27 以前那段已刪，`keepOrphans` 只補整小時沒新資料的格，跟 CLI 同小時就補不回。

## 已知問題／刻意不處理

- 使用者決定維持：不全面拿掉毛玻璃、Telegram 不共用程序、不改 Tauri、CDP 腳本不全面改 Playwright。
- 不做：PDF 中文避頭尾（MuPDF 已照 UAX#14）、換較小 PP-DocLayout（漏公式／誤判標題）、`edge-tts` 試聽打斷朗讀（設計如此）、Edge cookie 匯入（app-bound 加密）。
- 驗證覆蓋：轉換閘道 2026-12-27 改寫後只用假上游驗過三種協議，還沒對真上游跑過；HF 大模型、CUDA 執行環境未實裝驗；Grok／Claude Google 登入只驗到登入頁。真的拔麥克風、真鏡頭冷啟動校準、真人即時語音通話沒試。
- 限制：原生媒體不支援 DRM／MIDI、CUE 不分軌；PDF 翻譯複雜排版仍需人核對；終端機緩衝 50000 列、Grok 無輪次跳轉；Antigravity CLI 部分工具結果非明文；變聲是上游實驗功能、TTS 限研究非商用；網路欄未提權顯示「—」；Codex `--no-daemon` 修正會被 npm 更新覆蓋；安裝檔 NotSigned。
