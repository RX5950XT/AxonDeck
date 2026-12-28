/**
 * SI 頁的版面：標題列那兩顆收合左右側欄的鈕，以及額度條的擺放位置。
 *
 * - 專案模式（workspace）：額度條搬進 `#termMain` 最下面，只跟終端機那一塊一樣寬。
 * - 其他模式：額度條回到 `.chat-stage` 最下面。
 * 只搬節點不複製：按鈕的監聽與 id 都在 quota-bar.js，搬到哪裡都照樣動。
 */

const LEFT_KEY = 'siLeftCollapsed'
const RIGHT_KEY = 'siRightCollapsed'

let mode = ''
let leftCollapsed = readFlag(LEFT_KEY)
let rightCollapsed = readFlag(RIGHT_KEY)
let initialized = false

function readFlag(key) {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeFlag(key, on) {
  try {
    localStorage.setItem(key, on ? '1' : '0')
  } catch {
    // 沒有 storage 就只是這次有效
  }
}

function placeQuota() {
  const bar = document.getElementById('quotaBar')
  const area = mode === 'workspace' ? document.getElementById('termMain') : document.querySelector('#page-chat .chat-stage')
  // 只在父層不同時才搬，避免每次切模式都重插一次
  if (bar && area && bar.parentElement !== area) area.append(bar)
  document.dispatchEvent(new CustomEvent('quota:layout'))
}

function syncButtons() {
  const left = document.getElementById('siToggleLeft')
  const right = document.getElementById('siToggleRight')
  if (left) {
    const label = leftCollapsed ? '展開左側欄' : '收起左側欄'
    left.title = label
    left.setAttribute('aria-label', label)
    left.setAttribute('aria-pressed', String(!leftCollapsed))
  }
  if (right) {
    const usable = mode === 'workspace'
    const label = !usable ? '右側欄只在專案模式出現' : rightCollapsed ? '展開右側欄' : '收起右側欄'
    right.title = label
    right.setAttribute('aria-label', label)
    right.setAttribute('aria-pressed', String(!rightCollapsed))
    right.disabled = !usable
  }
}

function apply() {
  const layout = document.querySelector('#page-chat .chat-layout')
  layout?.classList.toggle('si-left-collapsed', leftCollapsed)
  layout?.classList.toggle('si-right-collapsed', rightCollapsed)
  syncButtons()
  placeQuota()
}

function init() {
  if (initialized) return
  initialized = true
  document.getElementById('siToggleLeft')?.addEventListener('click', () => {
    leftCollapsed = !leftCollapsed
    writeFlag(LEFT_KEY, leftCollapsed)
    apply()
  })
  document.getElementById('siToggleRight')?.addEventListener('click', () => {
    rightCollapsed = !rightCollapsed
    writeFlag(RIGHT_KEY, rightCollapsed)
    apply()
  })
}

/** setChatPaneMode 每次切主區都呼叫 */
export function syncSiLayout(nextMode) {
  init()
  mode = nextMode
  apply()
}

/** 標題列那兩顆只在 SI 頁顯示 */
export function setSiHeaderVisible(on) {
  const group = document.getElementById('siPaneToggles')
  if (group) group.hidden = !on
}
