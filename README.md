<p align="center"><img src="assets/logo-wordmark.png" alt="AxonDeck" width="520"></p>

# AxonDeck

Windows 桌面 AI 工作台：AI 對話、專案終端機、本機大型語言模型、語音轉文字、翻譯、文字轉語音、生成圖片影像、系統監控，全部放在同一個 App。語音與翻譯可以完全離線跑本地模型，也能改用雲端 API。

**目前版本 v1.90.0** — [下載安裝檔](https://github.com/RX5950XT/AxonDeck/releases)（裝好後在 App 內自動更新）

> **v1.90.0**：Claude Code、Antigravity CLI、Grok 沒有設定狀態列的話，App 會自動裝上一條：模型與思考強度｜資料夾｜上下文用量｜快取命中率與快取到期時間（Antigravity 只有命中率、Grok 沒有快取資訊）。已經有自己狀態列的不會被動到；自己拿掉後也不會再被裝回去。

> **v1.89.0**：所有內建瀏覽器（Chat 側邊瀏覽器、彈出的獨立瀏覽器視窗）都有「用系統瀏覽器開」按鈕；設為預設開啟程式的格式在 Windows 檔案總管顯示真的縮圖（影片畫面、音樂封面、PSD／TGA 等 Windows 不支援的圖片，文字檔顯示開頭幾行），清單與詳細資料檢視也改成各類型自己的圖示，不再整排都是 App logo。
>
> **v1.88.0**：終端機輸入列可以直接用滑鼠點一下把游標移到該位置（中文字正確計算、終端機自動折行的長輸入也適用；點在其他行、選取文字、點連結或 CLI 自己接管滑鼠時不動作）；額度條設定新增「Antigravity 條上顯示」，可選只顯示 Gemini、只顯示 Claude 或兩池都顯示（Gemini 在前），點開詳情仍完整顯示兩池。
>
> **v1.87.1**：AI 對話側欄的網頁版 AI（Gemini、Claude 等）不再無故一起顯示「回應中」——只有畫面上看得見、可按的「停止回應」類按鈕才算生成中，網頁藏起來的停止鈕或停止聽寫等其他按鈕不再誤判。
>
> **v1.87.0**：專案側欄 AI 記錄的「複製」改為複製對話紀錄檔路徑（完整對話內容仍可從右鍵選單複製）；對話檢視上方只保留標題與「搜尋」，接續改從側欄那一列操作；AI 回覆改以 Markdown 呈現（段落、程式碼、清單、表格），搜尋反白可跨越格式片段。
>
> **v1.86.1**：終端機畫面不再錯行、疊出好幾份重複的行——字寬改成跟 Windows ConPTY 一致（⚠️／✔️ 這類帶變體符號的 emoji、零寬字元、組合重音、國旗與新版 emoji 以前會讓整片差一列）；Claude Code 按 Ctrl+G 開編輯器再回來，終端機寬度也不再跟著變。
>
> **v1.86.0**：AGY 與 Grok 兩套反代合併成單一「反向代理」服務與設定頁——同一個本機端點與金鑰同時支援兩家（`grok-*` 走 Grok，其餘走 Antigravity），模型清單只列已登入的項目，流量日誌與統計合併顯示並改為永久保留（不再滿 30 天自動刪除，僅手動清空）；用量統計改在背景執行緒讀取 SQLite，大型對話檔不再卡住主畫面；Antigravity 額度只顯示 Claude 與 Gemini 兩池（濾除 GPT），並隱藏舊世代 3.1-flash-lite／3-flash／2.5-flash 模型線。
>
> **v1.85.4**：Telegram 兩格並排時，在一格反白訊息後按 Ctrl+C 或右鍵「複製」不再沒反應（之前鍵盤焦點會留在另一格，剪貼簿還是舊內容）；視窗切回前景後點網頁也會正確拿到焦點，網頁版 AI 與內建瀏覽器一併修正。
>
> **v1.85.3**：Telegram 反白改成螢光黃，在深色與紫色訊息氣泡上都看得清楚選了哪些字。
>
> **v1.85.2**：移除工作樹前會先列出會被一起刪掉的 .gitignore 檔案（例如 `.env`），不再默默刪掉；ScriptCat 在 App 裡可以正常新增腳本；衝突中的檔案並排比對不再冒出提交紀錄文字；終端機「做完了」的狀態不會被蓋回「運行中」；網頁使用時長遇到檔案被鎖會稍後重試、不再遺失；檔案轉錄改由模型自己判斷語言（英文不再被聽成中文），雲端轉錄每段確實等滿 90 秒；檔案放在睡著的 NAS 上時選檔、拖檔、開終端機不再讓整個 App 卡住；AGY 測試連線不再顯示空白回覆。另外整理掉大量重複程式碼，AGY／Grok 反代與設定頁改共用同一套。
>
> **v1.85.1**：AGY 額度依 Google 新口徑更新：Gemini 4 Argon 併入 Gemini 共用池（不再有獨立每週額度），額度儀表板只顯示 Gemini 與 Claude／GPT 兩池各 5 小時＋每週兩道，說明直接列出上游每池包含的模型；AGY 設定頁模型清單拿掉 Argon 分組，內建型錄補上 Pro 方案新開放的 Gemini 4 Carbon。
>
> **v1.84.1**：網站要求帳號密碼（HTTP 驗證，例如本機服務或路由器管理頁）時，Browser 與網頁版 AI 會跳出「登入以存取此網站」視窗，不再直接被擋成 401。
>
> **v1.84.0**：SI 頁標題列新增收合左右側欄的按鈕；供應商／用量統計／Port／資源移到右側欄底部（2×2），終端機底下那條專顯額度，抽屜展開時蓋滿終端機那一塊並跟著側欄寬度調整。
>
> **v1.82.5**：Telegram 多開幾格時，送出的訊息偶爾會發兩次的問題修好了（格子改成一格一格載入，不再同時選出兩個負責連線的分頁）。
>
> **v1.82.4**：專案裡切到瀏覽器分頁（從終端機或別的專案切過去）不再頓一下，網頁畫面留著不重畫；重開 App 後終端機補回內容時直接停在最底，不再一路捲給人看。
>
> **v1.82.3**：AI 頁在 Agent（專案）與 Browser 之間切換不再頓一下：進 Browser 時側欄直接收合、不讓網頁跟著動畫每幀重畫；切回 Agent 不再每次重新解碼終端機桌布與重套配色。
>
> **v1.82.2**：修正內建瀏覽器在 Hugging Face 等網站點了連結後，過一兩秒又被拉回上一頁（ScriptCat 擴充功能被網頁裡的付款框架誤觸發，擴充功能的網址篩選現在會照 Chrome 的規則生效）。
>
> **v1.82.1**：修正終端機按 Ctrl+G 有時變成彈出記事本（App 從自己的終端機裡被開起來時不接手）；語音輸入時底部指示器不再擋住底下的點擊，錄音中可以直接點想填字的位置。
>
> **v1.82.0**：檔案編輯器升級——狀態列每一格都能點：跳行、切換縮排、換一種編碼重新開啟（Big5、GBK、Shift JIS…）或改存成 UTF-8、切換 CRLF／LF、搜尋語言模式；「⋯」選單可另存新檔、比較未儲存的變更、複製路徑；HTML 邊打邊預覽（網頁讀不到旁邊的檔案）、CSV／TSV 直接看成表格、Mermaid 畫成圖；多認得約 120 種副檔名，HTML／CSV 只出現在「開啟方式」不搶預設。另外 GPU 圖片快取上限降到 64 MiB，顯示卡記憶體少用一些。
>
> **v1.81.0**：支援 OpenCode 2——設定頁的 CLI 更新會直接從 1 代升到 2 代；用量統計同時讀兩代的紀錄、不重複計算；AI 記錄讀得到 2 代的對話；終端機側欄點一下跳到 OpenCode 2 裡的那則訊息（長對話也能跳），不會蓋掉你自己裝的 OpenCode 外掛。
>
> **v1.80.0**：專案「＋」滑過就展開，終端機可直接選 PowerShell 7／Windows PowerShell／命令提示字元／WSL，盾牌圖示用系統管理員開；終端機對話導覽顯示完整 Markdown 回覆；媒體播放器點哪跳哪、章節與媒體鍵；瀏覽器可從 Chrome 線上應用程式商店直接安裝擴充功能，並支援快速鍵與工具列釘選。
>
> **v1.79.0**：「MCP 與 Skills」不再開在專案分頁裡，改成獨立的設定畫面；入口移到左側欄「＋ 加入專案」「分類＋」右邊的「MCP/Skills」按鈕，右側欄只留檔案與 Git。
>
> **v1.75.1**：全面檢查修掉三十多個問題（MCP 設定不再被洗掉、反代時上下文不再多算快取、離線磁碟上的終端機資料夾保留原路徑等）。
>
> **v1.75.0**：系統監控總覽改成左側硬體清單＋右側目錄，所有段落直接攤開。
>
> **v1.74.0**：檔案頁縮圖更快、大檔也有圖；沒有預設程式的檔案不再跳 Windows「選擇程式」。
>
> 歷次更新見 [Releases](https://github.com/RX5950XT/AxonDeck/releases)。

---

## 頁面一覽

導覽列共九頁，可拖曳換順序。每頁是獨立程序，一頁當掉不會拖垮整個 App。

| 頁面 | 做什麼 |
|---|---|
| **Super Intelligence** | AI 對話（雲端／本機模型）、六家網頁版 AI、Telegram（最多 4 格並排）、專案工作區＋終端機＋內建瀏覽器 |
| **檔案** | 整機檔案總管，操作跟 Windows 檔案總管一樣 |
| **語音轉文字** | 檔案轉錄、錄音機、即時字幕、全域語音輸入 |
| **翻譯** | 文字翻譯（不限字數）、螢幕翻譯、PDF／圖片保留版面翻譯 |
| **文字轉語音** | 本機 Breeze-TTS-2：聲音設計、語音克隆、語氣指導、字幕配音 |
| **生成圖片影像** | 內嵌 Miroxen：Qwen-Image 生圖、MiniMax-H3 生有聲影片 |
| **系統監控** | 硬體規格與即時讀數、使用時長、處理程序、風扇、效能調整、壓力測試、磁碟空間 |
| **Local SI** | 從 Hugging Face 搜尋、下載、載入 GGUF 模型，自動決定最佳參數 |
| **設定** | 雲端模型、外觀、反向代理（Antigravity＋Grok）、軟體安裝與更新、AI CLI 版本 |

---

## 功能

### AI 對話與網頁版 AI

- 走 OpenAI 相容端點，可掛多組供應商，模型下拉依供應商分組；按「掃描」從 `/models` 挑要用的模型。
- 逐字串流、可停止；支援圖片輸入、生圖模型、思考強度（8 檔）、多組系統提示、重新生成、編輯與分叉。
- 側欄一鍵新增 ChatGPT、Gemini、Claude、Grok、DeepSeek、Meta AI 網頁版對話，每則記住自己的網址與標題，生成中／完成未讀會標在側欄；Google 登入不會被擋。
- Telegram 網頁版也在側欄，最多 4 格並排；Telegram、Arena 按右鍵可開獨立視窗，側欄入口可自選顯示。
- 對話可分資料夾、搜尋、拖曳排序，右鍵改名或刪除。

### 專案工作區與終端機

- 專案＝本機資料夾，分頁可放終端機、Monaco 編輯器、內建瀏覽器；右側欄有檔案樹（含全文搜尋）、Git、AI 記錄、MCP／Skills。
- 終端機跑在 App 外的獨立程序：App 重開或更新，Claude Code、Codex、Grok、OpenCode、Antigravity 都能接回原對話。
- 分頁顯示 AI 狀態（運行中／等你回答／閒置）與上下文用量；背景 agent 完成或在等你時跳 Windows 通知。
- 右緣對話清單可跳到任一則提問；最多 3 格並排；支援管理員終端機、桌布與配色、Ctrl+G 用 App 內編輯器。
- `Ctrl+Shift+P` 指令面板、一鍵建 worktree 並開 agent、Git 面板按鈕依狀態變化（全部提交、發布分支）。
- 內建瀏覽器支援 Chrome 擴充功能（商店或本機資料夾安裝）、垂直分頁與分組、閒置 1 小時自動休眠。
- 檔案預覽：Markdown（Mermaid、數學、程式碼上色、提示框）、HTML、Office 文件、圖片影音、超過 256MB 的文字檔唯讀分段檢視。

### 額度條（AI 頁最下方）

- 集中看 Claude Code、Codex、Antigravity、OpenCode Go、Grok、Ollama Cloud、Command Code 的已用額度與重置倒數，全部走官方端點。
- 抽屜：**供應商**（切換 Claude Code 用哪家，非 Anthropic 走本機轉換閘道；Claude 官方訂閱可存多帳號切換）、**用量統計**（掃本機 CLI 紀錄算實際 token 與美金）、**Port**（本機在聽的埠）、**資源**（App 各頁與子程序佔用）。
- 提醒：週窗口快重置卻還剩很多、Codex 重置次數快過期；可設定時間自動預熱 5 小時窗口。

### 檔案

- 分頁、雙欄、方格真縮圖、詳情欄、資料夾大小、資源回收筒、Ctrl+Z 復原、拖放到別的程式。
- 搜尋可切「整台電腦」（UFFS，Everything 等級速度）或「只篩這個資料夾」。
- 原生右鍵選單（7-Zip、WinRAR、傳送到）、ZIP 唯讀瀏覽、手機（MTP）瀏覽。
- 圖片、影音用獨立原生播放器開；文字檔用 App 內編輯器開（可設為 Windows 預設開啟程式）。設為預設後 Windows 檔案總管照樣顯示真的縮圖：影片畫面、音樂封面、PSD／TGA 等 Windows 不支援的圖片，文字檔顯示開頭幾行；清單／詳細資料檢視也是各類型自己的圖示，不是 App logo。

### 原生媒體播放器

- 點圖片、動畫、影片、音樂直接開獨立視窗；支援動態 WebP、GIF、HEIC、JXL、PSD 與常見影音格式。
- 播放清單（搜尋、拖入、續播）、倍速、逐格、字幕時間微調、截圖、置頂；**F1** 看全部快捷鍵。
- 跟 AxonDeck 分開運行，一邊當掉不影響另一邊。不支援 DRM、MIDI；CUE 播整個音檔。

### 語音轉文字

- **檔案轉錄**：拖入 MP3／WAV／M4A／FLAC 等，最長 4 小時／200MB；雲端遇限流會重試，失敗也保留已完成的部分。
- **錄音機**：麥克風／系統聲音／兩者混音，每秒寫入硬碟；錄好可直接拖去轉錄。
- **即時字幕**：擷取電腦正在播的聲音，還沒講完就先顯示，邊聽邊依上下文修正字幕與譯文；字幕可直接選取複製，每場自動留逐字稿。
- **語音輸入**：在任何程式裡按住右 Alt 講話，放開就貼上整理好的文字（去贅字、補標點、條列）；個人字典會自己學。

### 翻譯

- 雙欄輸入／譯文，不限字數、自動分段；可用 Edge TTS 朗讀（繁中、簡中、英文、日文）。
- **術語表**：翻成繁中時套臺灣譯名；內建國家教育研究院學術名詞約 21 萬條，可加自訂詞條。
- **螢幕翻譯**：半透明置頂取景框，畫面變了自動 OCR 並翻譯，相同原文不重翻。
- **檔案翻譯**：PDF 或圖片逐頁辨識、翻譯，盡量保留原版面、公式與圖形，輸出新 PDF；可選頁碼、雙語對照，有 NVIDIA 顯示卡可裝 GPU 加速（快 2～3 倍）。複雜文件仍需人工核對。

### 文字轉語音

- 本機 **Breeze-TTS-2 Q8_0**，中文與英文：聲音設計（有女聲範本可試聽）、語音克隆（選參考音後自動辨識逐字稿）、語氣指導、實驗性變聲。
- 整段／逐句／字幕（SRT、VTT、ASS）配音，讀音字典、單句重做、版本保留、生成排隊、邊生成邊試聽、匯出 WAV。
- 一頁搞定：左邊寫稿、右邊選聲音（文字描述或保存的錄音聲音，填語氣就變語氣指導）、生成結果都在底部：播放、波形，上方可切換版本清單（點選比較、直接播放）或分句清單。稿子與設定自動保存，Ctrl+Enter 生成。
- 也可切換成雲端 OpenAI 相容 `/audio/speech`，共用同一份稿子，結果一樣存成版本。參考音訊不會上傳；[官方模型](https://huggingface.co/BreezeBlue/Breeze-TTS-2)與輸出限研究、非商業用途。

### 生成圖片影像

- 內嵌 [Miroxen](https://github.com/RX5950XT/Miroxen) 工作台：Qwen-Image-2.1 生成與編輯圖片、MiniMax-H3 生成有聲影片。
- 需要 NVIDIA RTX 30 以上、驅動 580 以上；引擎與模型在 Local SI 安裝與更新。
- 有 API 網址與金鑰；可開「允許區網其他裝置連線」（請只在信任的網路開）。

### 系統監控

- **總覽**：CPU／記憶體／磁碟／網路即時曲線與完整硬體規格；硬碟健康度免提權讀取。
- **使用時長**：應用與網站的日／週／月／年統計（相容 Tai 的紀錄與瀏覽器外掛）。
- **處理程序**：分「應用程式／背景」兩段，依 CPU／記憶體／I/O／GPU／網路排序，可強制結束。
- **風扇控制**：可拖點的轉速曲線、識別鈕；**效能調整**：PBO、Curve Optimizer、鎖頻、電壓、GPU V/F（只在本次開機有效，過熱自動還原）；**壓力測試**：CPU、GPU、記憶體、磁碟。
- **磁碟空間**：treemap 找大檔，刪除只丟回收筒。
- 溫度、功耗、轉速需要一顆提權的感測器元件（進頁時問一次 UAC）；不給也能用，只是那幾格空著。

### Local SI（本機模型）

- **探索**：搜尋 Hugging Face 的 GGUF，還沒下載就算得出「這台跑不跑得動」。
- **執行環境**：一鍵安裝 llama.cpp（有夠新的 NVIDIA 驅動裝 CUDA 版，否則 Vulkan 版），啟動、載入、卸載、看佔用都在同一頁。
- **自動調參**：實際載入量記憶體、實測比較幾組參數，挑最快的套用；每一項都能手動覆寫。
- 載入的模型直接出現在 AI 對話的模型選單；另有本機 API 可給其他工具用。

### 反向代理與設定

- **反向代理**：同一個端點與金鑰，把本機 Antigravity 登入與 Grok CLI 登入的 SuperGrok 訂閱轉成 OpenAI（`/v1/chat/completions`）與 Anthropic（`/v1/messages`）相容 API；`grok-*` 模型走 Grok（另有 `/v1/responses`，模型名加 `-low`／`-high` 等後綴指定思考強度），其餘走 Antigravity（另支援生圖 `/v1/images/generations`）。模型清單只列有登入的那幾家；只聽 `127.0.0.1`、強制金鑰，附流量日誌與統計（日誌永久保留，可手動清空）。
- **安裝**：常用軟體一鍵安裝，WinGet 已安裝程式的更新與解除安裝；更新失敗自動改用管理員權限或原廠安裝程式重試。
- **CLI 版本**：Claude Code、Codex、Grok、OpenCode 等的版本檢查、安裝與更新。
- 主題深淺色、終端機外觀、開機自啟動、關視窗留在系統匣、自動更新。

---

## 推薦本地模型

在 Local SI「推薦」一鍵下載，全部固定版本並比對 SHA-256，存在 `%APPDATA%/axondeck/models/`。有 NVIDIA 顯示卡（8GB 以上）自動用 GPU，否則用 CPU。

| 模型 | 用途 |
|---|---|
| Qwen3-ASR 0.6B／1.7B（Q8_0） | 語音辨識，52 種語言（含國／粵／閩語），中文輸出自動轉臺灣繁體 |
| LinguaForge 0.8B（Q4_K_M） | 本地翻譯，繁中／英／日專用微調 |
| Index-Translate 2B（Q4_K_M） | 本地翻譯，多語 |
| Unlimited-OCR-2（Q8_0）、PP-DocLayoutV3 | 螢幕翻譯與 PDF 翻譯的文字與版面辨識（OCR 跑在打過 patch 的 llama.cpp b11913） |
| Breeze-TTS-2（Q8_0，約 3.32 GiB） | 文字轉語音 |
| Qwen-Image-2.1、MiniMax-H3 | 生成圖片、有聲影片（Miroxen） |

---

## 技術棧

- **核心**：Electron 43.7.5；前端 Vite＋Vanilla JS／HTML／CSS（無框架）
- **原生元件**：Rust（終端機宿主、系統取樣、用量掃描、媒體播放器）、.NET（殼層、感測器、熱鍵）
- **本地推論**：llama-server router（GGUF）、Breeze-TTS-2.cpp、Miroxen（C++／CUDA）、隔離 Python（PDF 翻譯）
- **其他**：xterm.js、Monaco、pdf.js、node-pty、opencc-js、Edge TTS、`node:sqlite`

---

## 開發

```bash
npm install
npm run electron:dev     # 開發模式（vite + electron）
npm run dev:sandbox      # 沙箱實例，不影響正在用的那份
npm run lint             # ESLint＋IPC 對齊檢查
node scripts/run-tests.js   # 全部單元測試
npm run electron:pack    # 免安裝預覽 → dist/win-unpacked/
npm run electron:build   # NSIS 安裝檔 → dist/
```

原生元件（沒建也能打包，只是對應功能降級）：`npm run build:probe`（需 Rust）、`build:media`（需 Rust、7-Zip、VS C++ build tools）、`build:shell`／`build:sensors`／`build:hook`（需 .NET SDK）。

文件分工：[AGENTS.md](./AGENTS.md) 規範與地雷、[tasks/todo.md](./tasks/todo.md) 現況架構、待辦與已知限制、[tasks/lessons.md](./tasks/lessons.md) 判斷原則。

### Linux（AppImage／deb／rpm，x64 與 arm64）

```bash
npm run electron:build:linux   # 本機架構的 AppImage＋deb＋rpm＋更新清單（不交叉編譯）
npm run electron:pack:linux    # 只打 AppImage（比較快）
npm run release:linux          # 打包 →（有金鑰就簽章）→ 檢查 → 附加到同版號的 GitHub Release
npm run release:linux -- --dry-run     # 只列出會做什麼
npm run release:linux -- --skip-build  # 用 dist/ 現成產物
node scripts/check-linux-artifacts.js --arch x64 --version <版號>   # 只檢查產物
```

| 架構 | AppImage | deb（Debian／Ubuntu） | rpm（Fedora／openSUSE） | 更新清單 |
| --- | --- | --- | --- | --- |
| x64 | `AxonDeck-<版號>-linux-x86_64.AppImage` | `AxonDeck-<版號>-linux-amd64.deb` | `AxonDeck-<版號>-linux-x86_64.rpm` | `latest-linux.yml` |
| arm64 | `AxonDeck-<版號>-linux-arm64.AppImage` | `AxonDeck-<版號>-linux-arm64.deb` | `AxonDeck-<版號>-linux-aarch64.rpm` | `latest-linux-arm64.yml` |

安裝：`sudo apt install ./AxonDeck-…-amd64.deb`、`sudo dnf install ./AxonDeck-…-x86_64.rpm`（openSUSE 用 `zypper install`）。套件裝到 `/opt/AxonDeck`，`/usr/bin/axondeck` 指過去，附 desktop entry（`axondeck.desktop`）與 256px 圖示；相依包含 GTK3、NSS、libsecret（金鑰圈存 API 金鑰）、ALSA、libgbm 等，建議安裝 gvfs（資源回收筒／網路位置）、gnome-keyring 或 KWallet、pkexec（App 內套用更新）。

自動更新依安裝方式：
- **AppImage**：照舊下載後替換、重新啟動。
- **deb／rpm**：有 `pkexec`（或 kdesudo／gksudo）時自動下載，按「重新啟動並安裝」會跳系統密碼視窗，用 dpkg／apt 或 dnf／zypper／rpm 安裝；結束 App 時不會自己跳密碼框。沒有圖形化提權工具時改成**手動**：只通知新版本，按鈕變成「前往下載頁」開 GitHub Release，並提示要下載哪個檔、用什麼指令裝。
- **目錄版**（`linux-unpacked`）：一律手動。

發行時 Linux 資產有兩條路，擇一即可，都只「附加」到既有 Release，不建 Release、不動 Windows 的 `.exe`／`latest.yml`：

1. **GitHub Actions**（`.github/workflows/release-linux.yml`）：照下方發行流程 `gh release create vX.Y.Z` 之後自動觸發（`release: published`）。x64 在 `ubuntu-22.04`、arm64 在 `ubuntu-24.04-arm` 各自原生打包（原生模組在各自架構上安裝／重編），跑 `check-linux-artifacts.js` 驗檔名、更新清單雜湊、套件架構與每個 `.node` 的 ELF 架構，再 `gh release upload --clobber`。要補發或重跑：Actions → release-linux → Run workflow，輸入既有 tag。
2. **本機**：在 Linux 上 `npm run release:linux`（需要已登入的 `gh`），只會打、傳本機那個架構。

注意：
- workflow 會 checkout 該 tag，所以 tag 那個 commit 裡要有這支 workflow 與 Linux 移植的程式碼；`package.json` 版號必須等於 tag（不等會直接失敗）。
- 不用 tag push 觸發：發行流程是先 push tag、打完 NSIS 才建 Release，tag push 當下 Release 還不存在。
- 缺 `latest-linux.yml`（arm64 是 `latest-linux-arm64.yml`）時，自動更新會顯示「沒有附帶更新資訊」。
- arm64 在 Ubuntu 24.04 上建置（glibc 2.39），所以 arm64 套件需要 Ubuntu 24.04／Debian 13／Fedora 40 這一代以上；x64 在 22.04 上建置（glibc 2.35）。
- `uiohook-napi` 附的 `linux-arm64` prebuild 其實是 x86-64，所以 arm64 一定要靠打包時在 arm64 上重編出來的 `build/Release`（runner 會裝 X11 開發檔），檢查腳本會擋。

#### Linux 套件簽章（選用）

repo 有設 secret 才簽，沒設就略過、照常上傳（不會失敗）。有設時 workflow 會：
- rpm 內嵌 GPG 簽章（`rpmsign --addsign`），並同步更新清單裡 rpm 的 sha512／size；
- AppImage、deb、rpm 各附一個 `.asc` 分離簽章，外加 `SHA256SUMS-linux-<arch>.txt` 與它的 `.asc`；
- 附上公鑰 `AxonDeck-linux-signing-key.asc`。
- deb 不做內嵌簽章（`dpkg-sig` 已淘汰、dpkg 預設也不驗），請用 `.asc`／SHA256SUMS 驗證。

設定方式（維護者自己做，金鑰不要放進 repo）：

```bash
# 1. 產生專用的簽章金鑰（建議只做簽章用途，設好到期日）
gpg --quick-generate-key "AxonDeck Linux Release <你的信箱>" ed25519 sign 2y
# 2. 匯出私鑰（ASCII armor），整段貼到 GitHub：Settings → Secrets and variables → Actions → New repository secret
gpg --armor --export-secret-keys <金鑰指紋> > private.asc   # 內容 → LINUX_SIGNING_KEY；貼完立刻刪掉 private.asc
#    有設密碼的話再加一個 secret：LINUX_SIGNING_PASSPHRASE（沒密碼就不用設）
# 也可以用 gh：gh secret set LINUX_SIGNING_KEY < private.asc；gh secret set LINUX_SIGNING_PASSPHRASE
```

使用者驗證：

```bash
gpg --import AxonDeck-linux-signing-key.asc
gpg --verify SHA256SUMS-linux-x64.txt.asc SHA256SUMS-linux-x64.txt && sha256sum -c --ignore-missing SHA256SUMS-linux-x64.txt
gpg --verify AxonDeck-<版號>-linux-amd64.deb.asc AxonDeck-<版號>-linux-amd64.deb
sudo rpm --import AxonDeck-linux-signing-key.asc && rpm -K AxonDeck-<版號>-linux-x86_64.rpm   # 要看到 signatures OK
```

常用驗證：

```bash
node scripts/test-linux-packaging.js  # Linux deb／rpm／arm64：更新策略、套件設定、產物檢查、簽章略過
node scripts/test-release-linux.js    # Linux 發行 workflow（x64／arm64 矩陣、只上傳 Linux 檔）
```


---

## 授權

GPL-3.0（內建瀏覽器的 Chrome 擴充功能支援使用 [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell)，授權為 GPL-3.0），全文見 [LICENSE](./LICENSE)。原生媒體播放器相依元件授權見 `resources/media-NOTICE.txt`。術語庫資料來自國家教育研究院學術名詞（[政府資料開放平臺](https://data.gov.tw/)，政府資料開放授權條款第 1 版）。
