'use strict'

/** 背景圖片：轉成引擎要的 1920×1080 原始像素（BGRA），另外做一張給畫面看的縮圖。 */

const fs = require('fs')
const path = require('path')
const { fail } = require('../user-error')

const SIZE = { width: 1920, height: 1080 }
const THUMB_WIDTH = 320
const MAX_BYTES = 64 * 1024 * 1024

/**
 * @param {string} file 使用者選的圖
 * @param {string} root 存放資料夾
 * @returns {{ image: string, thumb: string }}
 */
function importPicture(file, root) {
  if (fs.statSync(file).size > MAX_BYTES) throw fail('STUDIO_BAD_IMAGE', '這張圖片太大了，請選 64 MB 以下的。')
  const { nativeImage } = require('electron')
  const source = nativeImage.createFromPath(file)
  if (source.isEmpty()) throw fail('STUDIO_BAD_IMAGE', '這張圖片打不開，請換一張 JPG 或 PNG。')
  const { width, height } = source.getSize()
  const scale = Math.max(SIZE.width / width, SIZE.height / height)
  const scaled = { width: Math.max(SIZE.width, Math.round(width * scale)), height: Math.max(SIZE.height, Math.round(height * scale)) }
  const picture = source.resize({ ...scaled, quality: 'best' }).crop({
    x: Math.floor((scaled.width - SIZE.width) / 2), y: Math.floor((scaled.height - SIZE.height) / 2), ...SIZE
  })
  fs.mkdirSync(root, { recursive: true })
  // 檔名帶時間：引擎看到路徑變了才知道要重讀
  const image = path.join(root, `background-${Date.now()}.bgra`)
  fs.writeFileSync(image, picture.toBitmap())
  return { image, thumb: `data:image/jpeg;base64,${picture.resize({ width: THUMB_WIDTH }).toJPEG(80).toString('base64')}` }
}

module.exports = { importPicture }
