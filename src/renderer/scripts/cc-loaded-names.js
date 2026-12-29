/** 「還會載入」那一區的分組與 Hook 事件的白話名稱：電腦的 CLI 管理與手機共用。 */

/** 分組的順序與標題 */
export const GROUPS = [
  ['own', '自己設定的（寫在設定檔裡）'],
  ['shared', '共用資料夾來的（到上面「.agents（共用）」改）'],
  ['plugin', '外掛帶來的（到「外掛」分頁開關）'],
  ['account', '跟著 Claude 帳號來的（在 claude.ai 設定）'],
  ['claude', '借用 Claude Code 的'],
  ['axondeck', 'AxonDeck 放的（終端機狀態燈靠它）'],
  ['builtin', 'CLI 內建的'],
  ['other', '其他地方來的']
]
/** Hook 事件 */
export const EVENTS = {
  SessionStart: '對話開始時',
  SessionEnd: '對話結束時',
  UserPromptSubmit: '你送出訊息時',
  PreToolUse: '使用工具前',
  PostToolUse: '使用工具後',
  PostToolUseFailure: '工具失敗時',
  PermissionRequest: '要問你准不准時',
  Notification: '跳通知時',
  Stop: '回答完時',
  StopFailure: '出錯停下時',
  Interrupt: '被你打斷時',
  SubagentStart: '子代理開始時',
  SubagentStop: '子代理結束時',
  PreCompact: '壓縮對話前',
  PostCompact: '壓縮對話後'
}
