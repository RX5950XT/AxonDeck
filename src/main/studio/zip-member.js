'use strict'

/**
 * 從 zip 拿出一個檔案。只有 Linux 用：它的 tar 解不開 zip，又不是每台都裝了 unzip。
 * 檔案都是自己寫死網址下載來的（幾十 MB），不處理加密、分卷與超過 4 GB 的 zip64。
 */

const fs = require('fs')
const zlib = require('zlib')

const END_MARK = 0x06054b50
const ENTRY_MARK = 0x02014b50
const LOCAL_MARK = 0x04034b50
const END_BYTES = 22
/** 檔尾註解最長 65535，結尾記號一定在這範圍內 */
const TAIL_BYTES = END_BYTES + 0xffff
const STORED = 0
const DEFLATED = 8

function findEntry(zip, member) {
  let end = zip.length - END_BYTES
  const stop = Math.max(0, zip.length - TAIL_BYTES)
  while (end >= stop && zip.readUInt32LE(end) !== END_MARK) end -= 1
  if (end < stop) throw new Error('zip: no end record')
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  for (let i = 0; i < count && zip.readUInt32LE(at) === ENTRY_MARK; i += 1) {
    const nameEnd = at + 46 + zip.readUInt16LE(at + 28)
    if (zip.toString('utf8', at + 46, nameEnd) === member) {
      return { method: zip.readUInt16LE(at + 10), packed: zip.readUInt32LE(at + 20), size: zip.readUInt32LE(at + 24), local: zip.readUInt32LE(at + 42) }
    }
    at = nameEnd + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }
  throw new Error(`zip: no ${member}`)
}

/**
 * @param {string} file zip 檔
 * @param {string} member 壓縮檔裡的完整路徑
 * @returns {Buffer}
 */
function readZipMember(file, member) {
  const zip = fs.readFileSync(file)
  const { method, packed, size, local } = findEntry(zip, member)
  if (zip.readUInt32LE(local) !== LOCAL_MARK) throw new Error('zip: bad local header')
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
  const body = zip.subarray(start, start + packed)
  if (![STORED, DEFLATED].includes(method)) throw new Error(`zip: method ${method}`)
  const data = method === STORED ? body : zlib.inflateRawSync(body, { maxOutputLength: size })
  if (data.length !== size) throw new Error('zip: wrong size')
  return data
}

module.exports = { readZipMember }
