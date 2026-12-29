'use strict'

/**
 * 語音端該交辦卻沒交辦的時候，判斷要不要由系統直接替它交給背景助手。
 * 只看三種：使用者在懷疑或叫它去查；它自己說不知道、做不到；它看不到畫面卻講了畫面上的事。
 * 逐字稿有時是簡體，兩種寫法都要認。
 */

/** 懷疑它講的、或叫它去查 */
const DOUBT = new RegExp([
  '你?(?:真的)?(?:确定|確定)(?:嗎|吗|是|沒|没)', '(?:你|妳|是不是|又|在|有).{0,3}(?:搞错|搞錯|弄错|弄錯|看错|看錯|讲错|講錯|说错|說錯|记错|記錯|认错|認錯)',
  '幻觉|幻覺', '(?:乱|亂)(?:讲|講|说|說|掰|编|編)', '(?:不对|不對|错了|錯了|不是这样|不是這樣)(?:吧|啦|啊|喔|哦|$)', '(?:才|根本)不是',
  '(?:去|再|重新|自己|帮我|幫我|上网|上網)(?:查|确认|確認|核实|核實|验证|驗證)', '(?:查|确认|確認)(?:一下|看看|清楚)',
  '(?:叫|丢给|丟給|交给|交給|让|讓|请|請).{0,4}(?:背景|后台|後台|助手)'
].join('|'))

/** 說不知道、做不到 */
const STUCK = /(?:我|目前|現在|现在|這邊|这边|抱歉|暫時|暂时).{0,8}(?:不知道|不清楚|不(?:太)?確定|不(?:太)?确定|無法|无法|沒辦法|没办法|沒有辦法|没有办法|做不到|不能(?:直接|幫|帮)|查不到|看不[出到]|沒有(?:這個|相關|足夠|即時)|没有(?:这个|相关|足够|即时))/
/** 在問電腦畫面上的東西 */
const ON_SCREEN = /(?:畫面|画面|螢幕|萤幕|屏幕|(?:這|这|那)(?:一)?(?:張|张|個|个)?(?:圖|图|照片|影片|網頁|网页|視窗|窗口))/
/** 反問是在把話問清楚，不是推辭 */
const ASKING = /[?？嗎吗呢]\s*$/
/** 沒聽清楚、聽不懂不算 */
const UNHEARD = /沒(?:有)?聽(?:清|到|懂)|没(?:有)?听(?:清|到|懂)|再說一[次遍]|再说一[次遍]/

/** 要它一直看著，不是看一眼 */
const KEEP_WATCHING = /一直|持[續续]|[繼继][續续]|陪|看[著着住]|盯|[邊边]看|看我(?!的|[這这])|直播|[幾几\d一二三四五六七八九十半]+\s*(?:秒|分)/
const wantsWatching = (text) => KEEP_WATCHING.test(String(text || ''))

/** 這句話是不是在問電腦畫面上的東西 */
const aboutScreen = (text) => ON_SCREEN.test(String(text || ''))

/**
 * @param {{ said: string, reply: string, acted: boolean, watching?: boolean }} exchange 使用者說的、語音端回的、這一輪有沒有用過工具、是不是正在持續看畫面
 * @returns {'' | 'doubt' | 'stuck' | 'blind'}
 */
function needsHandoff({ said, reply, acted, watching = false }) {
  if (acted || !said || !reply) return ''
  if (DOUBT.test(said.replace(/[\s，,。.！!]+/g, ''))) return 'doubt'
  if (ASKING.test(reply) || UNHEARD.test(reply)) return ''
  if (STUCK.test(reply)) return 'stuck'
  return !watching && aboutScreen(said) ? 'blind' : ''
}

const WHY = {
  doubt: '使用者懷疑剛剛講的不對，或要求查證。語音助手的說法不能當真，從頭查清楚，錯了就直接更正',
  stuck: '語音助手答不出來或說做不到，由你把它完成',
  blind: '語音助手看不到畫面卻自己答了，它的說法不算數，看過截圖再回答'
}
/** 跟背景助手交代為什麼輪到它：它看得到前面的對話紀錄，但要知道語音端剛剛講的不能當真 */
const handoffNote = (kind, reply) => `${WHY[kind]}。語音助手剛剛說：「${reply.slice(0, 600)}」`

module.exports = { aboutScreen, wantsWatching, needsHandoff, handoffNote }
