# Axon 頁（語音 AI 助手＋Agent）與手勢滑鼠頁（第 0 步第四版等使用者試）

研究日期 2026-12-24。價格、版本會變，動工前重查。標「實測」的是在開發機上量的，其餘出處見文末。

## 一句話

導覽列新增兩頁。「Axon」（`data-page="axon"`，第 1 步做好才放上去）：打字或喊「Hey Axon」交代事情，它自己查資料、改檔案、必要時才動你的滑鼠。「手勢滑鼠」（`data-page="hands"`）：2026-12-25 使用者要求獨立一頁，不放在 Axon 裡；游標固定跟著食指尖（跟手掌的選項與點點比較都拿掉）。「視窗跟著眼睛走」是 Axon 的開關。三樣互相獨立。

## 已拍板（2026-12-24）

- 喚醒詞預設「Hey Axon」，可自訂；頁名跟著叫 Axon。模型用 `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20`。
- 模型預設都走 OpenRouter（付費），聊天和做事共用一把金鑰。
- 網路搜尋只用免費的，多家聚合。
- 手勢：原本拍板捏合那套；2026-12-25 使用者問有沒有更好的手勢，改成下面的「觸控板式」，等他試過才算定案。
- 只在寄出、付款、刪除、輸入密碼、關閉未存檔視窗前先問，其他直接做。
- 加做：不聽到自己、快捷鍵叫出懸浮視窗、開會／全螢幕自動暫停、看一眼畫面、拖檔貼圖、記住使用者、排程、呼叫 App 原有功能、手勢練習頁。
- 使用者沒選：改檔前自動備份、每日花費上限。先不做：手機遙控、子代理、行事曆與信箱。

## 整體結構

```
鏡頭 ─→ Rust 看手（只在本機算）─→ 手勢 → Rust 送滑鼠訊號／語音輸入
     └→ 看眼睛（第 5 步再定）───→ 懸浮視窗換位置
麥克風 → 喚醒詞（本機）→ Gemini Live 1（聊天）──ask_agent──┐
打字 ───────────────────────────────────────────────────────┴→ Pi + DeepSeek（做事）
                                                                 └ 工具：檔案、指令、搜尋、（鎖著的）Computer Use
```

- 鏡頭與辨識在獨立程序，不寫在 Axon 頁裡：功能頁藏起來會被降速，10 分鐘後還會被回收（`page-windows.js`）。
- Agent 跑在 `utilityProcess`，當掉不會拖垮 App。
- 懸浮視窗照 `dictation/hud.js` 的做法（透明、置頂、滑鼠可穿透）。

## 1. 手勢滑鼠

### 別人順手的原因
| 做法 | 解決什麼 |
|---|---|
| 捏下去那刻把游標鎖住，退回捏之前的位置 | 捏的時候食指會動，不鎖就點歪 |
| One Euro 濾波：慢動作重度平滑、快動作幾乎不平滑 | 不抖又不拖 |
| 捏住與放開用兩個不同門檻 | 不會在邊界一直連點 |
| 相對移動＋「提起來」 | 像滑鼠離開桌面再放下，手肘可以靠著桌子，不用一直舉手 |
| 碰到真滑鼠就讓開 2 秒 | 不跟你搶 |

參考：webcam-hand-mouse、gesture-control-pc、AirFlick（都是 MIT、星數很少，只借做法不借程式）；XREAL 用握拳暫停游標。

### 動作規則（觸控板式，2026-12-25）
| 動作 | 結果 |
|---|---|
| 食指指著螢幕（朝上、歪著都算），拇指翹起來或靠在中指上 | 移動游標 |
| 拇指按下去／放開 | 左鍵按下／放開，所以點擊、連點、拖曳都跟滑鼠一樣，不用等 |
| 食指中指一起伸，上下移 | 滾動，收手有慣性 |
| 兩指伸著，拇指按一下 | 右鍵 |
| 手張開（握拳也行） | 提起來，游標不動；拖曳中張開＝放下 |
| 拖到一半握拳 | 抓著不放、游標不動，手換好位置再伸食指就接著拖 |
| 拖曳時手碰到鏡頭四邊 | 游標自己繼續往那邊走，手不用伸出畫面 |
| 打電話手勢 🤙 | 語音輸入：比著錄音、收掉結束 |
| 手放下 | 停止控制 |

