'use strict'

/**
 * 把圖檔解開成像素，給縮圖與看圖找位置用。解碼在 wasm 裡做，怪檔案傷不到程式本身。
 * photon 不理會手機照片記的方向，轉成 JPEG 時透明的地方會變黑，都在這裡先弄好。
 */

const { sizeOf } = require('./gallery')

/** 解開後一個像素 4 bytes；再大的照片也用不到這麼多 */
const MAX_PIXELS = 60 * 1000 * 1000
const ORIENTATION = 0x0112

/** 手機照片直著拍也存成橫的，另外記「要轉幾度」（EXIF 的 1–8，1＝不用轉） */
function turnOf(bytes) {
  for (let at = 2; at + 20 < bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda; at += 2 + bytes.readUInt16BE(at + 2)) {
    if (bytes[at + 1] !== 0xe1 || bytes.toString('latin1', at + 4, at + 8) !== 'Exif') continue
    const tiff = bytes.subarray(at + 10, at + 2 + bytes.readUInt16BE(at + 2))
    const little = tiff[0] === 0x49
    const read16 = (from) => (from + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(from) : tiff.readUInt16BE(from))
    const start = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
    for (let row = 0; row < read16(start); row += 1) {
      const entry = start + 2 + row * 12
      if (read16(entry) !== ORIENTATION) continue
      const turn = read16(entry + 8)
      return turn >= 1 && turn <= 8 ? turn : 1
    }
    return 1
  }
  return 1
}

/** 照 `turn` 轉正，透明的地方鋪白 */
function redraw(from, width, height, turn) {
  const [flipX, flipY, swap] = [[2, 3, 7, 8].includes(turn), [3, 4, 6, 7].includes(turn), turn > 4]
  const to = new Uint8Array(from.length)
  const across = swap ? height : width
  for (let y = 0, at = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, at += 4) {
      const [a, b] = [flipX ? width - 1 - x : x, flipY ? height - 1 - y : y]
      const put = (swap ? a * across + b : b * across + a) * 4
      const alpha = from[at + 3] / 255
      for (let c = 0; c < 3; c += 1) to[put + c] = from[at + c] * alpha + 255 * (1 - alpha)
      to[put + 3] = 255
    }
  }
  return to
}

/** @param {Buffer} bytes @returns {any} photon 的圖，用完要 `free()`；解不開就丟錯 */
function decode(bytes) {
  const size = sizeOf(bytes)
  if (!size || size[0] * size[1] > MAX_PIXELS) throw new Error('這張圖太大或格式看不懂')
  const { PhotonImage } = require('@silvia-odwyer/photon-node')
  const image = PhotonImage.new_from_byteslice(bytes)
  const jpeg = bytes[0] === 0xff
  const turn = jpeg ? turnOf(bytes) : 1
  if (jpeg && turn === 1) return image
  const [width, height] = [image.get_width(), image.get_height()]
  const pixels = redraw(image.get_raw_pixels(), width, height, turn)
  image.free()
  return new PhotonImage(pixels, turn > 4 ? height : width, turn > 4 ? width : height)
}

const RGB = 2
const RGBA = 3
/** PDF 頁面「要轉幾度」換成跟照片一樣的記法 */
const TURNS = { 0: 1, 90: 6, 180: 3, 270: 8 }

/** pdf.js 解出來的圖：黑白一個像素 1 bit（1＝白），或彩色 3、4 bytes */
function toRgba({ data, width, height, kind }) {
  const out = new Uint8Array(width * height * 4).fill(255)
  const row = (width + 7) >> 3
  for (let i = 0; i < width * height; i += 1) {
    if (kind === RGB) for (let c = 0; c < 3; c += 1) out[i * 4 + c] = data[i * 3 + c]
    else if (!(data[Math.floor(i / width) * row + ((i % width) >> 3)] & (0x80 >> (i % width & 7)))) out.fill(0, i * 4, i * 4 + 3)
  }
  return out
}

/** 掃描 PDF 裡的一頁圖 @param {{ data: Uint8Array, width: number, height: number, kind: number }} raw @param {number} rotate 0、90、180、270 */
function fromPdf(raw, rotate) {
  if (raw.width * raw.height > MAX_PIXELS) throw new Error('這一頁的圖太大')
  const { PhotonImage } = require('@silvia-odwyer/photon-node')
  const pixels = raw.kind === RGBA ? new Uint8Array(raw.data) : toRgba(raw)
  const turn = TURNS[rotate] || 1
  if (turn === 1) return new PhotonImage(pixels, raw.width, raw.height)
  return new PhotonImage(redraw(pixels, raw.width, raw.height, turn), turn > 4 ? raw.height : raw.width, turn > 4 ? raw.width : raw.height)
}

module.exports = { decode, fromPdf }
