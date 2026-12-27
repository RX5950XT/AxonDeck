<!-- axondeck-downloads：以下由 release-macos.yml 自動附加，改內容請改 .github/release-downloads.md -->

---

## 該下載哪個檔案

挑**一個**符合你電腦的檔案就好：

| 你的電腦 | 下載這個 | 怎麼裝 |
|---|---|---|
| Windows | `AxonDeck-Setup-{{VERSION}}.exe` | 點兩下安裝 |
| Mac（Apple 晶片，M1 以後） | `AxonDeck-{{VERSION}}-arm64.dmg` | 打開後把 AxonDeck 拖進「應用程式」 |
| Mac（Intel） | `AxonDeck-{{VERSION}}-x64.dmg` | 同上 |
| Linux（任何發行版，最推薦） | `AxonDeck-{{VERSION}}-linux-x86_64.AppImage` | 免安裝：`chmod +x` 後直接執行 |
| Ubuntu／Debian | `AxonDeck-{{VERSION}}-linux-amd64.deb` | `sudo apt install ./檔名` |
| Fedora／openSUSE | `AxonDeck-{{VERSION}}-linux-x86_64.rpm` | `sudo dnf install ./檔名` |
| Linux ARM 電腦 | `…-linux-arm64.AppImage`／`…-linux-arm64.deb`／`…-linux-aarch64.rpm` | 同上（需要 Ubuntu 24.04、Debian 13、Fedora 40 以後） |
| Android 13 以上的手機（要搭配電腦版） | `AxonDeck-{{VERSION}}-android.apk` | 用手機下載後點開，第一次要允許「安裝不明應用程式」 |

- **不知道 Mac 是哪種晶片**：左上角蘋果選單 › 關於這台 Mac，「晶片」寫 Apple M 開頭選 `arm64`，寫 Intel 選 `x64`。
- **Mac 第一次打開被擋下**：到「系統設定 › 隱私權與安全性」按「仍要打開」。

## 其他檔案不用下載

這些是給 App 自動更新用的，留在這裡 App 才收得到新版：

- `latest.yml`、`latest-mac.yml`、`latest-linux*.yml`：最新版清單，寫著版號、檔名和檢查碼，App 讀它判斷有沒有新版。
- `*.blockmap`：檔案的分塊目錄，更新時只下載有改到的部分，不用整包重抓。
- Mac 的 `*.zip`：Mac 自動更新用的格式（目前 Mac 版是手動更新，先備著）。
- `*.asc`（有的話）：數位簽章，用來確認檔案沒被動過。

## 之後怎麼更新

- **Windows、Linux（AppImage／deb／rpm）**：App 內自動下載，按一下重開就是新版（deb／rpm 會跳出系統密碼視窗）。
- **Mac**：App 跳通知後按「前往下載頁」，下載 DMG，把新版拖進「應用程式」覆蓋舊版。
- **Android**：下載新的 APK 點開，直接蓋過舊版，配對會保留。