- **為什麼不用捏合**：食指對著鏡頭時，拇指尖跟食指尖前後疊在一起，使用者第二版回報「朝前指被看成捏」。立體手模擬（正對鏡頭、一般雜訊）：拇指扳機分得開 99.4%、捏合 95.1%；雜訊加大 91.6% 對 81.3%。鏡頭從上往下看、雜訊又大時捏合反而好一點（95.7% 對 91.3%）。而且按拇指時食指不動，游標不會跑。
- 拇指本來就貼著食指的人：要先離開過一次才算按，所以不會一直按住；翹多開每個人不同，邊用邊學。
- 握拳拇指朝自己沒有真人照片可驗，語音輸入改用 🤙（真人照片 95% 認對）。
- 🤙 語音輸入走 `dictation/index.js` 的 `talk(start／stop／cancel)`：不用先開右 Alt 那個開關（沒開時錄的那段才開麥克風，錄完就關）；開著時跟右 Alt 共用狀態。收掉手勢要 0.4 秒、看不到手 0.8 秒才算結束，講到一半晃一下不會切斷；按一次 Esc＝這段不要；碰真滑鼠、關掉手勢＝把講完的送出。
- 送滑鼠用 `axondeck-probe`（Rust `SendInput`，常駐一支、stdin 斷就放開所有按鍵並結束）。
- 緊急停止：連按兩下 Esc。

### 辨識（2026-12-25 換過兩次）
第一版用 MediaPipe，使用者回報「指尖一定要朝上，手一歪就跑掉」。拿 HaGRIDv2 的真人照片（指著鏡頭 120 張，裁成桌前距離）量：

| | 找得到手 | 一張就認成「伸食指」 |
|---|---|---|
| MediaPipe 1.5.0（調低門檻到 0.05 也只有 104 張） | 78／120 | 約 24% |
| RTMDet-nano＋RTMPose-m＋小網路 | 111／120 | 107／120（89%） |

