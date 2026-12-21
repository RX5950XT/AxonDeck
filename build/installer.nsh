; AxonDeck 的 NSIS 自訂掛勾（electron-builder 會自動 include buildResources 底下的 installer.nsh）
;
; 為什麼需要這一支：
;   更新時 electron-builder 走 keepShortcuts，刻意不重建捷徑（怕把使用者釘選的那顆弄掉）。
;   但更新會把整個安裝資料夾與 AxonDeck.exe 換掉，捷徑 .lnk 裡的 IDList 記著的是舊檔案的
;   時間戳 —— 時間戳對不上，Windows 就解析不到目標，圖示直接退回「一張白紙加捷徑箭頭」。
;   實測：把 .lnk 的 IDList 時間戳改成現在這支 exe 的，同一個檔案的圖示立刻正常。
;   所以每次安裝都把「本來就存在」的那幾份捷徑重寫一次（使用者刪掉的不要自己長回來），
;   重寫後一定要補回 AUMID，否則捷徑跟跑起來的視窗對不起來，工作列會多長一顆。

; **這裡不可以宣告 `Var`**：這支 .nsh 會被安裝程式與解除安裝程式各編譯一次，而
; `customInstall` 只插進安裝程式那一份——解除安裝程式那次就變成「宣告了卻沒人用」，
; NSIS 報 warning 6001，electron-builder 把警告當錯誤，`electron:build` 整個失敗
; （症狀是 dist 只剩 `.nsis.7z`，連 `win-unpacked` 都被收走，而且錯誤訊息在很上面）。
; 路徑當字面值傳進 macro 就好——NSIS 的 macro 參數本來就是純文字替換。

; ── 直接執行安裝檔（不是 App 內更新）也保留捷徑，不要「刪掉再建」 ──
; electron-builder 只要開了 allowToChangeInstallationDirectory，非 --updated 的安裝就不走 keepShortcuts：
; 舊版解除安裝程式先把開始功能表／桌面捷徑刪掉，新版再 CreateShortCut 一份新的。
; Windows 的開始功能表清單偶爾只處理「刪除」、漏掉「新增」，AxonDeck 就從開始功能表消失
; （2026-11-10 手動裝 1.76.1 實際發生過）。捷徑原地覆寫則一直都正常（App 內更新走的就是這條）。
;
; 這個旗標只剩兩個地方在看：assistedInstaller.nsh 決定要不要顯示「選安裝位置」頁（installer.nsi 的
; 第 40 行就展開完了），和 setIsTryToKeepShortcuts（之後才展開）。customHeader 剛好插在兩者之間，
; 在這裡拿掉它＝選位置頁照樣有、捷徑改成保留。
; 使用者真的換了安裝位置時，新位置還沒有 AxonDeck.exe，electron-builder 自己會退回「刪掉再建」，捷徑不會指錯。
!macro customHeader
  !ifdef allowToChangeInstallationDirectory
    !undef allowToChangeInstallationDirectory
  !endif
!macroend

!macro axonDeckRefreshShortcut link
  ${if} ${FileExists} "${link}"
    CreateShortCut "${link}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ; 捷徑已存在時 CreateShortCut 會設 error flag，清掉免得後面誤判
    ClearErrors
    WinShell::SetLnkAUMI "${link}" "${APP_ID}"
  ${endIf}
!macroend

