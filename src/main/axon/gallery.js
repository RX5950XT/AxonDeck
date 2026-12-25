'use strict'

/**
 * 一段對話用到的圖：找到的照片、AI 生的圖、螢幕截圖、使用者貼的圖，存在那段對話的 `images/` 裡。
 * 模型只看到短短的圖名（`p12.jpg`），寫進回答時畫面再來這裡拿；它寫的網址一律不載，免得圖片網址把資料帶出去。
 */

const fs = require('fs/promises')
const path = require('path')
const { fail } = require('../user-error')

const NAME_RE = /^p\d{1,6}\.(?:jpg|png|webp|gif)$/
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }

const boxOf = (dir) => path.join(dir, 'images')
const aboutFile = (name) => `${path.parse(name).name}.json`

/** 看檔頭，不信別人說的格式 */
function typeOf(bytes) {
  const head = bytes.subarray(0, 12).toString('latin1')
  if (head.startsWith('\xff\xd8\xff')) return 'jpg'
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png'
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'webp'
  return /^GIF8[79]a/.test(head) ? 'gif' : ''
}

/** JPEG 的長寬在 SOF 段，前面有幾段不一定 */
function jpegSize(bytes) {
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; at += 2 + bytes.readUInt16BE(at + 2)) {
    const mark = bytes[at + 1]
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)]
  }
  return null
}

function webpSize(bytes) {
  const kind = bytes.toString('latin1', 12, 16)
  if (kind === 'VP8X') return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1]
  if (kind === 'VP8 ') return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
  if (kind !== 'VP8L') return null
  const bits = bytes.readUInt32LE(21)
  return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
}

/** 只看檔頭就知道長寬：解碼前先擋掉「檔案很小、展開很大」的圖。看不出來回 null */
function sizeOf(bytes) {
  if (bytes.length < 32) return null
  const type = typeOf(bytes)
  if (type === 'png') return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  if (type === 'gif') return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)]
  if (type === 'webp') return webpSize(bytes)
  return type === 'jpg' ? jpegSize(bytes) : null
}

/**
 * @param {string} dir 那段對話的資料夾 @param {Buffer} bytes
 * @param {{ kind: 'photo' | 'made' | 'screen' | 'user' | 'file', title?: string, page?: string, credit?: string, license?: string,
 *   items?: Array<{ box: number[], guess?: boolean }> }} about items＝可以圈的東西（編號從 1），box 是千分比 [左,上,右,下]，guess＝看圖估的
 * @returns {Promise<string>} 圖名
 */
async function saveImage(dir, bytes, about) {
  const type = typeOf(bytes)
  if (!type) throw fail('BAD_IMAGE', '這張圖的格式看不懂')
  const box = boxOf(dir)
  await fs.mkdir(box, { recursive: true })
  const used = (await fs.readdir(box)).map((name) => Number(name.match(/^p(\d+)\./)?.[1] || 0))
  // 說明檔先占住號碼：主程序與代理程序可能同時在存
  for (let next = Math.max(0, ...used) + 1; ; next += 1) {
    try {
      await fs.writeFile(path.join(box, `p${next}.json`), JSON.stringify(about), { flag: 'wx' })
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    await fs.writeFile(path.join(box, `p${next}.${type}`), bytes)
    return `p${next}.${type}`
  }
}

/** @returns {Promise<{ bytes: Buffer, mime: string, about: any }>} */
async function readImage(dir, name) {
  if (!NAME_RE.test(name)) throw fail('NO_IMAGE', '沒有這張圖')
  const [bytes, about] = await Promise.all([
    fs.readFile(path.join(boxOf(dir), name)),
    fs.readFile(path.join(boxOf(dir), aboutFile(name)), 'utf8').then(JSON.parse).catch(() => ({}))
  ]).catch(() => { throw fail('NO_IMAGE', '沒有這張圖') })
  return { bytes, mime: MIME[path.extname(name).slice(1)], about }
}

/**
 * 找來卻沒放進回答的照片只留最近 `keep` 張，不然「日常」會越積越多。
 * 還沒用到的記在檔案裡：代理程序閒置就收掉，記在記憶體會忘記。
 * @param {string} dir @param {string[]} found 剛找到的 @param {string} said 回答裡寫了什麼 @param {number} keep
 */
async function dropSpares(dir, found, said, keep) {
  const file = path.join(boxOf(dir), 'spares.json')
  const before = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => [])
  if (!found.length && !before.length) return
  const unused = [...before, ...found].filter((name) => NAME_RE.test(name) && !said.includes(name))
  const old = unused.slice(0, Math.max(0, unused.length - keep))
  for (const name of old) {
    await Promise.all([name, aboutFile(name)].map((one) => fs.rm(path.join(boxOf(dir), one), { force: true })))
  }
  await fs.writeFile(file, JSON.stringify(unused.slice(old.length)))
}

module.exports = { NAME_RE, imagePath: (dir, name) => path.join(boxOf(dir), name), saveImage, readImage, dropSpares, sizeOf }