- 找手 RTMDet-nano、關節 RTMPose-m hand5，都是 OpenMMLab、Apache-2.0。沒有顯示卡會退回處理器，更慢。放在瀏覽器裡跑（onnxruntime-web WebGPU）要 40 ms 以上，所以放 Rust。
- 小網路 `src/main/hands/pose-net.json`（約兩千個參數）：21 點換成相對座標＋16 個距離 → 指／兩指／拳／張開／打電話。用 HaGRIDv2 約 1,100 張（CC BY-SA 4.0 變體，只用算出來的關節點）加 1.25 萬個立體手骨架合成姿勢（各種角度）訓練。昏暗、晃動、背光的版本也放進去訓練；交叉驗證沒看過的照片：清楚 98.3%、背光 96.1%、昏暗 94.2%、晃動 89.9%。拇指有沒有按下另外量：拇指尖到食指第一節的距離。
- 查過的現成方案：GitHub 上的手勢滑鼠幾乎都是 MediaPipe；WiLoR（立體手模型）是 CC-BY-NC-ND 不能附進來；HaGRID 團隊的 `dynamic_gestures`（Apache-2.0，看畫面分 45 類）同一組照片指著鏡頭對 70–84%（看框裁多大），輸給現在這套，沒採用。
- **脖子被當成手**：RTMDet 低分時什麼都像手（260 張整張照片，標準 0.3 只有 3 個假的、0.1 有 704 個），以前「看過一次就用 0.1 繼續跟」會黏在脖子上。現在多一個 HaGRID 找手模型（`dynamic_gestures` 的 `hand_detector.onnx`，1.2 MB、Apache-2.0；578 個假手只同意 4 個，但手指正對鏡頭或昏暗時會漏），兩個找到的框都要「21 點平均可信度夠高」才算手；超過 1.5 秒沒有把握就再提高標準。引擎實測 220 張（一半昏暗）：憑空的假手 1 個、黏住的 8 個；手找得到 89%，昏暗 60%。
- **骨架勾在一起**：太暗時框會切掉食指，關節就被畫進拳頭裡。框外多留到 1.6 倍＋輕輕糊兩次，昏暗時食指歪掉從 25% 降到約 6%。直接調亮反而更糟（雜點也變亮）。
- **一頓一頓、忽快忽慢**（使用者電腦上三個原因疊在一起，log 的 `[hands]` 看得到）：
  1. 鏡頭自動模式在暗房會拍到 1/8 秒：一秒 8 張、手一動就糊。`hands/light.rs` 固定拍 1/64 秒（這顆鏡頭可調 -6..-1），整張平均亮度低於 9 才放寬到 1/32 秒，結束還原。「不准放慢張數」那個開關這顆鏡頭沒有。
  2. 顯示卡被別的程式佔滿（本機大模型）時，認一次關節會卡 0.7 秒。`Pose` 對每張顯示卡與處理器各試跑 12 次，最穩的先用（處理器要快一倍才排前面，它還要跑找手）；各裝置各自一條執行緒，用到一半等超過 40 ms 就把同一張交給下一個，不會整個停住（`hands/pose.rs`）。調高本程序的顯示卡排隊等級試過，沒用。找手的兩個模型固定用處理器。
  3. 每張都重跑找手太慢（24 ms）：跟上的手用上一張的關節框住下一張（1.8 倍），每張只認關節（約 8 ms）；找手在另一條執行緒，沒看到手一秒 10 次、跟上後 0.25 秒確認一次。讀鏡頭也獨立一條，只留最新一張。
  - 游標：位置用食指四節平均；快慢倍率 0.42–1（以前 0.28–1.15，差太多會衝）；引擎附上拍攝時間 `at`，算快慢用它；每張固定晚 1.4 張才走到，早到晚到看不出來。
  - 模擬平滑移動的手（12 個人）：忽快忽慢 120%→13%、停住 40%→0.2%、延遲 224→120 ms。
- **白衣服過曝**：用 IPN HandS 的真人視訊畫面（392 張，CC BY 4.0）模擬。手附近白掉超過一半時只有 62% 找得到、49% 骨架歪；修圖 5 種全都輸給原圖，只能拍的時候短一點。1/64 秒還是白掉超過四分之一才交給鏡頭自己決定。**不能看手附近的亮度來調**（手一移動就變，第一版因此三秒閃一次）：看整個畫面，而且每換一次、下次要等兩倍久。預覽給人看的那張另外補亮，辨識用原圖。
- **大範圍拖曳會掉**（使用者第五次回報＋第一段真人錄影）：他的手在畫面偏右，往右只剩兩個手掌寬，跨一塊螢幕約要三個；手一快就糊，認手斷 0.3 秒以上，超過 0.18 秒沒看到手就放開左鍵。
  - 拍 1/64 秒：同樣的揮動，食指最大誤差 174→9 px（720p）；亮度只剩三成也只差 15 px。拍快比補亮、換框大小都有用。
  - `eyes.rs`：認不出來的那幾張，框照原本的方向與快慢往前移，並繞著最後看到的地方多看兩個位置（一張最多花 18 ms），最多找 30 張。
  - 手擋在臉前面時，找手的模型看不到，但**框放對就認得出關節**。所以記住「找手模型確認過的樣子」，可信度只有 0.12 也用樣子比對：沒有手的 225 個位置沒有一個像。沒確認過的樣子不能記，不然手離開後會記成脖子。
  - 手伸出畫面一半時會整隻上下顛倒（游標飛走 1.6 個螢幕高）：可信度普通又突然差太多的不收。
  - `gesture.js`：拖曳中手不見等 1.5 秒；不見超過 0.25 秒再回來，等手停一下才接著動（不然把手移回來也會把東西拖回來）；拇指要離開 0.1 秒才算放開；螢幕越多、揮得越快走越遠（最多 1.8 倍，慢慢移不變）。
  - `pointer.rs` 的 `land`：螢幕高低不齊時，沒接到隔壁的那段邊界會卡住游標，改成滑進去。
  - 量法：把錄影裡的手剪下來貼回他的背景，照 6 種路線移動。改前 6 種掉 3 種，改後都不掉。