!macro customInstall
  ${if} ${FileExists} "$INSTDIR\resources\media\axondeck-media.exe"
    ${if} $installMode == "all"
      nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --register --machine'
      Pop $0
      nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --editor --register --machine'
    ${else}
      nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --initialize'
      Pop $0
      nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --editor --initialize'
    ${endIf}
    Pop $0
  ${endIf}
  ; 保留捷徑之後 electron-builder 不會補建缺的捷徑；手動重裝本來就是使用者「修復」的方法，缺的補回來
  ; （App 內更新不補：使用者刪掉的不要自己長回來）
  ${ifNot} ${isUpdated}
    ${ifNot} ${FileExists} "$newStartMenuLink"
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${endIf}
    ${ifNot} ${isNoDesktopShortcut}
    ${andIfNot} ${FileExists} "$newDesktopLink"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    ${endIf}
  ${endIf}
  !insertmacro axonDeckRefreshShortcut "$newStartMenuLink"
  !insertmacro axonDeckRefreshShortcut "$newDesktopLink"

  ; 工作列顯示的是「已釘選」的那一份，跟開始功能表是兩個不同的檔案
  !insertmacro axonDeckRefreshShortcut "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"
  ; 改名前釘選的那顆還叫 VoiceInk.lnk（開始功能表／桌面的 electron-builder 會自己改名，釘選的不會）：
  ; 不改檔名（改了工作列就認不得這顆釘選），只把目標換成新的 exe
  !insertmacro axonDeckRefreshShortcut "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\VoiceInk.lnk"

  ; SHCNE_ASSOCCHANGED：叫檔案總管重讀圖示
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ${if} ${FileExists} "$INSTDIR\resources\media\axondeck-media.exe"
      ${if} $installMode == "all"
        nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --unregister --machine'
        Pop $0
        nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --editor --unregister --machine'
      ${else}
        nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --unregister'
        Pop $0
        nsExec::ExecToLog '"$INSTDIR\resources\media\axondeck-media.exe" --editor --unregister'
      ${endIf}
      Pop $0
    ${endIf}
    ; 虛擬鏡頭登記在整台電腦上，不移除的話視訊軟體的清單會一直留著它；沒裝過就不跳 UAC
    SetRegView 64
    ReadRegStr $0 HKLM "Software\Classes\CLSID\{8108E29D-E2A1-44CE-8971-3022DDEE22D4}\InprocServer32" ""
    ${if} $0 != ""
    ${andIf} ${FileExists} "$INSTDIR\resources\studio\axondeck-studio.exe"
      ExecShellWait "runas" "$INSTDIR\resources\studio\axondeck-studio.exe" "uninstall-vcam" SW_HIDE
    ${endIf}
  ${endIf}
!macroend

; ── 應用程式內更新走「看得到進度」的安裝（updater.js 的 quitAndInstall 不再 /S）──
; 靜默安裝時 App 一關就兩三分鐘什麼都看不到（先跑舊版解除安裝、再解 400MB 的 7z），
; 使用者以為壞了去重開機，安裝被打斷在「舊版刪光、新版只解一半」＝App 整個消失（實際發生過）。
; 看得到進度之後，下面兩頁在更新時是多餘的：

; 「安裝給誰」：更新沿用原本那份，不必再問（per-machine 的舊安裝照原本流程走）
!macro customInstallMode
  ${if} ${isUpdated}
  ${andIf} $hasPerMachineInstallation == "0"
    StrCpy $isForceCurrentInstall "1"
  ${endIf}
!macroend

; 完成頁：更新時直接把 App 開回來、安裝視窗自己關掉；全新安裝照舊顯示「執行 AxonDeck」勾選框
;
; 開的是 $appExe，**不是** electron-builder 預設的 $launchLink（開始功能表捷徑）：
; ExecShellAsUser 是請檔案總管代開，customInstall 才剛重寫完那份 .lnk，檔案總管偶爾就是
; 找不到它，跳「Windows 找不到 '...\AxonDeck.lnk'」，App 沒被開回來＝使用者以為更新完 App 不見了
; （實際發生過）。exe 是剛解出來的、一定在；工作列身分由 main.js 的 setAppUserModelId 自己設好，
; 不靠捷徑上的 AUMID。
!macro customFinishPage
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" "$1"
  FunctionEnd

  Function axonDeckFinishPre
    ${if} ${isUpdated}
      Call StartApp
      Abort
    ${endIf}
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE axonDeckFinishPre
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend
