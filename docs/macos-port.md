# AxonDeck macOS 移植指南

本文件說明 AxonDeck macOS 版（Apple Silicon `arm64` 與 Intel `x64`，macOS 13+）的架構、原生功能對照、系統權限與建置流程。

## 原生功能對照

| 模組 | Windows 實作 | macOS 實作 |
|---|---|---|
| 視窗外觀與選單 | frameless + 自繪窗控 | `hiddenInset` 原生交通燈、macOS Menu Bar（含 Edit `⌘C/⌘V/⌘Z`、`⌘,` 設定、`⌘Q` 結束）、Dock `activate`、`open-file`／`open-url` |
| 系統匣與開機啟動 | `icon.ico` + Registry 搬遷 | `icon_32.png` (18×18) 選單列圖示、`app.setLoginItemSettings({ openAsHidden: true })` |
| 終端機 | ConPTY + PowerShell/cmd/WSL | Unix PTY + `zsh`（預設）／`bash`／`fish`／`pwsh`、Unix domain socket（`$TMPDIR` 避開 104-byte 限制）、互動式 `sudo -s`（支援 Touch ID）、POSIX `axondeck-edit` Ctrl+G 橋接、`⌘C/⌘V/⌘K`（不搶 `Ctrl+C` SIGINT） |
| 檔案總管 | UFFS + `$Recycle.Bin` + .NET 殼層 sidecar | **Spotlight (`mdfind`)** 整機搜尋、`~/.Trash`（`shell.trashItem` + 還原中繼紀錄）、**Quick Look (`qlmanage -t`)** 縮圖與預覽、`/Volumes` 掛載監看、`ditto` ZIP 壓縮、Finder 顯示／取得資訊 |
| 系統監控與使用時長 | WMI / `axondeck-probe.exe` | 原生 `darwin-probe`（`vm_stat`、`vm.swapusage`、`netstat -ibn`、`ps`、`.app` 應用程式分組、`system_profiler`、`pmset`；各程式的執行緒、記憶體與讀寫量走 `axondeck-probe proc-io`）＋ JXA `NSWorkspace`／`IOHIDSystem` 前景與閒置觀測 |
| 本機 AI (Local SI) | llama.cpp Vulkan / CUDA | **llama.cpp macOS Metal**（Apple Silicon 統一記憶體自動配置 ~75% 作為 Metal GPU 顯存）、原生 `axondeck-probe` Rust 加速（用量掃描、全文搜尋、目錄大小、磁碟樹、狀態列、Claude Hook） |
| 帳號與反代 | Windows Credential Manager | **macOS Keychain** (`/usr/bin/security`) 讀取 Antigravity 與 Claude Code 憑證、macOS Chrome/Edge/Brave Grok Cloudflare 通行證、`sec-ch-ua-platform: "macOS"` |
| 額度條 | `.credentials.json`／Credential Manager | 登入鑰匙圈：Claude Code 的 `Claude Code-credentials`、Antigravity 的 `gemini`／`antigravity`（go-keyring 編碼） |
| 快捷鍵與提示 | `Ctrl`／`Alt` | `⌘`／`⌥`：提示由 `key-hint.js` 自動換寫法；上一頁／下一頁是 `⌘[`／`⌘]`，切分頁仍是 `⌃Tab` |
| 語音輸入與翻譯 | 右 Alt + `Ctrl+V` | Right Option (`⌥`) 全域熱鍵 + `⌘V` 貼上（含 AppleScript 退路）；文字、螢幕翻譯照常，PDF 翻譯只有 Apple Silicon（見下方平台差異） |
| Axon 看畫面與操控 | PrintWindow＋UIA＋SendInput、CreateDesktop 隱藏桌面 | `desktopCapturer`＋輔助使用（AX）＋CGEvent（`native/axondeck-probe/src/desktop/macos/`）；沒有隱藏桌面，改用背景視窗與背景瀏覽器 |
| Axon 喚醒詞 | sherpa-onnx＋WASAPI | sherpa-onnx universal2＋AudioQueue（`axondeck-studio`） |
| 手勢滑鼠、多螢幕扭頭跟隨 | Media Foundation 讀鏡頭＋DirectML、SendInput | AVFoundation 讀鏡頭＋ONNX Runtime 1.17.1（處理器）、CGEvent 送滑鼠（滾動照像素捲）；曝光由系統決定，不能鎖快門 |
| 軟體安裝管理 | WinGet + 登錄檔盤點 | **Homebrew** (`brew` Cask/Formula) + `/Applications/*.app` `Info.plist` 盤點與一鍵安裝／更新／移除 |
| 自動更新 | NSIS + `latest.yml` + 鏡像 | Squirrel.Mac `.zip` + `.dmg` + `latest-mac.yml` + 鏡像加速 |