- **假手**：手放下後，白衣服邊邊會認出「21 點擠成一條線或一個點」的手，語音輸入因此多錄 1 秒多。`hand_shaped` 濾掉。
- 比對樣子後（同一批測試，改前→改後）：手快速擋到臉不見 28→3 張／91；使用者錄影裡握拳認不到 47%→0%；手走後還在 6.9%→2.8%。
- 預覽畫面：先平均縮小，沒在動的地方跟前幾張平均，再補亮；雜點 2.9→0.4。
- 量法：24 個人的畫面左右平移 1 個螢幕高／秒、加雜點，跟到後斷掉 0.4%；同一批把手塗掉、只剩臉和脖子的 960 張，假手 23 張，最久黏 6 張。
- 同一隻手常有好幾個框，有的只框到指尖；最多看 3 個，留關節最像手的。
- 「錄我的手」（`src/main/hands/clip.js`）：照順序比 7 個動作共 28 秒，存到 `<userData>/hands/clip/`（`steps.json` 標準答案、每 0.1 秒一張原圖、`hands.jsonl` 認到的結果），只留最近一次、不上傳，頁面可刪。
- 位置不直接用指尖：食指四個關節投票，指尖單張跳走就不理它。
- 畫面裡有兩隻手時跟著伸食指的那隻。

### 程式在哪（第 4 步沿用）
- `native/axondeck-studio/src/hands.rs`：主迴圈，一張一行 JSON；`hands/lens.rs` 讀鏡頭、`hands/light.rs` 調曝光、`hands/eyes.rs` 找手與跟手；模型與執行元件由 `src/main/studio/assets.js` 的 `hands` 組下載到 `<userData>/studio/`（跟「收音與鏡頭」共用執行元件，最多 80 MB）。
- `src/main/hands/service.js`：起停、設定（`<userData>/hands.json`）；`pose.js` 認手勢、`gesture.js` 手勢規則（不碰畫面，node 可以直接餵假資料，手感常數在檔頭）、`pointer.js` 送滑鼠、`ring-window.js`＋`pages/hands-ring.html` 游標旁的圈。
- `native/axondeck-probe/src/pointer.rs`：送滑鼠；真滑鼠讓出 2 秒、Esc、每張畫面之間補間都在這裡。
- 換手勢（伸兩指、張開手）那段位移會退回去。
- 第一次開要等顯示卡編好程式，約 1–3 秒，跑完才亮鏡頭。

### 已知限制
- 手張開但五指直直戳向鏡頭時，看起來跟指東西一樣，不會停。
- 以系統管理員執行的程式與 UAC 視窗不收模擬滑鼠（Windows 規定）。
- 跟「收音與鏡頭」頁會搶同一顆鏡頭，動工時要測共用。

## 2. 眼神跟隨

- 一般鏡頭校正後誤差約 1.4–2.3 度，在螢幕上約 1.5–3 公分：分得出「看哪一區」，點不到按鈕。所以眼神只搬視窗，不當滑鼠。
- 一直跟著跑會讀不了字，也會蓋住正在看的東西。規則：看別處滿 0.8 秒才搬、停在視線**旁邊**、看著它時不動並變清楚、沒看它時半透明且滑鼠可穿透。
- 看臉與眼睛用 MediaPipe tasks-vision 1.5.0 實測 GPU 10.3 ms、CPU 18.6 ms，每秒 10 次跑得動（第一版裝過又拿掉，要用再裝）。
- 首次看 9 個點校正約 15 秒；校正失準或戴眼鏡反光時退回用頭的方向。參考 EyeTrax（MIT）。

## 3. 語音

