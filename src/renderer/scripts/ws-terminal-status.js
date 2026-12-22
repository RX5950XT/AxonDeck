// 共用同一份即時快照，切專案後也能看到背景終端機的狀態。
let sessions = []

const WAITING = { permission: '等你允許', auth: '等你登入' }

/**
 * @param {{ state: string, exitCode?: number | null, isAi?: boolean, kind?: string, background?: boolean, failed?: boolean }} item
 *   `isAi`＝裡面正開著 AI CLI；後三個是它自己報的細節
 * @returns {string}
 */
export function terminalStatusLabel(item) {
  if (item.state === 'running') return '運行中'
  if (item.state === 'waiting') return WAITING[item.kind] || '等你回答'
  if (item.state === 'idle') {
    if (item.failed) return '出錯了'
    if (item.background) return '背景工作中'
    if (item.isAi) return '待命中'
    if (item.exitCode === null || item.exitCode === undefined) return '暫無輸出'
    return item.exitCode === 0 ? '已完成' : `指令失敗 · ${item.exitCode}`
  }
  return '已停止'
}

export function setTerminalStatuses(items) {
  sessions = items.map((item) => ({ ...item, stateLabel: terminalStatusLabel(item) }))
  document.dispatchEvent(new CustomEvent('ws:terminal-status'))
}

export function terminalStatuses() {
  return sessions
}
