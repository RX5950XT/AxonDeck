/**
 * 終端機的系統通知什麼時候該跳（純邏輯，不碰 DOM；時鐘與送出都由呼叫端給）。
 *
 * 狀態會自己來回跳：背景工作叫醒 Claude、`/loop`、CLI 重畫狀態列都會「運行中 → 閒置」一次，
 * 照著狀態跳就會一直叫。規則：
 * - 完成：人每送出一次最多跳一次；還有背景工作會叫醒它（`holding`）就先不跳，留到真的做完。
 * - 等你回答：同一個問題只跳一次，人回了才會再跳。
 * - 狀態要穩定 `SETTLE_MS` 才算數，跳之前再看一次現在的狀態。
 */

export const SETTLE_MS = 2000

/**
 * @param {{
 *   stateOf: (id: string) => string,
 *   isWatching: (id: string) => boolean,
 *   send: (id: string, kind: 'done' | 'waiting') => void,
 *   delay?: number
 * }} deps
 */
export function createTermAlerts({ stateOf, isWatching, send, delay = SETTLE_MS }) {
  /** 人送出過、還沒交代「做完了」的終端機 */
  const owed = new Set()
  /** 已經講過「等你回答」、人還沒回的 */
  const asked = new Set()
  /** 還有背景工作會叫醒它的 */
  const holding = new Set()
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const timers = new Map()

  function cancel(id) {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }

  function fire(id) {
    timers.delete(id)
    const state = stateOf(id)
    if (state === 'waiting') {
      if (asked.has(id)) return
      asked.add(id)
      if (!isWatching(id)) send(id, 'waiting')
      return
    }
    if (state !== 'idle' || holding.has(id) || !owed.delete(id)) return
    if (!isWatching(id)) send(id, 'done')
  }

  return {
    /** 開 App 時已經在跑的：那是人之前送出的 */
    expect: (id) => { owed.add(id) },
    /**
     * 使用者打的字。Enter 才算送出；等人回答時選單的單鍵（數字／字母）也算。
     * @param {string} id @param {string} data
     */
    input(id, data) {
      // Esc／Ctrl+C 是人自己喊停的，不用再告訴他「做完了」
      if (data === '\x1b' || data === '\x03') owed.delete(id)
      const answered = stateOf(id) === 'waiting' && /^[0-9A-Za-z]$/.test(data)
      if (!data.includes('\r') && !answered) return
      owed.add(id)
      asked.delete(id)
    },
    /** @param {string} id @param {boolean} on */
    hold(id, on) {
      if (on) holding.add(id)
      else holding.delete(id)
    },
    /** 合併後的狀態變了：只有從運行中停下來才算，又跑起來就取消 */
    changed(id, prev, next) {
      if (prev === next) return
      if (next !== 'idle' && next !== 'waiting') cancel(id)
      else if (prev === 'running') {
        cancel(id)
        timers.set(id, setTimeout(() => fire(id), delay))
      }
    },
    forget(id) {
      cancel(id)
      for (const set of [owed, asked, holding]) set.delete(id)
    }
  }
}