- **聊天模型 `google/gemini-live-1`，走 OpenRouter Realtime**（`wss://openrouter.ai/api/alpha/realtime`，OpenAI Realtime 格式）。音訊聽 US$3、說 US$12／百萬 token，跟 Google 直連同價，約聽 US$0.005／分、說 US$0.018／分。工具呼叫不會卡住對話。
- 這個接口是**公開測試版**，路徑、格式、價格都可能變。所以連線寫成一層薄轉接，之後能改直連 Google。限制：一次最長 30 分鐘、5 分鐘沒動靜斷線、連上後 60 秒沒送東西也斷、每次先保留 US$0.50 餘額（關閉後退回）。
- **測試期不回傳 AI 說的話的文字**（使用者說的有）。懸浮視窗要顯示對話，所以 AI 的聲音用 AxonDeck 本機語音轉文字補上。
- 備選：`x-ai/grok-voice` 兩邊文字都有，但 US$0.08／分；`openai/gpt-realtime-2.1-mini` 音訊 US$10／20；`google/gemini-live-duplex-1` 為英文最佳化、久跑的工具會亂編，不用。
- 喚醒詞見下節；沒被喚醒前聲音不離開電腦。
- 流程：喊名字 → 叮一聲 → 對話 → 安靜 20 秒自動斷線，回到待機。
- 分工：語音模型只拿 `ask_agent`、`agent_status`、`steer_agent`、`stop_agent` 四個工具，加上同一套免費搜尋。`ask_agent` 立刻回「接手了」，做完再把結果塞回對話讓它講；已斷線就顯示在懸浮視窗並跳通知。
- 「往下捲」「下一個分頁」這類短指令直接在本機做，不問模型（Freefall 的做法，約 0.02 秒）。

### 喚醒詞
業界（Apple 公開的 Hey Siri 架構）是一關一關過濾：超小模型一直聽、寧可多報 → 大一點的模型重聽那一小段 → 比對是不是主人的聲音 → 聽完整句，判斷是不是真的在跟它說話。

| 模型 | 大小 | 做法 |
|---|---|---|
| LiveKit WakeWord 2（Apache-2.0） | 183 萬參數、7 MB | 一個詞訓練一顆：用 TTS 合成很多人的聲音，加相似詞、噪音、回音，微調預訓練好的編碼器 |
| sherpa-onnx zh-en 3M（Apache-2.0） | 322 萬參數、int8 約 5 MB | 通用，任何中英文詞免訓練，靠音標比對；也能再微調 |
| Open_KWS（Apache-2.0） | 48 萬參數、INT8 469 KB | 通用，只有中文；專案很新、幾乎沒人用 |

實測「Hey Jarvis」（Windows 9 種中英文合成聲音 × 3 種語速，無噪音；命中 81 句、不該觸發 108 句，含故意設計的相似句）：

| | 命中 | 誤觸 | 每秒聲音的運算 |
|---|---|---|---|
| LiveKit 門檻 0.5 | 81／81 | 13／108 | 15.8 ms |
| LiveKit 門檻 0.8 | 71／81 | 2／108 | 同上 |
| sherpa 門檻 0.1（AH0 發音） | 76／81 | 0／108 | 22.0 ms |

同一顆 sherpa 聽「Hey Axon」較差：照字典發音 `AE1 K S AA2 N` 30 次中 2 次，改 `AE1 K S AH0 N` 中 22 次，還會被「hey, ask someone」騙（15 次誤觸 7 次）。兩次測試的聲音與句子不完全相同，只能看出「Axon 比較難認」。

決定：
- **先用 `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20`**，預設「Hey Axon」和自訂詞同一顆，不訓練、不用帳號。
- 自訂詞：打字後請使用者唸 3–5 次，自動挑最準的發音；太難認就建議換詞。
- 真人試過不夠準，再微調**同一顆**：sherpa-onnx 只負責執行，訓練用 icefall 的 `egs/*/KWS/run.sh`（`finetune.py`），作者已在 ModelScope 放出這顆的 PyTorch 檔。教材要自己準備（合成聲音＋真人錄音＋不該觸發的句子）。作者用前一代英文版微調 20 個指令：命中 86% → 98.7%，但誤觸每小時 0.025 → 0.6 次，所以門檻要重調。本機（Windows）還沒試過。
- 訓練教材的合成聲音走 OpenRouter：使用者指定 `fish-audio/s3-pro:free`、`heygen/heygen-voice-1-turbo:free`。
  - 免費版限制：每分鐘 20 次；儲值滿 US$10 每天 1,000 次，沒滿 50 次。HeyGen 免費 10 種聲音（付費 24 種）、只給 PCM 44.1 kHz；Fish 沒公布聲音清單，要先試。
  - 授權：HeyGen 免費方案的聲音歸 HeyGen，只准個人、非商業、內部評估；Fish 免費只准個人非商業，且不准拿去做跟它競爭的模型。所以免費版只用來試訓練；**要隨 App 發布的模型改用同兩顆的付費版**（US$15、US$4／百萬字元，2,000 段約 US$0.8）。待使用者確認。
