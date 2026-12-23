/**
 * AxonDeck - 簡體→台灣繁體轉換（opencc-js，lazy 單例）
 * ASR 來源與翻譯輸出共用，避免 0.8B 譯文夾簡體字。
 */

/** twp = 字形＋台灣詞彙；tw = 僅字形 */
let toTwp = null
let toTw = null

/**
 * 照 opencc-js 的 s2tw／s2twp 設定組（正規化 → 斷詞 → 簡轉繁 → 台灣用字），但前三步只建一份。
 * 各叫一次 `Converter()` 會把最大的簡轉繁字典樹建兩份，主程序多吃約 40MB。
 * 結果與 `Converter()` 逐字相同。
 */
function ensure() {
  if (toTwp) return
  const { Trie, Locale } = require('opencc-js')
  const { s2tw, s2twp } = Locale.configs
  const trie = (group) => { const t = new Trie(); t.loadDictGroup(group); return t }
  const normalize = trie(s2twp.normalizationChain[0])
  const segmenter = trie(s2twp.segmentation)
  const st = trie(s2twp.conversionChain[0])
  const chain = (last) => (text) => segmenter.segment(normalize.convert(text))
    .map((segment) => last.convert(st.convert(segment))).join('')
  toTw = chain(trie(s2tw.conversionChain[1]))
  toTwp = chain(trie(s2twp.conversionChain[1]))
}

/**
 * 簡體轉繁體（台灣用語）。
 * **已是繁體的文字不套詞彙表**：twp 會把正確的「參數」竄改成「引數」、
 * 「記憶體參數設定」→「記憶體引數設定」，等於竄改譯文內容。
 * 先用純字形轉換探測：無變化＝沒有簡體字 → 原樣回傳。
 * @param {string} text
 * @returns {string}
 */
function s2twp(text) {
  if (!text) return text
  ensure()
  const shaped = toTw(text)
  // 詞彙表把「证明了」斷成「證／明了」，「明了」又換成「明瞭」；動詞「X明」後面的「了」改回來
  if (shaped === text) return text
  const converted = toTwp(text).replace(/([證說表聲查闡指標發])明瞭/g, '$1明了')
    // 「太大了然後」被斷成「了然／後」而變成「瞭然後」
    .replace(/瞭然後/g, '了然後')
  // 詞彙表把「参数」一律換成「引數」；原文沒講引數就是參數（模型參數、參數設定）
  return /引[数數]/.test(text) ? converted : converted.replace(/引數/g, '參數')
}

/** 日文新字體表裡、臺灣繁中本來就在用的字（jp→t 會把它們改成異體或別的字） */
const TW_VALID_KANJI = new Set('並予併即凜晃概欠研真翻缶芸萌郎緒鎮衛褒餅瓶桝槙弁台余岳沪祢為偽痴秘')
let fromJp = null

/**
 * 繁中譯文裡混進的日文新字體（補関數→補關數）逐字換回繁體。
 * 逐字轉、不走詞組，避免 jp 詞彙表改到中文詞。
 * @param {string} text
 * @returns {string}
 */
function jpKanjiToTw(text) {
  if (!text) return text
  if (!fromJp) fromJp = require('opencc-js').Converter({ from: 'jp', to: 't' })
  return Array.from(text, (char) => (/\p{Script=Han}/u.test(char) && !TW_VALID_KANJI.has(char) ? fromJp(char) : char)).join('')
}

/**
 * 目標語為繁中時，僅對「像中文、非日韓」的來源做 s2twp。
 * 不可只看 lang==='zh-TW'：日文漢字會被 opencc 弄髒（国→國 等）。
 * 兩支本地 ASR（sherpa／llama-server）都要用同一份判斷，所以放在這裡共用。
 * @param {string} text
 * @param {string} lang
 * @returns {boolean}
 */
function shouldS2twpSource(text, lang) {
  if (lang !== 'zh-TW' || !text) return false
  if (/[ぁ-ヿ가-힯]/.test(text)) return false
  return /[一-鿿]/.test(text)
}

module.exports = { s2twp, jpKanjiToTw, shouldS2twpSource }
