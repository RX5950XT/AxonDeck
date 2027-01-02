'use strict'

/**
 * 操作電腦與手機時自動調整思考強度，其他事都照使用者設定的強度。
 * 一般步驟想少一點（每一步都要等模型，想太久比點錯還慢）；沒效果、繞圈或失敗，下一步就認真想一次。
 */

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const ROUTINE = 'low'
const STUCK = 'high'
/** 記得最近幾步，用來看有沒有繞回原地 */
const REMEMBER = 8
/** 只有這些是操作到一半；讀網頁內容、關掉、列清單之後多半要動腦或回答，照使用者的強度 */
const STEPPING = {
  computer: /_(?:open|launch|observe|act)$/,
  phone_control: /^(?:observe|act)$/
}
const QUIET_OPS = new Set(['wait', 'move'])
/** 沒附圖時看不出來的：密碼欄不列內容，長文字只列開頭 */
const UNSEEN_OPS = new Set(['type', 'set_value', 'key'])

const NO_CHANGE = '[系統提醒] 畫面跟做之前一模一樣，這一步多半沒有效果，不要原樣再做一次。想想是不是點錯位置、被別的視窗擋住、要先捲動，或換一種做法；真的做不到就告訴使用者卡在哪。本來就不會改變畫面的動作（例如複製）不用理會。'
const SAME_LIST = '[系統提醒] 元件清單跟做之前一模一樣，這一步可能沒有效果。不要原樣再做一次；不確定就用 with_image=true 看一眼，或換一種做法。'
const CIRCLING = '[系統提醒] 繞回同一個畫面又做了同樣的動作。換一種做法，或告訴使用者卡在哪。'

const rank = (level) => LEVELS.indexOf(level)
const lower = (a, b) => (rank(a) < rank(b) ? a : b)
const higher = (a, b) => (rank(a) > rank(b) ? a : b)

/** 操作電腦或手機的一步（工具名稱、參數） */
const isStep = (name, input) => Boolean(STEPPING[name]?.test(input?.action))
const isStepping = ({ toolName, input }) => isStep(toolName, input) && input.keep_open !== false
/** 同一個分頁、視窗或螢幕才能拿來比 */
const placeOf = ({ toolName, input }) => JSON.stringify([toolName, String(input.action).split('_')[0], input.session_id, input.desktop, input.hwnd, input.screen, input.device])
const moveOf = (event) => JSON.stringify([placeOf(event), (event.input.actions || []).map(({ label: _label, ...step }) => step)])
/** 有圖比圖，沒有圖（背景瀏覽器）比元件清單 */
const lookOf = (content) => content.find((part) => part.type === 'image')?.data || content.map((part) => part.text || '').join('\n')

/** 看每一步有沒有用 */
function createWatcher() {
  /** @type {Map<string, string>} 分頁或視窗 → 上次的樣子 */
  const looks = new Map()
  /** 最近做過的「在哪個畫面、做了什麼」 @type {string[]} */
  let trail = []

  /** 回到一樣的畫面又做一樣的動作才算繞圈；一直按「下一步」但每頁都不同是有進展 */
  function circling(move) {
    const again = trail.includes(move)
    // 提醒過就重新數，不然之後每一步都算繞圈
    trail = again ? [] : [...trail, move].slice(-REMEMBER)
    return again
  }

  /** @returns {string} 要提醒模型的話，沒事就是空的 */
  return (event) => {
    const { action, actions = [] } = event.input
    const place = placeOf(event)
    const look = lookOf(event.content)
    const before = looks.get(place)
    looks.set(place, look)
    if (!/act$/.test(action) || actions.every(({ op }) => QUIET_OPS.has(op))) return ''
    if (!look || !before) return ''
    const again = circling(`${moveOf(event)}\n${before}`)
    if (look === before) {
      if (event.content.some((part) => part.type === 'image')) return NO_CHANGE
      if (!actions.some(({ op }) => UNSEEN_OPS.has(op))) return SAME_LIST
    }
    return again ? CIRCLING : ''
  }
}

/** @param {any} api Pi 的擴充介面 @param {string} level 使用者設定的強度 */
function paceThinking(api, level) {
  const notice = createWatcher()
  /** 這一輪叫的工具 @type {Array<{ stepping: boolean, stuck: boolean }>} */
  let calls = []
  const restart = () => { calls = []; api.setThinkingLevel(level) }

  api.on('before_agent_start', restart)
  api.on('tool_result', (event) => {
    const stepping = isStepping(event)
    const words = isStep(event.toolName, event.input) && !event.isError ? notice(event) : ''
    calls.push({ stepping, stuck: Boolean(words) || event.isError })
    return words ? { content: [{ type: 'text', text: words }, ...event.content] } : undefined
  })
  api.on('turn_end', () => {
    const operating = calls.length > 0 && calls.every(({ stepping }) => stepping)
    const stuck = calls.some((call) => call.stuck)
    calls = []
    api.setThinkingLevel(!operating ? level : stuck ? higher(level, STUCK) : lower(level, ROUTINE))
  })
}

module.exports = { isStep, paceThinking }