- 備案：LiveKit WakeWord 2，教材自動產生、較省事，但一個詞一顆、要帳號與語音合成額度。
- 選用：只認使用者的聲音。喚醒後若聽起來不是在跟它說話，就安靜關掉。

## 4. Agent

- **用 Pi SDK**（`@earendil-works/pi-coding-agent` 1.11.0，MIT）。實測在 Electron 43.7.5 內載入 1.2 秒、約 112 MB，自帶 read／bash／edit／write、對話存檔、自動壓縮、中途插話，已內建 DeepSeek。Windows 改用它的 `powershell` 工具，不必裝 Git Bash。
- 沒選 DeepSeek Harness：功能多（53 個內建工具），但官方標示開發預覽、會有不相容改動。
- Pi 本身**不會先問就動手，也沒有沙箱**，要自己在工具執行前加關卡。
- **模型 `deepseek/deepseek-v4.1-flash-1214`（OpenRouter）**：看得懂圖、100 萬 token、支援工具。Pi 內建 OpenRouter；金鑰沿用 App「雲端供應商」裡設好的。
- 同一顆模型有 69 個端點在賣，最便宜的（輸入 US$0.02）多是壓縮過的 fp4，較容易出錯。預設只用 fp8（27 個），多半輸入 US$0.06–0.15、輸出 US$0.3–0.6／百萬 token，並排除會拿資料去訓練的商家。
- 兩個模型都能在設定裡換成 OpenRouter 上的其他模型。

### 工具
| 第一版 | 說明 |
|---|---|
| 讀、寫、改、指令 | Pi 原有 |
| `web_search`、`web_fetch` | 免費聚合，見下節 |
| `ask_user` | 不確定時跳選項問你 |
| `enable_computer_use` | 鎖著的門。兩種打開方式：使用者直接說要用（「用滑鼠幫我點」）就馬上開；Agent 自己想開則要寫理由 |
| MCP | 沿用「AI 設定」頁已設的伺服器，可逐個開關 |
| Skills | 沿用 `~/.agents/skills` 與專案內的 skills；平時只帶名稱與說明，用到才讀全文 |
| `look_at_screen` | 使用者問到畫面時截**一張**圖來回答，不必開 Computer Use |
| `remember` | 把使用者的習慣寫進一個文字檔，之後每次對話都帶上；可在設定看、改、刪；不存密碼 |
| `schedule`（跟語音一起做） | 新增、列出、修改、取消排程。兩種：到點提醒（通知＋有開語音就唸出來）、到點叫 Agent 做事。時間到時 App 要在背景開著；錯過的下次開啟時補一次並註明。排程中遇到要先問的動作就停下來等使用者 |
| `axondeck_*`（跟語音一起做） | 生圖、翻譯、錄音轉文字，直接呼叫 App 現有功能 |

先不加子代理。

### 免費搜尋聚合
都是官方公開、免金鑰的 MCP 網址。2026-12-24 用一句英文、一句中文實測：

| 服務 | 英文／中文耗時 | 備註 |
|---|---|---|
| Exa `mcp.exa.ai/mcp` | 0.4／0.3 秒 | 有抓網頁；沒公布免費上限 |
| Parallel `search.parallel.ai/mcp` | 0.6／0.8 秒 | 有抓網頁；沒公布免費上限 |
| Keenable `api.keenable.ai/mcp-public` | 0.5／3.4 秒 | 有抓網頁；每小時 1,000 次 |
| Firecrawl `mcp.firecrawl.dev/v2/mcp` | 4.1／3.8 秒 | 抓網頁與解析；每個 IP 每天有上限 |
| Tavily（免金鑰模式） | 被限流 | 第一次就說這個 IP 太多次；填免費金鑰有每月 1,000 次 |

