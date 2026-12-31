/**
 * AxonDeck - 語音轉文字頁
 *
 * 轉錄、錄音、即時字幕在同一頁，共用同一組辨識與翻譯模型
 * （寫 `fileAsr`／`fileLlm`，main 會抄到 `liveAsr`／`liveLlm`）。
 * 目標語言是同一個 `<select id="liveLanguage">`。
 *
 * 檔案轉入在 `transcribe.js`，即時字幕在 `live-caption.js`，錄音機在 `recorder.js`；
 * 語音輸入在設定頁（`dictation-page.js`）。
 */

import { electronAPI, getSettings } from './app.js'
import {
  asrOptions,
  translateOptions,
  fillSelect,
  readScope,
  writeScope,
  readinessHint,
  paintReadiness,
  warnNotReady
} from './model-picker.js'
import { syncCustomSelects } from './custom-select.js'

const PICKERS = Object.freeze({ asr: 'fileAsrModel', llm: 'fileLlmModel' })

let bound = false
/** 目前的選項清單（給「選到還沒裝好的東西」提示用） */
const opts = { asr: [], llm: [] }

function bindOnce() {
  if (bound) return
  bound = true
  for (const kind of /** @type {const} */ (['asr', 'llm'])) {
    const select = /** @type {HTMLSelectElement|null} */ (document.getElementById(PICKERS[kind]))
    select?.addEventListener('change', async () => {
      await writeScope('file', kind, select.value)
      updateHint()
      warnNotReady(readinessHint(select, opts[kind]))
      document.dispatchEvent(new CustomEvent('settings-changed'))
    })
  }
}

/** 沒問題時整條收起來：這一行只是為了「選到還沒裝好的東西」而存在 */
function updateHint() {
  paintReadiness(document.getElementById('fileModelHint'), [
    readinessHint(document.getElementById(PICKERS.asr), opts.asr),
    readinessHint(document.getElementById(PICKERS.llm), opts.llm)
  ])
}

/**
 * 進頁時重讀（模型可能剛下載完、設定可能剛改過）
 */
export async function refreshSttPage() {
  bindOnce()
  const [settings, status, chosen] = await Promise.all([getSettings(), electronAPI.models.status(), readScope('file')])
  const map = status.models || {}
  opts.asr = asrOptions(map, settings)
  opts.llm = translateOptions(map, settings)
  fillSelect(document.getElementById(PICKERS.asr), opts.asr, chosen.asr)
  fillSelect(document.getElementById(PICKERS.llm), opts.llm, chosen.llm)
  updateHint()
  // fillSelect 只改原始 <select>；畫面上的 listbox 要跟著換文字
  syncCustomSelects()
}
