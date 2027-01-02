# AxonDeck — 專案規範與 AI 作業守則

> 規則正文；`CLAUDE.md` 只是入口。現況、架構與待辦見 [tasks/todo.md](./tasks/todo.md)，判斷原則見 [tasks/lessons.md](./tasks/lessons.md)。
> 「地雷」每一條都實際改壞過；細節查 git log。

## 專案

跨平台（Windows／macOS／Linux）Electron AI 工作台，Windows 是主要開發與使用平台。Vanilla JS + Vite（無框架），Electron 43.9.2（內建 Node 24）、腳本用系統 Node 22。
導覽十頁（可拖曳排序，清單以 `scripts/lib/nav-pages.js` 為準）：SI（`chat`）｜Axon（`axon`）｜瀏覽器｜檔案｜語音轉文字｜翻譯｜文字轉語音｜生成圖片影像（`imagegen`）｜系統監控（含推論占用）｜設定（「AI」裡有 Local SI `set-hfmodels`；「裝置」裡有語音輸入 `set-dictation`、收音與鏡頭 `set-studio`：Windows 全功能、Linux 只有麥克風、macOS 沒有；手勢滑鼠 `set-hands`：Linux 限 X11）。各頁內容與入口位置見 tasks/todo.md。

## 指令

```bash
npm run electron:dev     # 開發（vite + electron）
npm run dev:sandbox      # 沙箱實例（%APPDATA%\axondeck-dev），不干擾使用中那份
npm run electron:pack    # 免安裝預覽 → dist/win-unpacked（UI／功能改完必跑；打到磁碟根→驗 asar→同步→清理）
npm run electron:build   # 正式 NSIS（pack-preview --release），只在發版時打
npm run build:probe      # Rust：axondeck-probe.exe＋axondeck-term.exe＋axondeck-shell.exe → resources/probe/（Mac／Linux 用 build:probe:mac，只編 axondeck-probe）
npm run build:studio     # Rust：axondeck-studio.exe＋axondeck_vcam.dll → resources/studio/（降噪、去背、虛擬鏡頭、手勢、扭頭、喚醒詞；實體鏡頭一律走 camera/，三處自動共用）
npm run build:studio:linux  # Linux：只編 axondeck-studio（麥克風、手勢、扭頭、喚醒詞），release-linux.yml 會跑；Mac 用 build:studio:mac
npm run mobile:web       # 手機介面 → mobile/android 的 assets；再到 mobile/android 跑 gradlew assembleDebug／assembleRelease（JDK 17）
npm run build:shell      # 只重編 Rust 殼層 sidecar axondeck-shell.exe → resources/probe/
npm run build:sensors / build:media   # 感測器 sidecar（.NET）／原生媒體 runtime
npm run electron:pack:mac / electron:build:mac       # macOS（只能在 Mac 或 CI 跑）：.app 預覽／DMG＋ZIP
npm run electron:pack:linux / electron:build:linux   # Linux（只能在 Linux 或 CI 跑）：AppImage／＋deb＋rpm
```

`resources/{sensors,probe,media,studio}/` 不進版控；沒建也打得起來，只是對應功能降級（沒有 probe：系統監控、使用時長、語音輸入說話偵測、用量統計、內容搜尋、資料夾大小都不能用，磁碟清單只剩代號，熱鍵退回 uiohook）。舊的 JS／PowerShell／.NET 退路已全刪，別再加回來。打包前關掉 `dist/win-unpacked/AxonDeck.exe`。

### 開預覽給使用者看（唯一正確做法）
- 一律 `node scripts/dev-sandbox.js --packed`（背景執行）：沙箱 `%APPDATA%\axondeck-dev` 複製設定與專案清單，`models`／`hf-models` 以 junction 接回真資料，並關掉 AGY／語音輸入熱鍵／感測器等會影響整機的功能。重新打包前先關掉它（`CommandLine` 含 `axondeck-dev` 的 AxonDeck.exe）。
- 不要直接開 `dist/win-unpacked/AxonDeck.exe`（跟安裝版搶單一實例鎖，會自己關掉），也不要自己帶空的 `--user-data-dir`（拿不到設定，還會重下約 800 MB 執行環境／模型）。

### 發行流程（三平台＋Android 同一個 tag；漏一步舊版就永遠檢查不到更新，而且不報錯）
```bash
# 1) package.json version 升版（不可與既有 tag 重複）＋ README「目前版本」與摘要行
git commit -am "feat: 發行 vX.Y.Z — <一句話>" && git tag vX.Y.Z && git push && git push --tags
# 2) Windows：本機打 NSIS（工作目錄要乾淨、就在 tag 那個 commit）
npm run electron:build
# 3) 建 Release（published 會自動觸發 Mac／Linux 兩支 workflow），再傳 Windows 三個檔
gh release create vX.Y.Z --title "vX.Y.Z" --notes "<這版改了什麼>"   # 不可 --draft／--prerelease
gh release upload vX.Y.Z dist/AxonDeck-Setup-X.Y.Z.exe dist/AxonDeck-Setup-X.Y.Z.exe.blockmap dist/latest.yml
#    Android：編好、確認是正式簽章（不能是 CN=Android Debug，不然之後蓋不過去）再傳
npm run mobile:web && (cd mobile/android && ./gradlew assembleRelease)   # 金鑰走 AXONDECK_KEYSTORE 等環境變數；版號讀 package.json
"$ANDROID_HOME"/build-tools/36.0.0/apksigner.bat verify --print-certs mobile/android/app/build/outputs/apk/release/app-release.apk   # 要看到 CN=AxonDeck
cp mobile/android/app/build/outputs/apk/release/app-release.apk dist/AxonDeck-X.Y.Z-android.apk && gh release upload vX.Y.Z dist/AxonDeck-X.Y.Z-android.apk
# 4) 等兩支 workflow 跑完（Linux 約 5 分、Mac 約 20–30 分）再核對
gh run list --workflow release-macos.yml --limit 1 && gh run list --workflow release-linux.yml --limit 1
gh release view vX.Y.Z --json assets -q '.assets[].name'
```

兩支 workflow 都從 tag 那個 commit 打包、版號要等於 tag，只「附加」到同一個 Release，不建 Release、不動別的平台的檔：
- `release-macos.yml`：arm64（macos-15）＋x64（macos-15-intel）各打自己架構的 DMG／ZIP；`merge-update-info` 把兩份 `latest-mac.yml` 合成一份上傳，再把 `.github/release-downloads.md`（「該下載哪個檔案」說明，`{{VERSION}}` 換成版號）接到發行說明最後面，重跑只會換掉、不會重複。
- `release-linux.yml`：x64（ubuntu-22.04）＋arm64（ubuntu-24.04-arm）各打 AppImage／deb／rpm＋`latest-linux.yml`／`latest-linux-arm64.yml`。細節見 `docs/linux-release.md`。

第 4 步要看到的檔案（共 21 個；有設 Linux 簽章另有 `.asc`）：
- Windows 3：`AxonDeck-Setup-X.Y.Z.exe`＋`.blockmap`、`latest.yml`
- Android 1：`AxonDeck-X.Y.Z-android.apk`
- macOS 9：`AxonDeck-X.Y.Z-{arm64,x64}.{dmg,zip}` 各帶 `.blockmap`、`latest-mac.yml`（arm64、x64 兩架構都要在裡面）
- Linux 8：`AxonDeck-X.Y.Z-linux-{x86_64.AppImage,amd64.deb,x86_64.rpm}`、`…-linux-{arm64.AppImage,arm64.deb,aarch64.rpm}`、`latest-linux.yml`、`latest-linux-arm64.yml`

缺 `.exe` → 下載 404；缺任何 `latest*.yml` → 那個平台「沒有附帶更新資訊」。發版禁止 `--prepackaged`（會少 `app-update.yml`）。
workflow 失敗：修好推上 master 後到 Actions 手動 Run workflow 填同一個 tag 重跑（`--clobber` 覆蓋同名檔）；只有 tag 裡的程式本身有錯才另填 `ref: master`，版號仍要等於 tag。Apple 晶片 runner 滿載時 job 等 15 分鐘會被取消（steps=0），`gh run rerun <id> --failed` 重排即可。改了檔名規則（`artifactName`）要一起改 `.github/release-downloads.md`。

## 作業守則

1. 動手前讀 tasks/todo.md 找模組、讀本檔該模組地雷；追完整條資料流與所有 caller，修根因。
2. 改動最小。非簡單任務先把可勾選計畫寫進 `tasks/todo.md`。
3. 完成前附驗證指令與實際輸出（至少 `npm run lint`）。同一修法失敗兩次就換方法。
4. 測試腳本數量壓到最低：修 bug 先讀程式碼，一次性驗證放暫存區、不新增腳本檔；沒有必要不跑測試。留下的腳本改了程式就跟著改到對得上。一次性排查用完就刪，只有 AGENTS／todo 點名的 `e2e-`／`probe-` 才留。mock 全綠證明不了對面長什麼樣：整合功能另留 `probe-*.js` 打真流量。能靜態擋的（未定義名字、死變數、IPC 對不上）進 `npm run lint`，不另寫測試；不新增「讀原始碼字串比對」的測試（改了名字就壞、不跑程式碼）。
5. 刪功能時一起掃「定義／exports／IPC 白名單／preload／renderer 呼叫點」。
6. Commit：`<type>: <繁中描述>`（feat／fix／refactor／docs／test／chore／perf／ci）；**只在使用者要求時** commit／push。

## 慣例