- 每次同時問 Exa 和 Parallel，依網址去重合併；其中一家失敗或被限流就換 Keenable、再換 Firecrawl。被限流的那家照它說的時間休息。
- 全部失敗要明講「現在搜不到」，不能讓模型憑記憶硬答。
- 設定裡可填 Exa、Tavily 的免費金鑰拉高上限。搜尋字會送到這些公司，密碼與檔案內容不可放進搜尋字。

### Computer Use
現在好的做法：同時看「按鈕清單」（系統無障礙資料）和截圖；優先在背景操作不搶滑鼠；做完回頭確認有沒有生效；一次送好幾步減少來回。

- **用 Cua Driver**（`@trycua/cua-driver` 0.85.0，MIT，三平台）。實測在 Electron 內啟動 0.5 秒、列 25 個視窗 22 ms、Windows 元件 28 MB。DeepSeek 官方列為 1214 可搭配的後端。不要裝它的 `cua-perception` 擴充（AGPL）。
- 由輕到重，前一階做不到才往下：指令／檔案 → 抓網頁 → 瀏覽器內部操作 → 背景按按鈕 → 背景點座標 → 搶滑鼠（要你同意）。

### Freefall 借什麼
借：一行一個動作邊想邊做、短指令不問模型、安全關卡、預演／背景／接管三種模式、Live 模型把長工作轉交出去。不直接用：核心是 Python、Windows 版仍是預覽且未簽章、專案 12/15 才建立。

### 安全
- 寄出、付款、刪除、輸入密碼、關閉未存檔的視窗一律先問；其他直接做。
- 網頁與檔案裡的文字只當資料，不當指令。
- 鏡頭畫面不存、不上傳；螢幕畫面只在 Computer Use 開著、或使用者要它「看一眼」時送出；開鏡頭或麥克風時一定有燈號。

## 5. 介面與資料夾

- 左欄：最上面固定「日常」，下面是專案與對話紀錄；中間對話；沒有右欄。頁首兩顆開關：語音、眼神；另有「排程」清單可看可刪。
- 對話框可拖檔案、貼圖片。
- 快捷鍵（可改）直接叫出懸浮視窗打字，不必出聲。
- 自動暫停：別的程式在用麥克風（開會）或全螢幕時，喚醒詞與手勢先停，結束後恢復；可關。
- 不聽到自己：麥克風開回音消除；它在說話時喚醒詞不作用，插話交給語音模型處理。喇叭外放要實測。
- 手勢練習頁：第一次用先教一遍，順便調靈敏度、左右手、多螢幕。
- 預設資料夾 `文件\Axon\日常`；新增專案＝選任一資料夾。
- 「日常」是一條不用換的長對話：太長時 Pi 自動濃縮，原文仍留檔可搜尋；做出來的檔案依主題自己分資料夾。

## 施工順序（每步都能單獨用）

- [x] 0 手勢試玩版（自己一頁）：使用者用真手試過，2026-12-25 先到這裡；鏡頭共用留到發行前驗
- [ ] 1 Axon 頁＋打字 Agent＋搜尋＋安全關卡＋拖檔貼圖＋看一眼畫面＋記住使用者＋MCP／Skills
- [ ] 2 語音：喚醒詞、Gemini Live 1、轉交、懸浮視窗＋快捷鍵、不聽到自己、自動暫停、排程、App 原有功能
- [ ] 3 Computer Use
- [ ] 4 手勢正式版＋練習頁
- [ ] 5 眼神跟隨

先做 Windows；兩顆手模型、Pi、Cua、sherpa-onnx 都有 Mac／Linux 版，讀鏡頭與送滑鼠那兩支要另寫。

## 還沒驗證

