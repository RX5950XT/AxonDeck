'use strict'

/**
 * 常用 App 操作時會卡住的地方；進到那個 App 時跟畫面一起給一次。
 * 內容改寫自 Mika（https://github.com/wangzan101/Mika，Apache-2.0，Copyright 2026 wangzan101）的 App 說明。
 */

const TIPS = {
  'com.android.settings': '最上面可以搜尋設定名稱，比一層一層找快。點開關會馬上切換，只想知道現在開或關就看清單，不要點。',
  'com.google.android.apps.maps': '打開時常停在上次的地點或路線，擋住搜尋框：先按左上角返回或把下面的卡片往下拉。營業時間、電話要把地點卡片往上拉才看得到。只看路線不要按「開始」。',
  'com.google.android.youtube': '下面那條迷你播放器是上次沒看完的，不是現在這頁。Shorts 裡沒有搜尋，要先按別的分頁。廣告幾秒後才有「略過」；跳出 Premium 就按關閉。',
  'com.google.android.gm': '列表每封一列，名稱裡有未讀、寄件者、主旨與摘要；點頭像是選取，不是打開。設定在左上角選單的最下面。在列表按返回會離開 App。',
  'com.google.android.calendar': '看不到某個行程，先打開左上角選單，看那個日曆有沒有勾選。',
  'com.google.android.apps.docs': '右上角頭像可以換帳號，每個帳號的雲端硬碟是分開的。「共用」裡同時有別人給的和你給別人的。',
  'com.instagram.android': '底部分頁不見時，先按返回離開全螢幕的 Reels 或私訊。私訊在首頁右上角。限時動態點右邊下一則、點左邊上一則、往下拉關閉。一次按太多讚或私訊會被暫時限制。',
  'com.spotify.music': '全螢幕播放器會擋住底部分頁，先按左上角往下的箭頭收起來。免費帳號點單曲多半變成隨機播放，跳過次數也有限。跳出 Premium 就關掉。',
  'com.zhiliaoapp.musically': '滑太快會跳出拼圖驗證，要請使用者自己解。沒登入看幾支就會要你登入。',
  'com.twitter.android': '首頁的廣告看起來跟一般貼文一樣。寫貼文的畫面按返回鍵出不去，要按左上角的關閉。',
  'com.reddit.frontpage': '打開時常停在上次的貼文，先按左上角返回。模糊的內容要按中間的確認才看得到。',
  'com.discord': '打開時會停在上次的頻道，先看上面的標題是哪裡。輸入框是灰的代表沒有發言權限；有倒數代表慢速模式，要等。論壇頻道要先點進某一篇才能回。',
  'com.ubercab': '上車地點預設是定位，要自己核對。輸入地址後從建議清單挑一個，打完再看一次輸入框有沒有被改掉。機場會多問航空公司，可以略過。',
  'com.netflix.mediaclient': '影片播放時截圖是全黑的，這是版權保護，不是當掉；照清單操作就好。'
}

/** 每段對話、每個 App 只講一次；連著看同一個 App 不用一直重複 @returns {(app: string) => string} */
function createAppTips() {
  const told = new Set()
  return (app) => {
    if (!Object.hasOwn(TIPS, app) || told.has(app)) return ''
    told.add(app)
    return TIPS[app]
  }
}

module.exports = { createAppTips }