- kebab-case 檔名、camelCase 變數、UPPER_SNAKE 常數；Renderer ESM、Main／Preload CJS；函數 <50 行、檔案 <800 行。不寫分號，所以行首是 `(` 的那行會接到上一行：型別轉換先存變數。
- 設定走 electron-store IPC，**key 僅 allowlist**；聊天／終端機／工作區／檔案總管／AGY／語音輸入紀錄／用量統計各有獨立 store。`hfToken`、`agyEnabled`、`ocControl` 刻意不進 allowlist。
- 模組 IPC 外殼 `src/main/ipc-invoke.js`（主視窗守衛＋`{ ok, data|error }`），**handler 各模組逐一列舉**。
- 兩窗 `sandbox: true`；CSP 的 `font-src data:`、`worker-src blob:`（Monaco）與 `img/media/connect-src vi-media:` 不可拿掉。
- 不准用 `window.confirm/prompt/alert`，一律 `app-dialog.js` 的 `askConfirm`／`showAlert`；**能不跳就不跳**：打名字用 `inline-edit.js`（`editInline`／`nameNewFolder`）、填幾格用 `inline-form.js`、簡單確認用 `press-twice.js`（按兩下），彈窗只留給救不回來又要列清單、講後果的。
- 從別頁開檔案頁／網址／其他功能頁一律走 app.js 的 `openInFilesPage`／`openUrlInApp`／`switchPage`：每個功能頁是獨立 renderer，直接 import 別頁模組（如 `explorer-page.js`）只改到自己這份，切過去時路徑就丟了。

## 三平台開發