真鏡頭與真手的準度和延遲、握拳手勢、鏡頭共用、真人聲音的喚醒詞命中與誤觸率、OpenRouter 即時語音實際連線（還沒用金鑰試）、Gemini Live 1 臺灣口音、DeepSeek 實際操作 Windows 的成功率（官方 OSWorld V2.1 83.3 分是自家離線子集）。

## 出處

- DeepSeek：[更新紀錄](https://api-docs.deepseek.com/updates/)、[價格](https://api-docs.deepseek.com/quick_start/pricing)、[Computer Use](https://api-docs.deepseek.com/guides/computer_use)、[Search & Fetch](https://api-docs.deepseek.com/guides/search/)
- OpenRouter：[即時語音](https://openrouter.ai/docs/guides/overview/multimodal/realtime)、[Gemini Live 1](https://openrouter.ai/google/gemini-live-1)、[DeepSeek V4.1 Flash 1214](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214)
- Gemini：[Live API](https://ai.google.dev/gemini-api/docs/live-api)、[價格](https://ai.google.dev/gemini-api/docs/pricing)、[Duplex](https://ai.google.dev/gemini-api/docs/live-api/duplex)、[額度](https://ai.google.dev/gemini-api/docs/rate-limits)
- Agent：[Pi](https://github.com/earendil-works/pi)、[Pi 套件排行](https://pi.dev/packages)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)、[兩者比較](https://composio.dev/content/deepseek-harness-vd-pi-agent)
- 操作電腦：[Cua](https://github.com/trycua/cua)、[Cua 平台支援](https://cua.ai/docs/cua-driver/concepts/platform-support)、[Freefall](https://github.com/walidboulanouar/freefall)、[Windows-MCP](https://github.com/CursorTouch/Windows-MCP)
- 搜尋：[Exa MCP](https://exa.ai/mcp)、[Parallel](https://parallel.ai/articles/best-free-web-search-api)、[Keenable](https://docs.keenable.ai/mcp-server)、[Firecrawl](https://www.firecrawl.dev/blog/best-web-search-mcp)、[Tavily 免金鑰](https://docs.tavily.com/documentation/keyless)
- 手部模型：[RTMPose](https://github.com/open-mmlab/mmpose/tree/main/projects/rtmpose)、[HaGRIDv2](https://github.com/hukenovs/hagrid)、[dynamic_gestures](https://github.com/ai-forever/dynamic_gestures)、[WiLoR](https://github.com/rolpotamias/WiLoR)
- 手勢：[webcam-hand-mouse](https://github.com/lxy3837/webcam-hand-mouse)、[gesture-control-pc](https://github.com/shalif52/gesture-control-pc)、[AirFlick](https://github.com/yasinsheykhabdi/AirFlick)、[XREAL 游標](https://tutorials.xreal.com/docs/glasses/one-series/gesture/cursor-control)
- 眼神：[Chiasm 505 人驗證](https://arxiv.org/abs/2611.04946)、[GazeFollower](https://dl.acm.org/doi/10.1145/3729410)、[EyeTrax](https://github.com/ck-zhang/EyeTrax)
- 喚醒詞：[sherpa-onnx](https://k2-fsa.github.io/sherpa/onnx/kws/pretrained_models/index.html)、[這顆的訓練檔](https://www.modelscope.cn/models/pkufool/icefall-kws-zipformer-zh-en-3M-2025-12-20)、[icefall 微調成績](https://github.com/k2-fsa/icefall/blob/master/egs/gigaspeech/KWS/RESULTS.md)、[HeyGen 條款](https://www.heygen.com/terms)、[Fish Audio 條款](https://fish.audio/terms/)、[OpenRouter 免費額度](https://openrouter.ai/docs/api/reference/limits)、[LiveKit WakeWord 2](https://livekit.com/blog/livekit-wakeword-2)、[訓練說明](https://github.com/livekit/livekit-wakeword/blob/main/client/python/TRAINING.md)、[Apple Hey Siri 架構](https://machinelearning.apple.com/research/voice-trigger)、[Open_KWS](https://github.com/quadrax-ai/Open_KWS)
