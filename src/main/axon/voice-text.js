'use strict'

const { s2twp, shouldS2twpSource } = require('../opencc')

/** 前面的招呼與後面的語助詞不影響意思 */
const END_LEAD = '(?:好(?:了|的|啦|喔)?|嗯|啊|喔|ok|okay|那就?|行|[謝谢]{2}你?|感[謝谢]你?|[沒没]事了|axon)*'
const END_TAIL = '(?:了|吧|囉|啰|啦|喔|哦|[謝谢]{2}你?|掰掰|拜拜|再[見见]|bye)*'
const END_TALK = '(?:[語语]音|通[話话]|[對对][話话])'
const END_PHRASE_RE = new RegExp(`^${END_LEAD}(?:${[
  `你?(?:可以)?(?:先)?(?:退下|[關关]掉|[關关][閉闭]|[掛挂][斷断]|收[起][來来])${END_TALK}?`,
  `${END_TALK}(?:可以)?(?:[關关]掉|[關关][閉闭]|[結结]束|[掛挂][斷断])`, `(?:[結结]束|停止)${END_TALK}`,
  '先[這这][樣样]', '不用再?[聽听]了', '掰掰', '拜拜', '再[見见]', 'bye(?:bye)?', 'goodbye'
].join('|')})${END_TAIL}$`, 'i')

/**
 * 使用者是不是明確要掛斷語音（保險用：模型可能口頭說了再見卻漏叫 end_voice）。
 * 整句都是掛斷的意思才算：「關掉手勢」「先這樣寫就好」是在講別的事，交給模型判斷。
 */
function isExplicitEndUtterance(raw) {
  const said = String(raw || '').replace(/[\s，,。.！!、~～]+/g, '')
  return said.length <= 26 && END_PHRASE_RE.test(said)
}

const HAN = '[\\u3400-\\u9fff\\uf900-\\ufaff，。！？、：；]'
const SPACED = new RegExp(`(${HAN})[ \\t]+(?=${HAN})`, 'g')
const HALF_MARK = new RegExp(`(${HAN})\\s*([,?!;:])\\s*`, 'g')
const FULL = { ',': '，', '?': '？', '!': '！', ';': '；', ':': '：' }

/** 逐字稿有時是簡體，有時每個字中間都有空格（「看 一 下 , 好 嗎 ?」）：整理好，後面認字才不會漏 */
function tidyTranscript(raw) {
  const text = String(raw || '').replace(HALF_MARK, (_, han, mark) => han + FULL[mark]).replace(SPACED, '$1')
  return shouldS2twpSource(text, 'zh-TW') ? s2twp(text) : text
}

module.exports = { tidyTranscript, isExplicitEndUtterance }
