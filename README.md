<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo-wordmark-dark.svg"><img src="assets/logo-wordmark.svg" alt="AxonDeck" width="420"></picture></p>

# AxonDeck

桌面 AI 工作台，支援 **Windows、macOS、Linux**，另有 **Android** 手機版可以遠端操作：AI 對話、Axon 語音與電腦操控助手、專案終端機、本機大型語言模型、語音轉文字、翻譯、文字轉語音、生成圖片影像、麥克風降噪與虛擬鏡頭、手勢滑鼠、系統監控，全部放在同一個 App。語音與翻譯可以完全離線跑本地模型，也能改用雲端 API。

**目前版本 v2.7.0** — [下載](https://github.com/RX5950XT/AxonDeck/releases)

> **v2.7.0**：Local SI 整合進設定頁並分頁排版（含頂部一鍵展開 Log、緊湊收合圖片影像 API）；推論占用與顯卡上的模型移進系統監控總覽；軟體安裝分頁三平台統一分類並修復 NVIDIA App 與 Z-Library 下載來源；語音輸入字典與紀錄改為分頁捲動不撐長畫面。
>
> **v2.6.0**：Axon 操作電腦更省時間：知道接下來怎麼走就一次做完好幾頁，思考強度自動調整；換成別家供應商也能設思考強度。
>
> **v2.5.2**：在「模型管理」新增的 OpenCode 供應商可以正常使用；原本選的模型不在時，不再悄悄換成別家。
>
> **v2.5.1**：補安全更新，修正 Android、Mac 與 Linux 的問題；程式用量不再少算，專案搜尋不再因特殊文字當掉。
>
> **v2.5.0**：系統監控、文字轉語音、語音輸入與開檔視窗重新設計，磁碟掃描快一倍以上；處理程序看得到每一個在做什麼；修好獨立編輯視窗存不了檔、Telegram／Arena 獨立視窗空白。
>
> **v2.4.0**：Android 手機版可以在 App 裡直接更新。
>
> **v2.3.1**：修好手機看 OpenCode 對話是空白、模型選單點不開。
>
> **v2.3.0**：Android 手機可以把 Google 助理換成 Axon（角落滑入或說「Hey Axon」，用講的、打字都行，看得懂手機現在的畫面）；排程可以加條件，例如「會下雨才提醒」；Axon 語音重做，接通更快、答案更準；手機一支可配對多台電腦；設定與資料可以整包搬到新電腦。歷次更新見 [Releases](https://github.com/RX5950XT/AxonDeck/releases)。

## 下載與安裝

| 平台 | 檔案 | 自動更新 |
|---|---|---|
| Windows 10／11 x64 | `AxonDeck-Setup-<版號>.exe` | App 內自動下載安裝 |
| macOS 13+（Apple Silicon／Intel） | `AxonDeck-<版號>-arm64.dmg`／`-x64.dmg` | 有新版會通知，按鈕直接下載 DMG（目前沒有 Apple 開發者簽章，無法 App 內安裝） |
| Linux x64／arm64 | AppImage、deb、rpm | AppImage 與有 `pkexec` 的 deb／rpm 自動；其餘通知後手動下載 |
| Android 13+（要搭配電腦版） | `AxonDeck-<版號>-android.apk` | 有新版時 App 會提醒，按「更新」就好（v2.3.1 以前的要先手動裝一次新 APK），配對會保留 |

macOS 版沒有付費簽章：第一次打開會被擋，到「系統設定 › 隱私權與安全性」按「仍要打開」即可。Linux 套件說明見 [docs/linux-release.md](./docs/linux-release.md)。

## 頁面一覽

導覽列有十頁，可拖曳換順序。每頁是獨立程序，一頁當掉不會拖垮整個 App。

| 頁面 | 做什麼 |
|---|---|
| **Super Intelligence** | AI 對話（雲端／本機模型）、六家網頁版 AI、Telegram（最多 4 格並排）、專案工作區＋終端機＋內建瀏覽器 |
| **Axon** | 主對話＋頻道式 AI 助手：打字、喊喚醒詞或快捷鍵叫出懸浮視窗端到端即時語音對話；會查網路、讀寫檔案、下指令、看螢幕並發光框出目標、前景／背景操控電腦、排程提醒（可以加條件，例如「會下雨才提醒」）與呼叫 App 內各項功能；刪檔、寄信預設直接做，清空磁碟、關機、用 MCP 付款前才會先問 |
| **瀏覽器** | 內建瀏覽器，支援 Chrome 擴充功能 |
| **檔案** | 整機檔案總管：分頁、雙欄、真縮圖、資料夾大小、資源回收筒、整機搜尋、ZIP 與手機瀏覽 |
| **語音轉文字** | 檔案轉錄、錄音機、即時字幕 |
| **翻譯** | 文字翻譯（不限字數）、螢幕翻譯、PDF／圖片保留版面翻譯 |
| **文字轉語音** | 本機 Breeze-TTS-2：聲音設計、語音克隆、語氣指導、字幕配音 |
| **生成圖片影像** | 內嵌 Miroxen：Qwen-Image 生圖、MiniMax-H3 生有聲影片 |
| **語音輸入**（在設定裡） | 在任何程式按住熱鍵說話，字就打在游標那裡；可加字典、可用模型補標點 |
| **收音與鏡頭**（在設定裡） | 麥克風降噪、虛擬背景、自動置中（取代 NVIDIA Broadcast，不限顯示卡品牌） |
| **手勢滑鼠**（在設定裡） | 用鏡頭看你的手操控滑鼠（移動、點擊、拖曳、滾動、右鍵、提起暫停、語音輸入），內建 5 關互動練習場，並與虛擬鏡頭、扭頭跟隨自動共用同一顆鏡頭 |
| **系統監控** | 硬體規格與即時讀數、推論占用與顯卡上的模型、使用時長、處理程序、風扇、效能調整、壓力測試、磁碟空間 |
| **Local SI**（在設定裡） | 從 Hugging Face 搜尋、下載、載入 GGUF 模型，自動決定最佳參數與管理執行環境 |
| **設定** | 雲端模型、Local SI、外觀、反向代理（Antigravity＋Grok）、語音輸入、收音與鏡頭、手勢滑鼠、軟體安裝與更新、AI CLI 版本 |

## 平台支援

大部分功能三平台都有；以下是有差別的地方。

| 功能 | Windows | macOS | Linux |
|---|---|---|---|
| 終端機 | PowerShell／cmd／WSL，App 重開不中斷 | zsh／bash／fish／pwsh，App 重開不中斷 | bash 等與容器 shell，App 重開不中斷 |
| 管理員終端機 | ✓ | ✓（`sudo -s`，可用 Touch ID） | ✓（sudo／run0／pkexec） |
| 整機搜尋 | UFFS（Everything 等級） | Spotlight | 本機索引 |
| 語音輸入熱鍵 | 右 Alt | 右 Option（要給「輔助使用」權限） | 右 Alt |
| Axon 看畫面、圈出按鈕、操控別的程式 | ✓ | ✓（要給「螢幕錄製」與「輔助使用」權限） | ✓（Wayland 只能看你選的畫面、操控背景視窗，不能圈按鈕或接管滑鼠） |
| Axon 在看不見的桌面開程式 | ✓ | — | ✓（要有 `xvfb`） |
| Axon 喚醒詞 | ✓ | ✓（要給「麥克風」權限） | ✓（要有 `pactl`） |
| Axon 多螢幕扭頭跟隨 | ✓ | ✓（要給「相機」權限） | ✓（只有 X11；Wayland 要自己拖曳換螢幕） |
| 螢幕翻譯 | ✓ | ✓（要給「螢幕錄製」權限） | ✓（只有 X11） |
| PDF 翻譯 | ✓ | ✓（只有 Apple Silicon） | ✓（只有 x64） |
| 生成圖片影像（Miroxen） | ✓（NVIDIA RTX 30+） | — | 要自己編 Linux 引擎 |
| 本機模型加速 | CUDA／Vulkan | Metal | CUDA／Vulkan |
| 麥克風降噪（虛擬麥克風） | ✓ | — | ✓（PipeWire／PulseAudio，要有 `pactl`） |
| 虛擬背景、自動置中（虛擬鏡頭） | ✓（Windows 11） | — | — |
| 手勢滑鼠 | ✓ | ✓（要給「相機」與「輔助使用」權限） | ✓（只有 X11） |
| 風扇控制 | ✓ | — | ✓（授權一次） |
| 效能調整（超頻） | ✓ | — | 功耗牆、頻率上限與調速模式（CPU、AMD、NVIDIA） |
| 軟體安裝分頁 | WinGet | Homebrew | apt／dnf／pacman／zypper／Flatpak |

## 功能重點

- **AI 對話**：OpenAI 相容端點、多組供應商、逐字串流、圖片輸入、生圖模型、思考強度、重新生成與分叉；側欄一鍵開 ChatGPT、Gemini、Claude、Grok、DeepSeek、Meta AI 網頁版。
- **Axon**：主對話搭配 Discord 式頻道與分類（各自獨立英文工作資料夾與記憶，彼此可互相感知與發送訊息），支援多段選字追問、收藏側欄與獨立排程／設定頁；可透過快捷鍵或本機喚醒詞（預設「Hey Axon」，離線辨識不上雲端）喚出六套主題同步的懸浮視窗並進行端到端即時語音通話；支援多螢幕扭頭跟隨與快速校準、前景跨螢幕批次操控（附發光游標與即時動作 HUD）及背景多開視窗／隱藏桌面並行操作；看畫面時螢幕四邊亮起光邊並可直接在畫面上發光框出目標。
- **換電腦**：「設定 › 匯出與匯入」把設定、API 金鑰、對話、網頁登入和各家 CLI 的登入與對話存成一個加密檔，到另一台（Windows、macOS、Linux 都可以）選檔、打密碼就換上；原本的檔案會先收起來。手機要重新配對，本機模型要重新下載。
- **手機版（Android 13 以上）**：在外面用手機接著跟家裡電腦的 AI 對話，做法見下面「手機版」。
- **手勢滑鼠**：不用碰滑鼠，採用「食指指向＋拇指按壓」觸控板式手勢（移動、左鍵／連點、拖曳與握拳續拖、兩指滾動、右鍵、張開手提起暫停、打電話手勢啟動語音輸入）；同頁內建 5 關互動練習場，連按兩下 Esc 立刻停止、碰一下真滑鼠自動暫停讓出 2 秒；螢幕鎖定時自動停、解鎖再繼續。系統匣也能開關。
- **專案工作區**：專案＝本機資料夾，分頁放終端機、Monaco 編輯器、內建瀏覽器（支援 Chrome 擴充功能）；右側欄有檔案樹、Git、AI 記錄；「AI 設定」管理五家的規則檔、MCP、Skills、外掛、子代理，也看得到 Hooks；其中「模型管理」一鍵讓 Claude Code 改用其他家的模型（「模型轉接」，全部列在 `/model`），也管 OpenCode 的供應商與模型開關。終端機分頁顯示 Claude Code、Codex、Grok、OpenCode、Antigravity 的狀態圖示（滑鼠移上去看文字與上下文用量），可一鍵建 worktree 並開 agent；Git 面板的「工作樹」列出每棵樹裡 AI 的狀態、改了幾個檔案、落後多少，也會提醒哪兩棵改到同一個檔案。
- **額度條**：集中看 Claude Code、Codex、Antigravity、OpenCode Go、Grok、Ollama Cloud、Command Code 的已用額度與重置倒數；額度快重置提醒、5 小時窗口預熱（Claude Code／Codex／Antigravity 各自開關，自動偵測窗口沒在跑就送一句）；Claude 多帳號直接在額度卡上看額度、切換與新增；掃本機紀錄算實際 token 與花費。
- **原生媒體播放器**：圖片、動畫、影片、音樂用獨立視窗開，支援動態 WebP、HEIC、JXL、PSD 與常見影音格式；選單與介面跟著 App 的主題；Windows 上設為預設程式後檔案總管也顯示真縮圖。
- **語音轉文字**：檔案轉錄（最長 4 小時）、錄音機（麥克風／系統聲音混音）、即時字幕（邊聽邊修正、可翻譯）、任何程式裡按住熱鍵講話放開就貼上整理好的文字。
- **翻譯**：不限字數文字翻譯、臺灣譯名術語表（約 21 萬條）、螢幕取景框自動 OCR 翻譯、PDF／圖片保留版面翻譯並輸出新 PDF。
- **文字轉語音**：本機 Breeze-TTS-2（內建範本或用一段錄音當聲音、語氣指導、逐句重做、字幕配音、變聲、版本比較；文字檔與字幕拖進來就能用），或改用雲端 `/audio/speech`。官方模型與輸出限研究、非商業用途。
- **收音與鏡頭**：降噪與自動音量（DPDFNet-2，只用處理器）、背景模糊／換圖／純色（Robust Video Matting 用顯示卡，沒有顯示卡改用 MediaPipe Selfie）、自動置中（YuNet）。沒有程式在用時，實體麥克風、鏡頭與模型都是關的；虛擬鏡頭、手勢滑鼠與多螢幕扭頭跟隨會自動共用同一顆實體鏡頭，不會互搶。視訊與通話軟體直接選「AxonDeck 麥克風」「AxonDeck Camera」。Windows 的虛擬麥克風用 [VB-CABLE](https://www.vb-cable.com)（VB-Audio 的捐贈軟體，非開源；公司或機構使用要向 VB-Audio 購買授權），由使用者按下安裝才從官網下載；Linux 直接在 PipeWire／PulseAudio 建虛擬麥克風，不用驅動也不用密碼。Linux 沒有虛擬鏡頭（要另裝核心模組），macOS 兩樣都沒有（要 Apple 付費簽章與音訊驅動）。
- **系統監控**：即時曲線與完整硬體規格、應用與網站使用時長（圓環、長條、時段熱圖，日曆選範圍）、處理程序（看得到每個在做什麼、誰開的，可單獨結束）、立體機殼圖上的風扇曲線、壓力測試、磁碟空間 treemap。
- **Local SI**：搜尋 Hugging Face GGUF、算得出跑不跑得動、一鍵裝 llama.cpp、實測挑最快參數；載入的模型直接出現在 AI 對話，另有本機 API。
- **反向代理**：把本機 Antigravity 與 Grok CLI 的登入轉成 OpenAI／Anthropic 相容 API（只聽 `127.0.0.1`、強制金鑰、附流量日誌）。

## 手機版

手機打開 AxonDeck，就能用電腦上的 Claude Code、Codex、OpenCode、Antigravity、Grok 和 Axon；事情都在電腦上做，電腦的 AxonDeck 要開著。

- **Agent**：專案、舊對話、檔案與改動；開新對話選工具、模型和思考強度，打 `@` 選檔案、`/` 選指令，它問問題時直接按選項，也能切到完整的終端機畫面。輸入框下面寫著現在的模型和思考強度，做到一半也能點開換；上下文用了多少在右上角選單。整頁往右滑就拉出側邊欄，專案可以分類、長按拖著排。
- **Axon**：主對話、頻道、排程、收藏；按麥克風就能直接用講的，查資料和動手的事由電腦上的背景助手做完再唸給你聽，跟電腦上的語音各講各的、不會互相打斷；操作電腦時螢幕會亮邊框提醒。在手機端允許的項目，Axon 也能用你的手機：看電量、開 App、設鬧鐘、互傳檔案；打開後還能找照片與檔案、拍照、查聯絡人、看和加行程、看和傳簡訊、看通話和打電話、讀和回通知、定位、看使用時間、看步數、看藍牙裝置和電量、調亮度與靜音、看畫面與點按。每一項都能單獨開關，傳簡訊、打電話、回訊息、刪行程之前一定先問你。
- **手機助理**：到「用量與設定 › 這支手機 › 手機助理」把系統的助理換成 AxonDeck，之後從左下角或右下角往中間滑就叫出 Axon，直接講話，或按鍵盤圖示改用打字；問「這個畫面在講什麼」，它看的就是你手機現在的畫面。可以另外打開說「Hey Axon」叫它（在手機上辨識，不上傳）：平常螢幕亮著、沒鎖時聽；「鎖著時也聽」要自己開，預設只在充電時聽，聽到會亮螢幕請你解鎖。
- **用量與設定**：各家額度（可切換 Claude 帳號、用掉重置次數）、花費統計圖表、額度顯示、AI 設定（模型、供應商、MCP、Skills、外掛…）、主題、通知。

連線全程端到端加密（Noise 協議，配對時掃 QR），中間的伺服器只看得到亂碼。第一次要做兩件事：

1. **架中繼站**：在一台一直開著的 Linux 伺服器編譯 `native/axondeck-relay`（`cargo build --release`），放到 `/opt/axondeck-relay/`；`/etc/axondeck-relay.env` 寫 `AXON_RELAY_PORT` 與 `AXON_RELAY_KEY`（自己產生的長亂碼），用 `deploy/axondeck-relay.service` 開機自動跑，防火牆放行那個 TCP 埠。它很小，最便宜的主機就夠。
2. **配對**：電腦「設定 › 手機連線」填位址與通行碼、打開開關，按「配對新手機」，用手機掃 QR。一支手機可以配對好幾台電腦，在側邊欄最上面切換。要讓 Axon 讀通知、看簡訊或操作手機，但系統說「受限制的設定」時：App 資訊右上角 ⋮ ›「允許受限制的設定」。

APK 在 [Releases](https://github.com/RX5950XT/AxonDeck/releases) 下載。自己編：`npm run mobile:web`，再到 `mobile/android` 跑 `gradlew assembleRelease`（要 JDK 17 與 Android SDK，第一次會下載喚醒詞引擎；簽章用環境變數 `AXONDECK_KEYSTORE`、`AXONDECK_KEYSTORE_PASSWORD`、`AXONDECK_KEY_ALIAS`）。

## 推薦本地模型

在 Local SI「推薦」一鍵下載，全部固定版本並比對 SHA-256。

| 模型 | 用途 |
|---|---|
| Qwen3-ASR 0.6B／1.7B（Q8_0） | 語音辨識，52 種語言，中文輸出自動轉臺灣繁體 |
| LinguaForge 0.8B、Index-Translate 2B（Q4_K_M） | 本地翻譯 |
| Unlimited-OCR-2（Q8_0）、PP-DocLayoutV3 | 螢幕翻譯與 PDF 翻譯的文字與版面辨識 |
| Breeze-TTS-2（Q8_0，約 3.32 GiB） | 文字轉語音 |
| Qwen-Image-2.1、MiniMax-H3 | 生成圖片、有聲影片（Miroxen） |

## 開發

```bash
npm install
npm run electron:dev        # 開發模式（vite + electron）
npm run dev:sandbox         # 沙箱實例，不影響正在用的那份
npm run lint                # ESLint＋IPC 對齊檢查
node scripts/run-tests.js   # 性質測試（Linux 專用的只在 Linux 跑）

npm run electron:pack       # Windows 免安裝預覽 → dist/win-unpacked/
npm run electron:build      # Windows NSIS 安裝檔
npm run electron:build:mac  # macOS DMG＋ZIP（要在 Mac 上）
npm run electron:build:linux  # Linux AppImage＋deb＋rpm（要在 Linux 上）
```

原生元件沒建也能打包，只是對應功能降級：`build:probe`（Rust，Mac／Linux 用 `build:probe:mac`）、`build:studio`（Rust；收音與鏡頭、喚醒詞、手勢滑鼠、扭頭跟隨；Linux 用 `build:studio:linux`，沒有虛擬鏡頭；macOS 用 `build:studio:mac`，沒有收音與鏡頭）、`build:media`（Rust、7-Zip、VS C++）、`build:sensors`（.NET，僅 Windows）。

技術棧：Electron 43.9.2、Vite＋Vanilla JS（無框架）、Rust 與 .NET 原生元件、llama.cpp、Breeze-TTS-2.cpp、xterm.js、Monaco、pdf.js、node-pty。

CI：推 `master` 時 GitHub Actions 自動在 macOS（arm64＋x64，打包＋逐頁實測）與 Ubuntu（lint＋性質測試）上驗證；發新版時另外兩個平台的安裝檔由 workflow 自動附加到同一個 Release。

文件分工：[AGENTS.md](./AGENTS.md) 開發規範與地雷、[tasks/todo.md](./tasks/todo.md) 現況與待辦、[tasks/lessons.md](./tasks/lessons.md) 判斷原則、[docs/](./docs/) 各平台細節（[macOS](./docs/macos-port.md)、[Linux 發行](./docs/linux-release.md)）。

## 授權

GPL-3.0（內建瀏覽器的 Chrome 擴充功能支援使用 [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell)，授權為 GPL-3.0），全文見 [LICENSE](./LICENSE)。「收音與鏡頭」的虛擬鏡頭改自 [CamLights](https://github.com/pdinsd/CamLights)（Apache-2.0），按需下載之本機模型包含 [DPDFNet](https://huggingface.co/Ceva-IP/DPDFNet)（Apache-2.0）、[Robust Video Matting](https://github.com/PeterL1n/RobustVideoMatting)（GPL-3.0）、MediaPipe Selfie（Apache-2.0）、[YuNet](https://huggingface.co/opencv/face_detection_yunet)（MIT）、[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) Zipformer KWS（Apache-2.0）、[RTMPose / RTMDet](https://github.com/open-mmlab/mmpose)（Apache-2.0）與 [HaGRID](https://github.com/ai-forever/dynamic_gestures)（Apache-2.0），首次使用時才下載（手機版的 sherpa-onnx 包在 APK 裡）。手機各 App 的操作說明改寫自 [Mika](https://github.com/wangzan101/Mika)（Apache-2.0，Copyright 2026 wangzan101）。原生媒體播放器相依元件授權見 `resources/media-NOTICE.txt`。術語庫資料來自國家教育研究院學術名詞（[政府資料開放平臺](https://data.gov.tw/)，政府資料開放授權條款第 1 版）。