- 一份程式碼、三個平台同版發行。改共用邏輯以「Windows 行為不變」為前提；動到哪個平台的分支就在那個平台驗（見「驗證方式」）。
- 平台判斷走 `src/main/platform/`（`isWindows`／`isDarwin`／`isLinux`、`exeName`、`looksAbsolute`）。**寫三個分支，不要拿 `!isWindows` 一次代表 Mac 跟 Linux**：兩邊常不同（終端機宿主、Keychain vs libsecret、Spotlight vs 資料夾搜尋、Finder vs gvfs）。平台專屬實作放 `*-darwin.js`／`*-linux.js`，進入點懶 require，別的平台不載入。
- 終端機都在獨立宿主裡，App 重開還在：Windows 走 named pipe（Rust 優先），macOS／Linux 走 Unix socket 的 Electron 宿主。Linux 的 socket 放自己的 `terminal-host/`（/tmp 大家共用），AppImage 要把 Electron 本體一起複製出來（掛載點隨 App 關閉消失），`HOST_FILES` 多 `linux-containers.js`、`root-linux.js`。`host-runtime.js` 的 `HOST_FILES` 會被複製進宿主執行環境：這幾支**載入時不准 require 清單外的模組**（含 `../platform`），要用就懶載入或寫在地常數（Mac CI 的終端機測試會擋）。
- Renderer 判斷路徑用 `explorer-dnd.js` 的 `IS_POSIX`／`PATH_SEP`，main 用 `platform.looksAbsolute`；新寫的路徑檢查別只認 `C:\`。
- 功能可用性改了（某平台開放或關掉）要同步 README「平台支援」表。目前不開放：macOS 的生圖（Miroxen 只有 CUDA）、Intel Mac 的 PDF 翻譯（Paddle 沒有這個版本）、超頻、收音與鏡頭（虛擬鏡頭要付費簽章的系統延伸、虛擬麥克風要音訊驅動）；Linux arm64 的 PDF 翻譯（Paddle 3.3.1 會當掉，等下一版）；Linux 的虛擬鏡頭（v4l2loopback 要 root 裝核心模組，Secure Boot 還要簽）。
- 蓋在畫面上的提示視窗（亮邊、膠囊、懸浮視窗、框選）三平台不同，共用做法在 `axon/capture.js`：只有 Windows 的內容保護擋得住截圖，Mac／Linux 拍之前要 `hideForCapture`；X11 顯示或移動視窗後會晚幾十毫秒把 `setIgnoreMouseEvents(true)` 悄悄重設（沒有事件），全螢幕那種要補設（`screen-glow.js` 的 `keepClickThrough`），有按鈕的改用 `setShape` 剪成只剩那塊；Wayland 不能穿透、不能定位、不能送滑鼠鍵盤。
- `axondeck-probe` 的 `cua`／`ui-elements`：Windows 在 `src/cua*.rs`，Mac／Linux 在 `src/desktop/{macos,linux}/`，一行一個 JSON 的格式三邊要一樣；改動作或欄位要三邊一起改。macOS 沒有隱藏桌面（`axon/scope.js` 的 `HAS_HIDDEN_DESKTOP`），工具說明也要跟著平台走。手勢滑鼠的 `pointer` 跟它共用 `desktop/`：指令與「讓給真滑鼠」的規則在 `pointer.rs`／`desktop/real.rs`，平台檔只管送訊號與盯滑鼠。隱藏桌面啟動的程式都放進同一個 Job，關桌面才收得乾淨；前景動作執行中狀態膠囊要讓滑鼠穿透，背景網頁跑程式走 `mainFrame.executeJavaScript`（`webContents` 版會等整頁載完）。Axon 做事途中講的語音要等回合結束才寫進紀錄，否則會插在工具呼叫與結果中間，供應商退件。
- 讀鏡頭在 `axondeck-studio/src/camera/`：Windows MF、macOS AVFoundation、Linux V4L2，開鏡頭一律走 `hub`／`lens`，不要另外自己開（會搶鏡頭）。macOS 系統本來就准好幾支程式一起用，所以沒有共享記憶體，也不能調曝光。macOS 的 ONNX Runtime 停在 1.17.1，新模型要先確認載得動。
- 更新：Windows NSIS 自動；Linux AppImage 與有 pkexec 的 deb／rpm 自動，其餘手動；macOS 沒有 Apple Developer ID 簽章（目前 ad-hoc）一律手動下載 DMG（`updater.js` 的 `isMacManualUpdate`，Squirrel.Mac 換不了 ad-hoc 版）。
- 檔名含 `linux` 的測試只在 Linux 跑得過，`run-tests.js` 在別的平台自動跳過：要在這台驗就用 WSL（`wsl.exe -e bash -lc "cd /mnt/d/... && node scripts/test-x.js"`）或 `ci-linux` 驗；Mac 打包版只能靠 `ci-macos`（這台沒有 Mac）。

## 地雷

> 沒標平台的條目多半是 Windows 實作細節；Mac／Linux 專屬的坑寫在上面「三平台開發」與 `docs/`。

### 安全與檔案系統（跨模組）
- 遞迴刪除一律 `safe-rm.js` 的 `removeTreeSync`（腳本用 `test-temp.js`）：Node 24 的 `rmSync({recursive})` 會穿過 junction 刪掉對面真資料。守門 `test-temp-hygiene.js`。
- 「這個路徑在不在那個資料夾裡」一律 `src/main/path-inside.js`，不准自己比開頭字串（磁碟根、大小寫、`..`、`foo` 與 `foobar` 各錯過一次）；Linux 捷徑的 `Exec` 一律 `src/main/desktop-exec.js` 寫與讀，不准自己拼引號。
- 碰使用者任意路徑用 `raw-fs.js`（＝`original-fs`）：Electron `fs` 碰過 `.asar` 就鎖到關 App。App 自己的資源不要用它讀。
- 雲端錯誤只記狀態摘要；上游 body／token／`error.message` 不進 console／IPC／UI。代理只透傳 429，其餘 502。回歸 `test-network.js`。
- 不收 renderer 給的網址（上游位址由 main 從 store 取）；圖片只收 `data:` URI（防 SSRF）。外部 CLI 憑證只讀不寫，例外只有：Claude 的 `~/.claude/.credentials.json`（續期、切帳號）與 `~/.claude.json` 的 `oauthAccount`（只在切帳號時換這一欄）；Codex 的 `~/.codex/auth.json` 在閘道續期後寫回 tokens（refresh token 用一次就作廢，不寫回 CLI 會被登出；寫前重讀，CLI 已換過就不蓋）；使用者自己匯入備份時，把整份 CLI 登入換上（下面「匯出與匯入」）。
- 工作區檔案只走 `workspace/files.js` 的 `resolveIn`（`{ projectId, relPath }`＋分隔符比對＋兩邊 `realpathSync.native`）；整機檔案走 `explorer/paths.js` 的 `resolveAbs`。
- git 一律 `spawn(..., { shell: false })`＋陣列參數＋`GIT_TERMINAL_PROMPT=0`；stderr 不透傳（含遠端 URL／token）。
- 主程序不准對可能是網路路徑的東西做同步 I/O（NAS 睡著 → AppHang）；一律 `fs.promises`＋逾時（`drives.js` 的 `withTimeout`）。
- 從 asar 複製檔案用 `writeFileSync(to, readFileSync(from))`：`fs.cpSync` 讀不了 asar、`copyFileSync` 會在 `%TEMP%` 留中繼檔。外部程序執行不了 asar 內檔案，要 `asarUnpack`＋`app.asar.unpacked`。
- 系統工具指名 `%SystemRoot%\System32`（PATH 上的 MSYS `whoami`／`icacls` 會被抓到）。改 PATH 要就地改原鍵名並把大小寫不同的同名鍵收成一個。

### 打包／建置
- `vite.config.js` 的 `build.target` 必須是 `esnext`：預設值會降級 `||=`，esbuild 壓縮時刪掉 xterm `requestMode` 的變數宣告，CLI 送 DECRQM（`CSI ? Ps $ p`）就丟例外、那格終端機永久空白。只有打包版會壞，`electron:dev` 看不出來。
- `new URL(..., import.meta.url)` 不可帶變數：Vite 會改成 undefined，正式版才打不開（指到套件資料夾則會變成它的主檔，只指到 `node_modules/` 再自己接）。`src/renderer/pages/*.html` 不經過 Vite，用到的腳本不准 `import` 樣式或套件名稱，樣式用 `<link>`。兩條都由 `test-wiring.js` 守。
- 保留 `asar.smartUnpack: false`；`asarUnpack` 含 `.ps1`、`uiohook-napi`、`@lydell/node-pty*`。新增產物資料夾要排除（漏排 `native/` 曾讓打包失敗）。
- asar 被別的程式抓著（Orca 連 `%TEMP%` 都監看）或打包中動到被打包的檔案（含把 log 導進專案）→ asar 安靜錯位、exit 0。`electron:pack` 已處理（打到磁碟根、逐檔比對）；不要手動 `--config.directories.output`。
- `electron:pack` 中途失敗會留下壞 `dist/win-unpacked`：整個刪掉重打。worktree 打包要實體 `node_modules`（junction 會漏 node-pty 原生檔）。
- NSIS warning 會被當錯誤（`installer.nsh` 安裝／解除安裝各編譯一次，只在 `customInstall` 用的 `Var` 會報 6001）；別把 `tail` 的 exit code 當建置成功。
- 更新：`disableDifferentialDownload` 必須開（GitHub 逐段序列下載慢 36 倍）；`nsis.artifactName` 不能改回預設；`.exe` 走 `update-mirrors.js` 鏡像、`latest.yml` 只從 GitHub 讀；剛發版代理快取是空的會卡在每秒幾 KB，所以下載中也盯速度（低於 256KB/s 就換下一條，最後官方不設限）。回歸 `test-network.js`（安裝時機）、`test-release.js`（鏡像與更新清單）。
- 手動「重新啟動並安裝」不可改回 `/S`（兩三分鐘沒畫面，使用者重開機會把 App 弄沒）；結束 App 時的 `installOnQuit` 保留靜默；Windows 關機／登出不開安裝程式。`installOnQuit()` 要在 `app.exit(0)` 前一行。安裝完開回 App 的 `StartApp` 開 `$appExe`，不可改回 `$launchLink`（剛重寫的捷徑檔案總管會找不到，App 沒開回來）。`installer.nsh` 的 `customHeader` 拿掉 `allowToChangeInstallationDirectory` 是故意的：讓直接執行安裝檔也保留捷徑（刪掉再建會讓 Windows 開始功能表漏收、App 消失）。
- `app.setAppUserModelId('com.voiceink.app')` 要在搶鎖前；改 AUMID 會讓開機自啟動值變孤兒（`migrateLoginItemName`）。更新後捷徑變白紙由 `installer.nsh` 的 `customInstall` 重寫。
- v1.40 由 VoiceInk 改名 AxonDeck。刻意留舊名（改了升級會斷）：`com.voiceink.app`（NSIS 解除安裝 GUID、捷徑 AUMID、開機自啟動值名）、userData 已有 `%APPDATA%\voiceink` 就沿用（設定裡存絕對路徑）、媒體 ProgID `VoiceInk.Media.*`（UserChoice 雜湊綁 ProgID）。GitHub repo 已改名 AxonDeck，舊網址（含舊版 App 的 `releases.atom`／`latest.yml`）靠 GitHub 自動轉址——**永遠不要再建名為 VoiceInk 的 repo**，否則轉址失效、舊版收不到更新。其餘舊名殘留由各模組啟動時清掉（Claude hooks、更新快取、工作列釘選、感測器排程、媒體登錄檔）。

### 啟動與常駐
- GPU 可重建圖片快取預設 64 MiB，保留明確啟動覆寫；不是總 VRAM 上限。不要用限制 tile／WebGL／模型容量或關閉硬體加速來代替。快取減少可能增加圖片重新解碼，驗收須分開合成對照與重開後數字。
- 藏起來的功能頁滿 1 分鐘由 `page-windows.js` 的 `releaseFrame` 換成空白畫面放掉 VRAM（每頁 30–60 MB），切回先 `wake` 墊在底下畫好才換上。空白只能用 body 的 opacity（`visibility` 會讓輸入框失焦）；`capturePage` 一定要先掛回視窗，沒掛著永遠不會完成。改尺寸、模擬記憶體壓力實測都放不掉。
- `whenReady` 立刻建窗不 await store；重模組第一次用到才 require。不可關 `setBackgroundThrottling`（`document.hidden` 會恆 false）。
- 常駐三件套：`requestSingleInstanceLock()`；沒搶到用 `app.quit()`；`whenReady` 也 `if (!hasInstanceLock) return`。`--terminal-admin-host=` 要攔在搶鎖前。
- `before-quit`：`workspace:flushDrafts` 排在終端機 `disconnect()` 前；`agy.shutdown()` 不是 `stop()`；風扇交還排在 `sensors.stop()` 前。

### 生成圖片影像（Miroxen）
- 引擎不 pin 版本：`miroxen/runtime.js` 跟 `RX5950XT/Miroxen` 的 latest release，資產名固定 `miroxen-win-x64.zip`／`miroxen-deps-win-x64.zip`，以 API 的 `digest` 驗；deps digest 沒變不重下。Miroxen 改版要在那邊跑 `release.bat <版本>`，App 才看得到。服務只聽 127.0.0.1 隨機埠＋隨機 API key（iframe 網址 hash 帶進去）。
- 模型共用 `models/miroxen/`（registry 的 `dir`）：刪一顆只刪沒被其他已下載模型用到的檔案，**不准對它 `removeTreeSync`**（開發機那個資料夾是接到 Miroxen repo 的 junction）。更新引擎、刪引擎或模型前先 `stop()`（執行中的 exe 蓋不掉）。引擎只在啟動時盤點模型，模型組合變了且佇列是空的才重開。

### AI 頁：聊天與網頁版 AI
- model 與訊息歷史所有權在 main；模型要對「目前這組供應商」驗證。`chat.send` 的 inflight 佔位（每對話一格的 Map）要跟守衛同一同步區塊；`chat:abort` 一定帶 reqId。renderer 串流照 conversationId 分開。
- 取樣參數只送 temperature／top_p／max_tokens／stop 且沒勾不送；思考強度 `chatThinking` 是檔位字串（舊布林 true→medium），「自動」完全不帶欄位、「關閉」送 `none`（本機改 `chat_template_kwargs.enable_thinking=false`），生圖模型不帶；生圖模型先走 chat/completions，回 400／404／405／422 才退 `/images/generations`（OpenRouter 只吐圖的模型只收這條，`chat-imagegen.js`）；串流用首 token 60s＋閒置 120s 雙計時器，中斷仍存已收內容。
- 重新生成在上游成功前不得 `dropTrailingAssistant`；`chats.json` 讀改寫走 `withStore`；側欄順序＝陣列順序；`chatProviders` sanitize 遇壞網址保留該筆只清 `apiUrl`；`__local` 要過濾掉。`markdown.js` 零 innerHTML，`INLINE_SRC` 每次 `new RegExp`。
- 網頁版 AI：網址只收該站網域、擋登入／OAuth／授權碼（`ai-web.js` 的 `safeUrl`）。UA 偽裝成 Chrome 給 Google 登入用。**Grok 的 Cloudflare 擋 Electron（怎麼換 UA、點勾選框都無限重來）**：`grok-clearance.js` 碰到 `cf-mitigated: challenge` 就開系統 Edge／Chrome 過驗證，把 `cf_clearance` 連同它的 UA 帶回 `persist:ai-grok`（通行證綁 UA）。除錯埠必須給固定號碼，用 `0` 一律不放行。其他分區被 Cloudflare 擋的分頁由 `installChallengeFallback` 改回 Electron 識別（換 Chrome 版號、標頭順序、拿掉 shim 都實測無效）；同一個 session 的 `onHeadersReceived` 只能掛一個，Grok 分區不要再掛它。

### Axon（`src/main/axon/`）
- 代理核心是 Pi SDK，跑在獨立的 `utilityProcess`（`host.mjs`），不要 require 進主程序。只打包它的 `dist/bundle`＋photon 的 wasm；升版後要確認 `package.json` 的 `files` 還挑得到（`pack-preview.js` 會擋）。
- Pi 自己**不會先問就動手**：所有工具都要經過 `host.mjs` 的 `createGate`＋`guard.js`。加新工具或新的 MCP 接法時，先想它能不能刪除／寄出／付款／輸入密碼，能就要在 `guard.js` 認得出來。
- MCP 名稱 Pi 只收英數、`_`、`-`，所以註冊用 `<英數>_<序號>`，畫面與提示詞仍用原名。
- 對話自動整理的門檻與格式在 `digest.js`；升 Pi 後要確認 `session_before_compact` 還會被叫到（沒叫到會默默退回內建格式，「日常」多件事會混在一起）。
- 回答裡的圖：`axon-visual.js` 切碼塊、`visual.js` 給沙箱框（協定 `axon-visual`，CSP 只在這裡）、`src/renderer/visual/` 是框裡的程式。`frame.js`／`chart.js` 會塞進行內 script，不能出現 HTML 註解開頭或 script 收尾標籤；iframe 放進頁面後不可搬動或重建（會整個重載）；iframe 不要設 `color-scheme`（深色主題會墊黑底）。CSP 管不到 WebRTC，靠 `frame.js` 開頭拿掉入口，加新的 DOM 能力時要重試外洩；mermaid 的 srcdoc 也要帶 CSP（圖片節點會連外）；連結與 `data-ask` 只認使用者真的點在框裡。樣式、`<x-chart>`、`<x-marks>` 改了要同步 `persona.js`。
- 圖庫（`gallery.js`）：每段對話的圖在 `threads/<id>/images/pN.*`＋`pN.json`，模型只寫圖名；**不准載入模型寫的外部圖片網址**（會被惡意網頁拿來把資料帶出去），出處與「AI 生成」由程式標。網路來的圖解碼前先用 `sizeOf` 擋超大尺寸；下載只走 `image-search.js`（每次轉址都重查位址、擋內網），搜尋服務回的錯誤文字不可轉給模型（實測夾帶叫 AI 停下的字）。
- 圈螢幕：位置一律來自 `axondeck-probe ui-elements`（系統無障礙資料）或 `screen` 的 `find`，存在 `pN.json` 的 `items`，模型只給編號；不要改回讓模型直接寫座標（命中 95.7% → 56%）。`ui-elements` 只能非同步呼叫：看自己的視窗時同步等會卡到逾時。
- Computer Use 慢在「來回次數」，不在滑鼠：每多問一次模型要 2～5 秒。操作完一律順手帶回畫面＋按鈕編號（`cua.js` 的 `observeAfter` 預設開），載入由 `cua_look.rs`（前景）／`waitCalm`（背景瀏覽器）邊等邊看，不要改回固定秒數，也不要讓模型自己送 `wait`。前景的 `look` 只有 Windows；Mac／Linux 用 `capture.js` 的 `waitStill` 等畫面停下來，再問探針的 `page`（網頁空的、還在忙、有轉圈圈就繼續等），用 `front` 跟到新視窗。
- 步驟可以用 `target`（畫面上的字）代替編號，一次寫好幾頁（`target.js` 找字、`cua-steps.js` 排步驟，網頁／背景視窗／隱藏桌面／前景共用；手機是 `StepRunner.kt`）：好幾個符合就不猜，找不到停在那一步並交回畫面（`stopped`），不算失敗。連按同一個字要先確認換頁了，只比「有哪些東西」，不能比焦點或位置（按一下就會變，會在同一頁按兩次）；網頁用字找的編號另外記（`AIM_ID`），不能蓋掉模型手上那份。
- 操作電腦、手機的舊截圖送出前只留最近 4～7 張（`old-shots.js`），四張一批拿掉；不要改成每步拿一張，供應商的快取會一直失效。
- 思考強度（`pace.js`，主代理與子代理共用）：平常一律用使用者設的；操作電腦、手機的一般步驟降到 `low`，失敗、畫面沒變或繞回同一畫面做同一件事時，那一步至少 `high` 並在工具結果前面加提醒。「重複」要連畫面一起比，只比動作會把一頁頁按「下一步」誤判成繞圈；沒附圖時比元件清單，所以 `SCAN_SCRIPT` 要寫得出勾選與游標在哪。有哪幾檔用模型名稱查 Pi 的 OpenRouter 型錄（`efforts.js` 的 `sameModel`），不看是哪家供應商；對方因為強度退件時 `host.mjs` 的 `dropEffort` 改成不送並自動重來。
- 使用者一碰真的滑鼠或鍵盤，前景操控就要停，而且同一輪不准再動（`cua.js` 的 `halted`，使用者再開口才由 `allow` 解開）；三平台一起維護。單獨的 Ctrl／Alt／Shift、F13 以後、媒體鍵不算插手（說話熱鍵會用到），自己送的訊號要濾掉。背景操作碰到使用者正在用的視窗回 `USER_BUSY`；用指令送滑鼠鍵盤由 `guard.js` 的 `sendsInput` 擋下，因為停不下來。
- 子代理還在做時主代理不算收工，做完由 `host.mjs` 的 `gather()` 交回成果。語音核准只認 `guard.js` 的 `readConsent()`，不要改回只比開頭（「好像怪怪的」會變成同意）。
- 即時語音只當「使用者 ↔ 背景助手」的橋（提示詞與三個工具在 `voice-session.js`）：除了閒聊，每一句都用 `ask_agent` 傳過去；是新的事、補充還是回答提問由 `voice-desk.js` 分，不要拆回好幾個工具讓模型選。**不可以再給它「看一眼畫面自己答」或查網路的工具**：兩邊會各答一次，而且它常認錯。跟畫面有關的，交辦當下就拍好附上。它還是自己答時由 `voice-handoff.js` 替它交辦（只靠提示詞擋不住）。
- 要語音端開口的話（答案、提問、提醒）一律走 `voice-live.js` 的 `say()` 排隊，等雙方講完才送，直接送會把講到一半的話切掉。背景助手的答案已經寫在對話裡，語音唸的那次標 `offRecord`，不再記一則。
- Axon 工具盡量少：同一類收成一個、用 `action`／`do` 分（`tools.js`、`computer-tool.js`、`app-tool.js`、`image-tools.js`、`subagents.mjs`），新功能先想能不能加進現有的。工具改名要同步 `tool-history.js`（舊紀錄送模型前換成新名）與 `axon-view.js` 的 `MERGED`（畫面標籤）。
- `gemini-4-live` 約一半的連線剛接上就被上游踢掉（1007，跟我們送什麼無關），所以 `voice-dial.js` 同時撥 3 條、先好的先用。OpenRouter 每把金鑰每分鐘最多撥 20 次，不可拿掉計數；麥克風與撥號同時開始，接通前的聲音由 `voice-live.js` 留著補送，不可改回「先接通再開麥克風」。
- 收音與播放的共用版是 `voice-io.js`（Axon 頁、手機）；懸浮視窗是單檔頁面，自己有一份，改一邊要看另一邊。
- 記憶是 `文件\Axon\記憶.md`，使用者會自己改：讀取失敗要報錯，不可以當成空的再寫回去。測試一律給假的 `documentsPath`。
- 排程（`schedule.js`）先存「下一次」再動手，不要倒過來（中途被關會重做）；`axon.json` 有排程時開機 15 秒後才載 Axon。
- 讀文件的 pdf.js 跑在 `utilityProcess`（`pdf-text.js`），缺的瀏覽器物件用空殼補、檔案自己讀；升 pdfjs-dist 後要在打包版裡讀一次文字 PDF 與掃描 PDF。
- `screen`／`watch_screen` 選視窗靠 `axondeck-probe front-windows`（最近用過的排前面）；`desktopCapturer` 的順序不是，單獨用會拍到釘在最上層的小工具。

### Telegram（Web A）
- 開著的 Web A 被外部改 hash（`loadURL` 只差 hash、`location.hash`）一律立刻彈回聊天列表（真實頁面實測）；帶回聊天室要先導到 about:blank 再整頁載。mock 測不出來，fixture 要模擬彈回。
- 不可用 CDP `Memory.forciblyPurgeJavaScriptMemory`：Web A 約 30 秒後兩格都當掉。`simulatePressureNotification` 不當但只省約 14%。
- Web A 失焦就當背景（新訊息不捲到底、不標已讀，全部失焦還回報離線）；webview 的焦點常不在格子裡，所以看得到且 App 在前景時由 `KEEP_FOREGROUND` 補回 focus，別拿掉。
- 量真實 Web A 用 `Partitions/telegram` 複製到暫存（排除 LOCK、Cache、Service Worker），不開使用者的聊天室（開了可能標已讀），用完刪副本。副本跟開著的 App 共用登入，更新只送到最後活躍的連線：量訊息延遲不準，還可能讓 App 晚收訊息。視窗要在螢幕上且有焦點、副本含快取；螢幕外沒焦點加上排除快取時，載入後會被彈回列表，結果不能當真。

### 專案工作區
- 三份清單要對齊：`ipc.js` 用到的 `service.X`、`main.js` 逐一列舉白名單、preload。`npm run lint` 的 `scripts/lint-ipc.js` 擋這三條（全模組，不只工作區）；`module.exports` 列未定義名字由 ESLint `no-undef` 擋（＝載入期 ReferenceError，其他測試抓不到）；頻道有人接、通知有人發由 `test-wiring.js` 守。
- 存檔帶開檔 mtime（`STALE` 提示條，草稿不動）；同檔寫入排隊；草稿上限 4MB、讀寫上限 50MB；存檔後重讀現在內容。
- 開分頁每次 await 後核對 `projectSwitch` 並重新 `findTab`；改名／搬檔要 `retargetTabs`；切專案要 `disposeModelsExcept`。
- 大檔：Monaco 停手 300ms 才 `getValue()`、`stash()` 先 `flushChange()`；`showTab` 用 `modelText` 比對不 `getValue()`。Monaco 只能走 AMD `min/vs`。
- 媒體不讀內容不轉 base64：走 `vi-media://<token>/` 協定（自解 Range）；`registerSchemesAsPrivileged` 在 ready 前；Electron 沒 PDF 檢視器，用 pdf.js。
- Electron 自訂協定不檢查 Access-Control-Allow-Origin、也不送 Origin／`Sec-Fetch-*`：開了 `corsEnabled` 的 `vi-media` 上，opaque origin 的 iframe 照樣 fetch 得到旁邊檔案、crossOrigin 圖片讀得到像素（CSP `connect-src` 也擋不了後者）。不信任的 HTML（獨立編輯器開的任意檔案）只能走不開 CORS 的 `vi-preview`，回歸 `probe-editor-formats.js` [D]。
- `git status --porcelain=v2 -b -z`（欄位依位置）；`git log` 用 `%x1f` 不混 `-z`；跟分支比要比 `merge-base`；`--numstat` 配 `--no-renames`。暫存區／變更的行數分開算（`--cached` vs `diff`）。
- 內建瀏覽器：`webviewTag` 只開主視窗、guest 不掛 preload；每分頁一顆 webview，換專案停放不拆；要自寫 `webview[hidden] { display: none }`。新分頁是擴充功能的頁面，沒裝好前不給 `src`（先放 about:blank 會白屏又留在上一頁紀錄），由 `browser-guest-src.js` 顯示起始畫面、裝好再換。
- 快捷鍵提示一律寫 Windows 寫法（`Ctrl+T`、`右 Alt`），JS 字串包 `keyHint()`，Mac 自動換 ⌘⌥⇧（`key-hint.js`）；瀏覽器快捷鍵只改 `shared/browser-keys.mjs`；用法用 `.keycap` 畫，不寫長句。
- 介面少寫說明：標題講得清楚就不加副標；缺東西給一句話＋直達按鈕；費用、隱私、授權、不可逆的提醒不能省。圖示按鈕用 `data-ic`／`setIcon()`（要有 `title` 與 `aria-label`），不用 emoji 或箭頭字元。
- 文字層級照 `themes.css` 的 `--title-lg`（一頁）／`--title-md`（一張卡、一個面板）／`--title-sm`（卡裡的一組），一律 700；項目名稱 14px／500、欄位名稱 13px／500 次要色、清單分組 12px／600 灰。中文字體只有細跟粗，600 看起來就是粗體，不要拿它當「有點重要」用。
- Electron 43 對 `chrome-extension://` 的 OPFS（`navigator.storage.getDirectory`）一律回 SecurityError（頁面與 service worker 都是）：ScriptCat 1.5 靠它才裝得了腳本。`preload/crx-opfs.js` 原生被擋才改用 IndexedDB 頂上，別拿掉（回歸 `e2e-browser-extensions.js`）。
- 從清單移除專案要把資料夾放手：終端機先問再關（`removeProject`）、監看收掉；專案早就不在的終端機開 App 時由 `closeOrphans` 收。Windows 上只要底下任何一層有監看或工作目錄，上層就搬不走（回收筒＝搬移），丟之前先 `explorer/watch.js` 的 `release`。
- 刪除失敗一律走 `delete-reason.js`（Windows 靠 `axondeck-probe who-locks` 點名誰抓著，Restart Manager 不收資料夾），不要再回「刪不掉」三個字；renderer 用 `deleteOrExplain` 彈窗顯示。
- 工作樹總覽（`worktree-overview.js`）：撞檔要**兩兩**用彼此的 `merge-base` 比，不可以都跟主分支比（從功能分支開出來的樹會全部誤報）；「落後」比的是主工作樹目前的提交。別棵樹不在監看範圍，只在那一段露出來時每 10 秒重問。
- 外部拖入一律複製不搬移，先量再複製、超上限整批拒絕；`dragover` 要放行外部檔案。搜尋四個上限（200 命中／8000 檔／1MB／15 秒）缺一不可；git 專案先看 `git.projectFiles`，不可只照資料夾順序走（Rust `target/` 會吃光 8000 個名額，`src` 搜不到）。
- 資料夾監看一次只看一個專案；`.git` 底下的變動只當「Git 狀態變了」；事件要合併；監看不起來改成定時重讀（畫面上沒有重新整理鈕）；自動重讀時沒變的清單不重畫，免得洗掉展開與「確定？」。
- AI 記錄要掃 `CLAUDE_CONFIG_DIR`／`CODEX_HOME` 與其他工作台 home，照 `agent + id` 去重；「讀過」「改過」分開。恢復指令是 main 固定表，session id 卡 `^[A-Za-z0-9_-]{6,64}$`。空白對話只在側欄清單過濾（`titledOnly`），不可套到 `agent-resume.js`（剛開還沒講話的分頁會綁不到對話）；SQL 的 LIMIT 前就要濾，否則空白對話佔滿名額。

### 檔案總管
- 整機搜尋不准自己 walk，只代跑 `<userData>/uffs/` 的 UFFS（checksum 缺就失敗）；CDP／沙箱的 `uffsAuto` 關掉。
- 刪／改名／搬移擋磁碟根、`%SystemRoot%`、家目錄本身（`assertMutable`）；預設丟資源回收筒；撞名產 `name (2).ext`；回收筒強制釘選。「開資料夾」一律走 App 檔案頁（`openInFilesPage`），不叫 `shell.showItemInFolder`。
- ZIP／手機（MTP）是虛擬路徑（`zip-ops.js`／`mtp.js`，`index.js` 每入口先問）；ZIP 唯讀、擋 zip-slip；MTP 只能永久刪除、全走殼層 sidecar。
- 殼層 sidecar 主執行緒要跑訊息迴圈；pidl 用 `LPArray`；IContextMenu3 不做事退回 v2；縮圖用 `IShellItemImageFactory`（測試要斷言縮圖≠類型圖示）。
- 列目錄先排序再截斷（`MAX_STAT` 10000）；點開頭在 Windows 不等於隱藏，不准加回 `startsWith('.')`。
- 點一下就重畫的清單不能靠容器上的 `dblclick`（舊列被換掉，事件傳不到容器）：在 click 裡認 `event.detail === 2`。回歸要用真滑鼠（`Input.dispatchMouseEvent`），合成的 dblclick 永遠綠。
- 虛擬清單：`paintList()` 前先記 `scrollTop`（一般清單／方格也要擺回）；同資料夾重讀（監看、操作後）帶 `keepScroll`，否則檔案一直變大（WinRAR 壓縮中）會不停跳回頂端（`probe-explorer-watch-scroll-cdp.js`）；框選與就地改名期間不准重畫；捲到已載入頁也要重畫；稀疏陣列先 `.filter(Boolean)`。
- 拖到別的程式只有 `webContents.startDrag`（跟 HTML5 DnD 不能並存，CDP 不可呼叫它）；`dropEffect` 一律 `setDropEffect`。
- 判斷「有沒有程式接手」不能只查 `open` 指令：`.lnk` 靠殼層、`.iso` 預設動詞是掛載、`.sln` 走 DDE，只查 open 會誤攔 500 多種（`Thumbnails.AssociationOf` 寧可判成有）。mpv 是 GUI 程式，PowerShell `&` 不會等它，量時間要用 node；要帶 `--cover-art-auto=no`（否則同資料夾的 cover.jpg 會被當封面）與 `--image-display-duration=0`（否則封面停 5 秒）。
- Ctrl+滾輪要 `{ passive: false }`；縮圖快取鍵帶尺寸；影片縮圖抓完要放掉 `<video>`（不然檔案被鎖）；插拔裝置靠 `hookWindowMessage(0x0219)`，不輪詢。
- Windows 檔案總管縮圖（`native/axondeck-thumbs`，`build:media` 編、`axondeck-media.exe --register` 登記）：掛在 ProgID 的 ShellEx 會**蓋過**系統原本的縮圖器（jpg、mp4、mp3 封面），所以先照 `.ext`→`SFA\.ext`→`SFA\<PerceivedType>` 找原本那個交給它；DLL 直接載進 explorer.exe（DisableProcessIsolation），會被鎖住，登記的是 `%LOCALAPPDATA%\AxonDeck Media\thumbs\` 帶雜湊檔名的拷貝，不能指回安裝目錄（更新覆蓋不了）。DLL 裡任何崩潰＝檔案總管崩潰：panic 要 catch_unwind、GDI 不能傳空字串（`DrawTextW` 長度 0 照樣讀懸空指標）。改了登記內容要升 `media-player.js` 的兩個關聯 marker。ProgID 的 DefaultIcon 是 `resources/media/icons/<類別>.ico`（`axondeck-media --make-icons` 產生），沒建出來才退回 App logo；新增關聯類別要在 `icons.rs` 的 `KINDS` 補一個。

### 終端機
- PTY 在 App 外的獨立宿主（優先 Rust `axondeck-term.exe`，退路 Electron 版）；**改終端機行為要兩邊一起改**（`host.rs`↔`host.js` 逐條對應）。`before-quit` 只 `disconnect()`。
- 宿主活得比 App 久：auth 回報 `runtime`，跟 `runtimeName()` 對不上就是舊宿主（要重開才生效）。環境不沿用宿主繼承的：Rust 用 `CreateEnvironmentBlock`；濾掉 `CLAUDECODE`／`CLAUDE_CODE_*`；從 Claude Code 裡開 App 驗收也要先拿掉它們。
- 狀態＝宿主結束 → CLI 自己報的（`terminal/agent-status.js`，`sure`）→ Claude hook → 畫面 → 靜默（`term-agent.js` 的 `mergeState`）；hook 說 idle 最弱。自己報的來源：Claude 看 `~/.claude/sessions/<pid>.json`（`claude-sessions.js`），Codex／OpenCode／agy 看 OSC 7501（`program-status.js`；agy 要宿主給 `AGY_CLI_OSC7501=on`，因為 ConPTY 搶答 DA），Grok 看 `events.jsonl`。沒開 pane、App 重開都要準，所以在 main 算，不要搬回畫面猜。側欄與分頁共用 `displayed()`。macOS／Linux 的 shell 沒有離開碼，AI 關掉靠「shell 底下沒程序」判斷（`identifySessions` 的 `onBare`）。hook exe 的 stdout 一個字都不能寫；`--user-data-dir` 時不寫真的 `~/.claude/settings.json`。畫面規則照 `scripts/fixtures/term-agent/` 真實畫面校正。
- 系統通知跟狀態分開（`term-alerts.js`）：人送出一次最多一則「完成了」、同一題只講一次「等你回答」、穩定 2 秒才跳。別改回「狀態一變就跳」：背景工作叫醒、`/loop`、CLI 重畫都會讓狀態來回。Claude 的 Stop 帶 `background_tasks`：子代理／workflow 還在＝仍算運行中，指令還在＝先壓著（`holding`；上次 Stop 就在的當開發伺服器、不壓）。agy 沒有 hook，看畫面點字轉圈（規則只給 `preset: 'agy'`）。
- 忙碌判定 OSC 133（帶 history id 比大小）＋靜默雙軌；無標記的 cmd 不套「送出後一直算運行中」。
- 輸入法：組字期間用 CSS 變數＋`!important` 釘錨點（`term-ime.js`），不要改回每幀 JS 擺位；textarea 用透明色藏不用 `opacity: 0`；`.term-host` 用 `overflow: clip`。
- 用 WebGL renderer（DOM 版游標會亂閃）；`onContextLoss` 要 dispose 重掛；字寬表用 `term-width.js` 的 `CONPTY_UNICODE`（跟 ConPTY 實測一致：零寬字它算 1 格、新 emoji 算 2 格；換回 Unicode 11 會整片錯列、疊出重複的行；Windows 改了 conhost 要重量）；`.xterm-viewport` 要 `background-color: transparent` 與 `scrollbar-width: none`。
- 不要攔截 CLI 滑鼠模式（`term-mouse.js` 只把 Ctrl+滾輪留給字級）；Shift+拖曳仍是本地選取；必須給 `linkHandler`（OSC 8）。
- 剪貼簿一律跟 main 要（`navigator.clipboard` 沒焦點會 reject）；截圖落檔貼路徑；有選取 Ctrl+C／右鍵＝複製。Shift+Enter 送 `\x1b\r`。
- 切回終端機走 `fitAndSync`；分割不搬 DOM、每格各自 fit；狀態變動就地改那一列不 `renderList()`。標題／cwd 欄位叫 `osTitle`／`liveCwd`；連結：`provideLinks` 是整份緩衝區 1-based 列號、x 是 cell 欄位；路徑先問 main 存不存在再畫底線。
- agy 的 Remote Control 每小時重連，Go log 直接印進輸入框（`Read loop (req N): err=…`）：`clearStrayLog` 只對 ConPTY 把高度縮一列再還原，逼它整片重畫。不能從資料流濾掉（ConPTY 自己的畫面已經有了，會錯位）；同一行只抖一次，測試時指令裡別寫出整串字。
- 進出 alternate screen 不可改終端機寬度（只藏捲軸）：Claude Code 的 Ctrl+G 會進出一次，寬度一變連送兩次 resize，畫面疊出重複的行。
- Ctrl+G 橋接：batch 只能 ASCII、路徑不出 batch；`EDITOR=notepad` 不算使用者選過；`EDITOR`／`VISUAL` 都要蓋；存檔不收分頁、關分頁才放走；放走過的請求進忽略名單。
- 桌布：store 只存檔名、renderer 轉 `blob:`（CSS 塞 data URI 超過約 2M 字元會安靜失效）；強度下限 10；管理員終端機用 `Start-Process -Verb RunAs` 開 host；host 模式 userData 指到暫存。

### 匯出與匯入（`src/main/transfer/`）

- 要不要搬只看 `catalog.js` 那張表，匯入也只收表裡的路徑。**新增會存使用者資料的檔案時要一起加進去**；只適合原本那台的設定 key 加到 `remap.js` 的 `THIS_PC_ONLY`，裡面寫了絕對路徑的檔案加到 `WITH_PATHS`。
- 換檔只在 `apply.js`，在 `main.js` 搶到單一實例鎖後、任何設定被讀進來之前做；App 跑著時不准直接蓋。舊檔一律先收進 `transfer-old`。帶 `--user-data-dir` 的只換 userData，不碰家目錄與文件。
- `safeStorage` 加密過的、被 Chromium 鎖住的、在系統鑰匙圈裡的，抄檔案沒有用，走 `late.js`。手機配對的金鑰不搬（兩台共用會在中繼站互踢）。
- 備份檔等於所有帳號的鑰匙：一定要密碼；`transfer:*` 不開放給手機。
- 用 `--inspect` 測「重新啟動」時要先斷開除錯器，否則舊程序會一直等、不會結束。

### 手機連線（`src/main/remote/`、`mobile/`、`native/axondeck-relay`）
- 中繼站只轉送密文，協議改動要三邊一起改：Rust 中繼站、`noise.js`／`codec.js`、Kotlin。手機能叫的功能只有 `policy.js` 的 `CHANNELS` 與 `methods.js` 的 `remote:*`，新的 IPC 預設不開放。
- 中繼站位址與通行碼不可寫進版控、不可印到日誌。
- **不要自己用 `/model 名稱` 替使用者換模型**：Claude 會把它存成 `~/.claude/settings.json` 的預設。只有使用者在手機面板按了「用這個」才送（`remote/brain.js`，沒變的不送）。開新對話指定模型與思考強度走 `launch.js` 的 `startFlags` → `openSession(…, flags)`，Claude、Codex、agy 只管那一次；Grok 連啟動參數都會記成以後的預設（`~/.grok/config.toml`），agy 打 `/model` 也會記（`settings.json`）。
- 跑著的對話換模型（`remote/brain.js`）：agy 不可寫 `/model 名稱 強度`（後面會變成提問），強度在名稱裡；Codex 一行帶 `--reasoning=`；UltraCode 是另一個開關 `/effort ultracode on|off`；OpenCode 的斜線指令不收參數，走它的背景服務（`opencode-api.js`，密碼每次重讀、不留不印），開新對話要指定模型就先建好 session 再接上去。問模型清單要等連兩次一樣：服務剛醒的半秒內會先回空的、再回沒套設定的。
- 送出的字結尾是 `@路徑` 要補一格空白，不然 Enter 會變成選檔案。各家斜線清單在 `mobile/web/src/command-list.js`，CLI 改版要重查。
- 自動打字前要確認 CLI 真的在（`programAlive`）又沒停在選單（信任資料夾、登入）：CLI 沒開起來時，那句話會被殼層當指令執行（`launch.js`）。有沒有跳選單只看按下 Enter 以後的畫面：打 `/` 時的指令清單長得跟選單一樣。
- 手機工具（`phone-tool.js` ↔ `PhoneTools.kt`）：新動作兩邊都要加，並在 `GROUPS` 歸到一個開關；看得到個資或會動到手機的預設關。`sms_send`、`call`、`notice_reply`、`calendar_delete` 由 `guard.js` 的 `checkPhone` 攔下來請使用者同意，不能只靠提示詞。有宣告 `CAMERA` 的 App 叫系統相機前也要先拿到權限，不然會當掉。
- 同一段 Claude 對話不能兩邊同時開：接續前先問 `claudeInUse`（`~/.claude/sessions/<pid>.json`）。猜「這顆終端機是哪段對話」也要排除別的程序登記的。
- 手機配對先存成 `next`，收到電腦的 `welcome` 才換掉舊的；Android 重開 App 會重送舊的配對連結，用過的要擋。
- Android 正式版會瘦身，靠名稱叫起的類別可能被刪掉（v2.1.0 第一版 APK 一按掃碼就當掉）：發行前要拿**正式簽章的 APK** 在真機按過「掃描配對」，用網址或貼上配對碼測不到。
- 補送等候中的終端機輸出前要先清掉 `early`，否則無限迴圈吃光記憶體；`LinkService` 的 `Ui` 畫面與通道要認擁有者：Activity 重開時舊的比新的晚收，會把新的拆掉。
- 手機重用電腦的 `src/renderer/scripts/*`（`@desk/`）：被 import 的那幾支頂層不能碰 `window.electronAPI` 或 `app.js`，改了要重跑 `npm run mobile:web` 看兩邊。
- 手機浮在最上層的東西（面板、日曆）都要接 `onBack`，不然返回鍵會把底下那頁關掉。面板從任何地方往下滑都能收（`ui.js` 的 `dragToClose`）：內容沒捲到頂、拉桿上都不算。
- 電腦與手機各有一通語音（`voice-desk.js` 開兩份），可以同時講、互不打斷；答案只唸給交辦的那一通。手機來的事一樣會亮邊框、有停止鈕，那是提醒電腦前的人。
- 手機語音：聲音走 `remote:voice*`，同時只有一支能講；手機斷線（`methods.leave`）或還沒接通就掛斷，都要真的收掉電腦那條線，不然會一直計費。Android 要先有麥克風權限，`LinkService` 才掛得上 microphone 前景服務。
- 手機助理（`AssistService.kt`／`AssistSession.kt`／`assist.html`）：面板是第二個網頁，事件要兩頁都送（`Ui.pages`）、請求編號不能重疊；服務停掉要補送狀態，不然留著的那頁以為還連著。Axon 操作手機時面板要讓開（`stepAside`）。**長按電源鍵不要動**。
- 手機 App 內更新（`Updater.kt`、`update.js`）：認 GitHub 最新發行版裡檔名剛好是 `AxonDeck-X.Y.Z-android.apk` 的那個，比對 GitHub 給的 SHA-256 才裝；檔名、倉庫或簽章金鑰一改，舊版就更新不了。發行說明 `<!-- axondeck-downloads` 之前的內容會顯示在手機上。
- 手機喚醒詞（`WakeEar.kt`）：省電的喚醒晶片只給系統 App，我們只能一直開麥克風，所以鎖著時聽預設關、開了也預設只在充電時。喚醒詞引擎與模型由 Gradle 下載並比對 SHA-256，不進版控；`proguard-rules.pro` 的 sherpa-onnx 不能拿掉。
- 側欄橫滑：`touch-action` 只算到最近的捲動容器，每一層都要 `pan-y`。隱藏中的輸入框量不到高度，用 CSS `field-sizing`。

### Local SI／本地 LLM／翻譯
- Breeze-TTS-2 Q8 走獨立 `breeze-server`，不可送進 llama router／preset。模型下載連帶安裝 `breezeruntime`，兩者以固定 SHA-256 校驗；移除任一者前先停 Breeze。參考音訊由 main 對話框選取，renderer 只持 token；聲音收藏在 `userData/breeze-tts/voices`，不隨模型移除。
- 推論一律 llama-server router 模式；關思考明寫 `reasoning = off`；`/metrics` 要 `--metrics` 且帶 `?model=`。
- 記憶體配置交給 `llama-fit-params`（主動寫死 `gpu-layers` 等於關掉它）；KV 用 GGUF 的 `key_length／value_length`；`safeValue` 不准清中括號；`readConfig` 不在清單的 modelId 回空字串不退回第一顆。關思考用 `reasoning: { exclude: true }`。
- LinguaForge 一段約 2000 字（ctx 8192）；清單標記仍逐行剝掉再貼回。zhtw `repeatPenalty: false`、重試前還原 history；不要用 regex 剝前綴當修復。

### ASR／語音輸入／錄音
- `asr-select.js` 是本地 ASR 唯一選擇點；`model-scope.js` 是三子分頁模型唯一解析點。本地 GPU ASR 只能走 llama-server 且要帶 `--device`；三支 ASR 都套 `s2twp`。
- 焦點在自己視窗時不走剪貼簿（`insertIntoOwnWindow`）；自動化測試一律把 `insert` 換成 stub。右 Alt 只能用低階鍵盤 hook；HUD `focusable: false`＋`showInactive()`；`await` rAF 一定配逾時（視窗被遮住 rAF 不跑）。
- 字幕的 `lang` 是翻譯目標，不可當辨識語言送（實測 1.2 秒英文被聽成「今天我們會說」）；中途結果失敗不算錯、不佔連續失敗；字幕視窗更新只能就地改字（換節點會清掉使用者的選取）。
- 語音輸入有沒有說話只由 Silero VAD 判斷（Rust `axondeck-probe vad`，`dictation/vad.js` 只負責把權重＋樣本送過去；權重在 `silero-vad/`），不要改回音量門檻：呼吸、打字聲會過關，Whisper 一定編字。probe 失敗時 `audio.js` 整段照送。
- 語音輸入先讓 Whisper 自己聽語言；聽出整句英文才鎖中文重聽一次（`recheckEnglish`，聽出中文才換）。Whisper 會把含糊的中文誤判成英文、直接吐譯文。不可改成一律鎖中文；重聽一定要帶英文提示、避開 DeepInfra，不然真的英文會被硬聽成中文（實測沒帶提示只保住一半）。
- 整理模型關思考用 `THINK_OFF`（`reasoning_effort: none` → 400 就 `minimal` → 不帶）；`reasoning.exclude` 只是藏起來，模型照想照慢。翻譯語言在膠囊上選（`dictationTranslate`，main 直接寫，不進 allowlist），由同一次整理完成；譯文不學詞、不套字典。
- 整理：失敗退回原文；字典送前送後各套一次、單趟掃描，**只套 `directEntries`**（手動加的＋只差大小寫空格的），其他自動學到的只給整理模型參考、中文詞不進 Whisper 提示（曾把「遊戲」換成「瀏戲」）；雲端辨識與整理慢了由 `hedged` 補送；本地逐段結果用空行接不用 `joinSegments`。錄音與字幕邊錄邊 append，不在 renderer 累積；檔名只收 `rec-<13 位毫秒>.webm`／`live-<13 位毫秒>`。

### CC Proxy／AGY反代
- Claude Code 只有兩個來源：官方訂閱，或打開「AI 設定 → 模型管理」的「模型轉接」，改用設定頁「模型設定」裡的模型。目前用哪個只看 `settings.json`（token 等於我們的 gatewayKey＝`models`、沒有 base URL＝`official`、其他＝`external`），不另存一份。閘道跟著 `activateClaude` 自動開關，開機由 `autoStartGateway` 接續（埠被佔往後找並記住）；反向代理用到才開（`readyAgy`，閘道收到它的模型時才 `start()`）。 選過的模型全不在了（`selection.lost`）一律停手請使用者重選，**不可自動退到清單第一家**（內容與費用會送到他沒選的地方）；只有從來沒選過才用第一顆。只改 1M 也會存整份，`saveSelection` 要留住舊選擇，不然就變成「沒選過」。
- AGY 模型映射要先查即時型錄（`catalog.snapshot`）：靜態前綴規則會把 `claude-opus-5-5` 之類帳號裡真的有的新 ID 改寫回 `claude-opus-4-6-thinking`（別人帳號上已下架 → 報錯）。
- 改 `~/.claude/settings.json` 只動我們管的 `env` 鍵，切換先清前一家；壞檔拋錯；寫入前備份＋原子替換。MCP 在 `~/.claude.json`，只改 `mcpServers`。
- 網址、金鑰、模型只存在 `cloudProviders`（內建四家與轉送協議在 `src/shared/cloud-builtins.mjs`；設定頁是 `cloud-providers-setting.js`，一列一家、點開才編輯，反向代理唯讀），Claude 完全跟著它：閘道 `/v1/models` 回整份對話模型，Claude Code 靠 `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` 列進 `/model`（只收名字含 claude 的，所以一律加 `claude/` 前綴，`matchModel` 再拿掉）；轉接開關與三格對應都在「模型管理」（`cc-claude-source.js`）。用途與出現位置在 `cloud-model-types.mjs`，新功能讀 `cloudProviders` 要補 `MODEL_PLACES`。`providers.resolveModel()` 是閘道路由唯一推導點。模型設定存檔後要呼叫 `syncClaudeModels`。舊供應商由 `ccswitch/migrate.js` 搬一次，舊資料不刪。
- 1M 上下文＝模型名加 `[1m]`，閘道仍要 `stripContextMarker`。CLI 更新用各自的 updater。
- 模型只有 Opus／Sonnet／Haiku 三格（空格沿用別格，全空用第一顆），env 寫 `<供應商>/<模型>`；不再寫 `ANTHROPIC_MODEL`（仍在 `claude-settings.js` 管理清單裡，切換會清掉）。
- OpenCode 只管它自己的設定檔，不跟「模型設定」互通（使用者決定）。設定檔（`ccswitch/opencode-models.js`）有兩種寫法：舊 `provider`（隱藏＝`status: "deprecated"`、`options`）、新 `providers`（隱藏＝`disabled: true`、`settings`），原本哪種就照哪種寫，不可混用。有 `enabled_providers` 時新供應商不加進去就不會出現。自己填網址的一定要寫 `package`（`CUSTOM_PACKAGE`），漏了模型看得到、一用就 `Unsupported package`；內建型錄的供應商不可補。寫檔後先用上次型錄回畫面，CLI 重讀在背景跑（一次要 4 秒）。
- AGY 送 Claude 模型：工具 schema 不能有 `anyOf`（`gemini.schemaFor` 攤平）、functionCall／functionResponse 要帶 id，少一樣 Claude Code 就整個 400。
- AGY：憑證只讀；續期靠代跑 `agy models`（`stdio: 'ignore'`，`execFile` 會卡 stdin）；`mustRefresh` 只有 401 能設；端點順序 sandbox → daily → prod；function schema 走白名單並修三種型別錯。
- Windows 開 agy 一律帶 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（`1` 無效）：它的 `--bg-updater` 會跳出黑視窗，`windowsHide` 管不到孫程序；更新由 `credential.js` 的 `updateCli` 一天藏著跑一次。終端機環境在 `pty.js`／`shell.rs` 兩邊都要帶。

### 用量統計與額度
- 讀檔、解析、寫回 `code-usage.json` 全在另一條執行緒（`codeusage/service.js` 開 `worker.js`，閒置 2 分鐘收掉），主程序只准經 service 用：這份檔好幾 MB，在主程序讀寫整個 App 會頓。打開抽屜就自動掃一次，按鈕本身只讀上次的數字。
- 圖的顏色只來自主題：量的多寡用 `--accent-primary` 濃淡，「哪一顆模型」用 `codeusage.css` 每個主題各六色（換色要重跑色盲／對比檢查）。選日期用 `range-calendar.js`，不用 `<input type="date">`。
- 游標 key 跟著檔案走（session 會搬進 `archived_sessions`）。Codex fork 的開頭重播一筆都不收（到第一個 `turn_context`）。
- 加錯差十倍：Codex 用 `last_token_usage`；Claude 串流照 `message.id` 去重（resume／fork 會把舊訊息複製進新檔，要跨檔去重）；Grok ticks 一律 1 USD = 1e10；Grok 母 session 的 usage 已含子代理，子代理自己的檔不能再算（例外見 tasks/todo.md）；Codex 舊 session 會被壓成 `.jsonl.zst`。逐行解析只有 Rust（`usage.rs`；Antigravity CLI 是 `agy.rs`），回歸在 `test-usage.js`（直接跑 probe，要先 build:probe）。快取讀／寫分開計價；沒單價回 `null` 不是 0；改 `normalizeModel` 要 `RULES_VERSION` +1。
- `mergeExpectedWindows` 只能由 `usage/index.js` 呼叫，空窗不 merge（會生出假的 100%）。Codex 重置兌換只走官方 `codex app-server`，測試絕不真的兌換。Grok `tier: 1`＝SuperGrok，其他不猜。
- Claude token 自己續（`usage/claude-auth.js`）：兩把鎖、鎖內重讀、CAS 寫回、原子替換；額度 API 要報 `claude-code/<版本>` UA，429 不重試並冷卻。Grok／Antigravity 靠代跑 CLI 續期並確認 token 真的換了。
- Claude 多帳號（`usage/claude-accounts.js`；加、切、重新登入、移除都在額度條的 Claude Code 卡片，`quota-claude-accounts.js`）：使用中的帳號以 CLI 檔案為準、每次同步／切換前抄回快照，**快照絕不拿去續期**；只有沒在用的帳號由我們續、寫回自己的 store。續期、抄快照、切換排同一條隊，切換另拿 claude-auth 的兩把鎖。新增帳號在暫存 `CLAUDE_CONFIG_DIR` 跑 `claude auth login --claudeai`。回歸 `test-agents.js`。
### 系統監控／風扇／效能調整
- 一律 `Win32_PerfRawData_*`（配 `Timestamp_Sys100NS` 差值）；GPU 引擎 key 含 LUID＋索引；不顯示 Idle。
- 取樣只走 Rust `axondeck-probe.exe sysmon`，輸出格式是 `metrics.js` 逐格解析的契約，改了跑 `cargo test`。probe 是 GUI 子系統（不掛 conhost）。
- 取樣器開機常駐、沒人看走 `idle()`；nvidia-smi 看門狗從 spawn 就武裝。讀不到值不可用 0 佔位；有 `LIMIT` 的清單不拿來算總數。
- 感測器 sidecar：只有它提權、AboveNormal＋Highest、斷線指數退避一直重拉；看門狗不算 `_inCommand`、只交還不結束；寫管道 `lock (writer)`；管道 `PipeOptions.Asynchronous`。硬碟溫度排除 `Warning|Critical` 門檻值。
- 風扇手動 PWM 會留在晶片：`minPwm` ≥20、5 秒看門狗、目標值每秒重送。效能調整卡住要還原、≥95°C 立刻還原、開機不自動套用、CDP 不准按套用。
- 畫面分檔：總覽 `sysmon-page.js`＋`sysmon-overview.css`、使用時長 `sysmon-screentime.js`＋`screentime-charts.js`（查詢在 main `screentime/insight.js`，日曆共用 `range-calendar.js`）、風扇 `sysmon-fans.js`＋`fan-case.js`（機殼圖，單位是真實 mm）＋`fan-curve.js`、效能 `sysmon-oc.js`＋`oc-dash.js`、磁碟 `sysmon-disk.js`、處理程序 `sysmon-processes.js`（控制）＋`sysmon-procs.js`（虛擬清單）＋`proc-panel.js`＋`proc-info.js`（指令列→白話）。圖表類別色一律用 `--cu-m0..5`（容器要掛 `.cu-root`），只跟最大值比的速率條不可以變警告色。
- 磁碟掃描 `disktree.rs`＋`dirlist.rs`：固定工作執行緒、一次讀一整批目錄項目；某個資料夾卡住由看門狗略過，不拖住整次掃描。
- 處理程序：同名合併、展開用 `members`；指令列走 probe `about`，每個 pid 只問一次，**不進取樣資料**（可能夾帶金鑰，Axon 會讀那份）。結束預設不帶 `/T`（從檔案總管開的程式全是它的子程序）；系統核心與 AxonDeck 自己由 `process-rules.js` 在 main 擋，畫面只是把按鈕關掉。滑鼠停在清單上時不重排。

### UI／CSS
- `themes.css` 沒有 `--surface`／`--accent`／`--border`（是 `--surface-glass`／`--accent-primary`／`--border-color`）；打錯不報錯，回歸量 computed 顏色。
- 用 `el.hidden` 收合的元素若 CSS 寫了 `display`，要自補 `[hidden] { display: none }`；`<dialog>` 的 `display` 要帶 `[open]`。斷言量 `offsetHeight`。
- `backdrop-filter` 會偷走 `position: fixed` 基準；程式改 `<select>.value` 要 `syncCustomSelects()`；不經 vite 打包、用 `file://` 直接載的視窗（懸浮視窗那類）JS 不准 `import './x.css'`，整條 import 鏈會死掉；主視窗各頁可以。
- 禁用左側強調條／裝飾條；值不准 ellipsis（用 `overflow-wrap: anywhere`）；hover 才出現的操作等於沒有。

### 主題一致（App 的每一扇視窗、彈窗、懸浮視窗都要跟主題）
**做新視窗／彈窗**
- 顏色只用 `themes.css` 的代幣（`pages/*.html` 直接 `<link>` 它，CSP 的 `style-src` 要有 `'self'`），不寫死色碼、不自己分深淺。主要按鈕用 `--select-option-selected`＋`--select-option-selected-text`；實色 danger／accent 上的字用 `--surface-solid`。
- `data-theme` 由 `theme-preload.js` 自動給（含即時換），不用自己傳主題；`data-platform` 也是它給的，Mac 的字體在 `themes.css` 靠這個換，小視窗的字體一律用 `var(--font-sans)`。不透明的 `BrowserWindow` 建好後呼叫 `appTheme.follow(win)`（底色＋標題列）；透明懸浮視窗不要呼叫，底會變實心。
- 不用 `dialog.showMessageBox`（Windows 上永遠是系統白底），改 `themed-prompt.js` 的 `showMessage`／`openPrompt`。右鍵選單、檔案對話框由 `nativeTheme.themeSource` 跟深淺，只能改 `app-theme.js` 那一處；視窗 `closed` 當下改它 Electron 會崩潰，要晚一拍。
- App 內的選單一律用 `ws-menu.js` 的 `showMenu`（`glyph` 給圖示、`hint` 給快捷鍵；全螢幕時會掛在全螢幕那一塊裡），Monaco 右鍵走 `ws-monaco-menu.js`（建編輯器要 `contextmenu: false`；Monaco 自己的貼上在獨立版沒作用，貼上由 main 讀剪貼簿）。影音不用原生 `controls`，用 `media-controls.js` 的 `mediaControls()`。
- 刻意不跟主題的只有：框選的螢幕畫面、影片黑底、品牌色、Windows 關閉鈕的紅。

**新增主題（少一處就有視窗退回深色，而且不報錯）**
1. `src/shared/app-themes.mjs`：`FRAMES`；淺底再加 `LIGHT_THEMES`。
2. `styles/themes.css`：整組代幣（含 `--select-option-*`、`--app-bg`），字的對比至少 4.5:1；有專屬裝飾才開 `theme-<名稱>.css`，並在 `index.html`、`pages/editor.html`、`pages/browser-window.html` 都 link。
3. `index.html` 設定頁的主題卡片與色塊（`data-swatch`）；有寵物再接 `app.js` 的載入表。
4. `pages/axon-overlay.html` 自帶的色票。
5. Windows 原生播放器 `axondeck-media/ui.rs` 的 `Palette` 與 `set_theme`，改完要重編（`npm run build:media`）。
6. 搜既有的 `[data-theme="deepseek"]`／`[data-theme="nailong"]` 補丁，看新主題需不需要同樣處理。
7. **逐一開來看，新主題截圖、其他主題抽查，並在開著時換一次主題**：主視窗與彈出的功能頁、主視窗內的對話框／toast／選單、編輯視窗、瀏覽器視窗、擴充功能管理頁、Axon 懸浮視窗／操控條／螢幕亮邊／框選提示、手勢圈、語音輸入膠囊、即時字幕、螢幕翻譯、媒體播放器（Windows 原生含清單與選單、Linux 版）、權限與確認彈窗、網站登入彈窗、系統標題列與右鍵選單。

### 測試（CDP／e2e）
- 在這個 App 裡開發這個 App 一律 `npm run dev:sandbox`（寫沙箱前先 `rm` 目的地，免得跟著連結寫回真資料）。
- 暫存一律 `scripts/lib/test-temp.js`；CDP 用暫存 `--user-data-dir`，只 `taskkill /PID /T` 自己 spawn 的 pid（先 taskkill 再 `child.kill()`），**禁止 `/IM AxonDeck.exe`**。
- 只用 `[data-id]` 指涉自己建的東西；同時只跑一支 CDP；主視窗用 `/index\.html/` 挑；開頭關 `sysmonSensors`。
- nav 頁面清單／數量不准手抄，一律 `scripts/lib/nav-pages.js`（讀 index.html；手抄的清單在加 `speech`、拆 AGY 時各壞過一次）。
- 開發模式 e2e（`AXONDECK_DEV=1`）自己在專屬埠開 vite 並用 `AXONDECK_DEV_URL` 告訴 App：5173 常被別的專案佔走，功能頁會逾時。
- 用 node `spawn({ detached: true })` 開測試實例（PowerShell `Start-Process` 會被連帶收掉）；`npx electron <script>` 要補 `app.setPath('userData', ...)`；UI 斷言等「量得到尺寸」不睡固定時間；批次 sed 改識別字後逐條看 `git diff`。

## 驗證方式

靜態檢查（先跑，秒級）：`npm run lint`＝ESLint（`eslint.config.mjs`：`no-undef`、`no-unused-vars`、`import/no-unresolved`，只這三類）＋`node scripts/lint-ipc.js`（preload channel 有 main 註冊、`electronAPI.<ns>.<fn>` 有定義、`service.X` 有轉發）。`electron:pack` 打包前會先跑，失敗就不打包。ESLint 版本鎖定，升級前先查發佈日。純函式用 `node scripts/<x>.js`；需要 Electron 用 `npx electron`；打包版 UI 先 `electron:pack` 再跑 CDP（吃 `AXONDECK_EXE`）。
全部測試一次跑：`node scripts/run-tests.js [檔名關鍵字]`；Rust 用 `cargo test`（`native/axondeck-probe`、`native/axondeck-studio`）。`scripts/` 前綴：`test-` 性質測試、`e2e-` 整條流程／打包版 CDP、`probe-` 真上游或真硬體排查、`bench-` 效能量測。

**測試一律寫性質測試，不寫單元測試**（改了寫法、文案、清單就壞的測試不留）：
- 每一條講「不管輸入長怎樣都要成立」的規則：存進去讀回來一樣、做兩次跟一次一樣、總量不變、亂七八糟的輸入只會被擋不會當掉、跟另一種算法答案一樣。預期結果自己獨立算，別抄被測程式的寫法。
- JS 用 `scripts/lib/property.js` 的 `property(規則, 產生器, 檢查)`（底下是 `fast-check`），失敗會印最小反例與種子，`SEED=<種子>` 重跑；Rust 用 `proptest`，寫在各檔的 `mod tests`。`prop_assert!` 的條件裡有大括號時要自己補訊息，不然編不過。
- 加進下表最接近的那一檔，不另開檔。不寫死數量、文案、版號、整份清單；不比對原始碼字串。會動到磁碟或真程式的把次數調低，整支 40 秒內跑完。
- 刪掉一條前先確認它不是唯一守住那件事的；新寫的先把程式故意改壞，看它真的會紅。

| 範圍 | 腳本（要找舊腳本查 git log） |
|---|---|
| 接線：IPC 頻道、通知、require 存在、宿主檔清單、打包後載得到的資源、主題與配色兩邊一致 | `test-wiring.js` |
| 檔案：複製、搬移、刪除、存檔、編碼、壓縮、垃圾桶 | `test-files.js` `test-temp-hygiene.js` `probe-explorer-watch-scroll-cdp.js` |
| 路徑關卡與歸屬 | `test-paths.js` |
| 搜尋與索引 | `test-search.js` |
| 連線：反代協定、錯誤原文不外洩、手機加密、更新 | `test-network.js` |
| AI 終端機狀態、Claude／AGY 帳號 | `test-agents.js`（錄下的畫面在 `scripts/fixtures/term-agent/`） |
| 用量與花費 | `test-usage.js`（要先 `build:probe`） |
| 讀外部程式的輸出（套件管理員、程序、埠、掛載點） | `test-parsers.js` |
| 系統：提權、引號、熱鍵、風扇、顯示卡、三平台安裝與快捷鍵 | `test-system.js` |
| Linux 桌面：捷徑、檔案關聯、開機啟動 | `test-desktop.js` |
| Linux 裝置：效能調整還原、手機、root 終端機 | `test-linux-devices.js`（只在 Linux 跑） |
| 發行：檔名、鏡像、更新清單、打包設定 | `test-release.js`；打包版 `check-linux-artifacts.js` |
| 系統監控取樣、搜尋、終端機宿主、Windows 播放器 | `cargo test`（axondeck-probe） |
| 收音、鏡頭、手勢 | `cargo test --release -p axondeck-studio` |
| 打包版畫面 | `e2e-cdp-smoke.js` `e2e-side-nav-cdp.js` `probe-page-switch.js` `probe-editor-formats.js` `e2e-browser-extensions.js` |
| macOS（`ci-macos.yml`，推 master 自動跑 arm64＋x64） | `smoke-macos.js`（原生工具＋App 啟動）`e2e-macos.js`（打包版逐頁截圖、例外、檔案頁、終端機、本機聽寫、Breeze 生成；截圖與 `report.json` 在 artifact `e2e-macos-<arch>`，`gh run download` 取回看） |
| Linux（`ci-linux.yml`，推 master 自動） | Ubuntu 跑 lint＋全部測試 |