## 系統權限（首次使用時授權）

1. **輔助使用 (Accessibility)**：語音輸入全域熱鍵（Right Option `⌥`）、跨 App 自動貼上、Axon 操控別的程式、手勢滑鼠。
2. **麥克風 (Microphone)**：語音輸入、錄音轉錄、即時字幕、Axon 即時語音與喚醒詞。
3. **螢幕錄製 (Screen Recording)**：系統音訊即時字幕、Axon 看畫面。
4. **相機 (Camera)**：手勢滑鼠、多螢幕扭頭跟隨（引擎是子程序，權限算在 AxonDeck.app 上；`entitlements.mac.inherit.plist` 也要有 `device.camera`）。
5. **自動化 (Automation)**：Finder 取得資訊、編輯器抬窗與語音貼上退路。

## 驗證（沒有實體 Mac 時）

推 `master`（或 `feat/macos*` 分支）會觸發 `ci-macos.yml`：在 macos-15（arm64）與 macos-15-intel（x64）上 lint、性質測試、打包＋ad-hoc 簽章、`smoke-macos.js`（含 Axon 真的在「文字編輯」打字存檔、下載喚醒詞並辨識一段錄音）、`e2e-macos.js --local-ai`（逐頁截圖、終端機、本機聽寫、Breeze 生成）。截圖用 `gh run download <run-id>` 取回。介面操作（拖放、權限提示、熱鍵手感）仍未在真 Mac 手動走過。

## 在 macOS 本機建置

```bash
npm ci
npm run lint
node scripts/run-tests.js
npm run build:probe:mac        # 編譯原生 Rust axondeck-probe（需要 Rust 工具鏈）
npm run electron:pack:mac      # 僅打 .app 預覽（快速測試）
npm run electron:build:mac     # 打包 .dmg + .zip + latest-mac.yml 並自動驗證
```

## 簽章與公證（Apple Developer）

CI 流程（`.github/workflows/release-macos.yml`）在未設定憑證時會自動以 ad-hoc 方式建置；若要啟用正式 Apple Developer 簽章與公證，在 GitHub Repository Secrets 設定：

- `CSC_LINK`（Base64 編碼的 Developer ID Application `.p12` 憑證）
- `CSC_KEY_PASSWORD`
- `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`

## 平台差異說明

- **Miroxen 本機生圖引擎**：上游目前僅提供 Windows NVIDIA CUDA 發行版；macOS 可於 SI 聊天頁使用雲端生圖模型。
- **硬體風扇 PWM / GPU 超頻**：macOS 不支援 Windows PawnIO／WinRing0／NVAPI；系統監控仍提供完整 CPU／記憶體／網路／處理程序／電池與螢幕資訊。
- **螢幕翻譯、PDF 翻譯**：辨識模型 Unlimited-OCR-2 要打過 patch 的 llama.cpp，由 `.github/workflows/build-ocr-engine.yml` 編疊加包（arm64／x64），放 HF `RX5950XT/Unlimited-OCR-2-GGUF` 的 `llama.cpp-bin/`，裝 llama.cpp 時一起疊上。macOS 15 起擷取不理 content protection，拍的瞬間把取景框透明度設 0。PDF 的版面辨識要 Paddle，它沒有 Intel Mac 版，Intel 只開螢幕翻譯。
- **Breeze-TTS-2**：上游沒有 macOS 版，由 `.github/workflows/build-breeze-macos.yml` 自己編、放 HF `RX5950XT/Breeze-TTS-2-macOS`（`models.js` 釘 revision＋SHA-256）。CI 虛擬 GPU 缺 simdgroup reduction 會讓 Metal 失敗，App 自動改 CPU 重試。
- **自動更新**：沒有 Apple Developer ID 簽章時（目前 ad-hoc），Squirrel.Mac 換不了新版，App 只通知並直接下載 DMG（`updater.js` 的 `isMacManualUpdate`）。設好上面的簽章 secrets 後自動恢復 App 內更新。
