'use strict'

/** 文字檔的解碼與編碼：編輯視窗（`editor-window.js`）與工作區（`workspace/files.js`）共用同一套規則 */

const { fail } = require('./user-error')

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])
const UTF16_BOM = Buffer.from([0xff, 0xfe])
const UTF16BE_BOM = Buffer.from([0xfe, 0xff])
/** 「以其他編碼重新開啟」收的編碼 → TextDecoder 的名字 */
const DECODERS = {
  utf8: 'utf-8', utf8bom: 'utf-8', utf16le: 'utf-16le', utf16be: 'utf-16be', big5: 'big5',
  gbk: 'gbk', gb18030: 'gb18030', shift_jis: 'shift_jis', 'euc-kr': 'euc-kr', 'windows-1252': 'windows-1252'
}
/** 開頭的 BOM 照編碼剝掉（使用者指定編碼重開時也一樣） */
const BOMS = { utf8: UTF8_BOM, utf8bom: UTF8_BOM, utf16le: UTF16_BOM, utf16be: UTF16BE_BOM }

/**
 * 解碼：UTF-8（含 BOM）、UTF-16 LE（記事本的「Unicode」）照原編碼存回；
 * 其他當成 Big5 唯讀（臺灣舊文字檔最常見，TextEncoder 寫不回 Big5）。
 * @param {Buffer} bytes
 */
function decode(bytes) {
  if (bytes.subarray(0, 3).equals(UTF8_BOM)) return { content: bytes.subarray(3).toString('utf8'), encoding: 'utf8bom' }
  if (bytes.subarray(0, 2).equals(UTF16_BOM)) return { content: bytes.subarray(2).toString('utf16le'), encoding: 'utf16le' }
  if (bytes.subarray(0, 8000).includes(0)) throw fail('BINARY', '這是二進位檔，不能用文字編輯器開')
  try {
    return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf8' }
  } catch {
    return { content: new TextDecoder('big5').decode(bytes), encoding: 'big5' }
  }
}

/**
 * 使用者指定編碼重開（狀態列的「以其他編碼重新開啟」）：照指定的解，認不得的字變成 �，不再自動猜。
 * @param {Buffer} bytes
 * @param {string} encoding DECODERS 的鍵
 */
function decodeAs(bytes, encoding) {
  const bom = BOMS[encoding]
  const body = bom && bytes.subarray(0, bom.length).equals(bom) ? bytes.subarray(bom.length) : bytes
  return { content: new TextDecoder(DECODERS[encoding]).decode(body), encoding }
}

/** @param {string} content @param {string} encoding */
function encode(content, encoding) {
  if (encoding === 'utf8bom') return Buffer.concat([UTF8_BOM, Buffer.from(content, 'utf8')])
  if (encoding === 'utf16le') return Buffer.concat([UTF16_BOM, Buffer.from(content, 'utf16le')])
  return Buffer.from(content, 'utf8')
}

/**
 * 檔案開頭的 BOM 對應的可寫編碼；沒有 BOM 當 UTF-8。
 * @param {Buffer} head
 */
function encodingOfBom(head) {
  if (head.subarray(0, 3).equals(UTF8_BOM)) return 'utf8bom'
  if (head.subarray(0, 2).equals(UTF16_BOM)) return 'utf16le'
  return 'utf8'
}

module.exports = { DECODERS, decode, decodeAs, encode, encodingOfBom }
