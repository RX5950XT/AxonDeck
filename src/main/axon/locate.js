'use strict'

/**
 * 在圖上找東西的位置，給 `<x-marks>` 圈。截圖附的按鈕清單沒有、或圖是使用者貼的才用得到。
 * 模型看圖猜位置不太準，所以問兩次：先看整張找大概在哪，再把那一塊放大看一次（命中 76% → 92%）。
 * 還是會差一點，畫面上會註明是估的。
 */

const fs = require('fs/promises')
const { NAME_RE, imagePath, readImage, saveImage } = require('./gallery')
const { decode } = require('./pixels')
const { params, string, text } = require('./tools')

const LOOK_EDGE = 1600
const LOOK_QUALITY = 82
/** 第二次看的那一塊占整張的寬、高（1600×1000 的圖約 800×500） */
const ZOOM = 0.5
/** 東西本身就很大：放大也不會更清楚 */
const BIG = 0.35
const MAX_THINGS = 4

const question = (what) => `找出圖上的這個東西，框要剛好包住它：
${what}

座標用 0 到 1 的小數（小數點後三位）：左上角是 0,0，右下角是 1,1。
只回 JSON，不要別的字：{"box":[x1,y1,x2,y2]}。圖上沒有就回 {"box":null}`

/** @returns {number[] | null} 0–1 的 [左,上,右,下] */
function boxIn(reply) {
  const [x1, y1, x2, y2] = (reply.match(/\[([-\d.,\s]+)\]/)?.[1] || '').split(',').map(Number)
  return [x1, y1, x2, y2].every((value) => value >= 0 && value <= 1) && x2 > x1 && y2 > y1 ? [x1, y1, x2, y2] : null
}

/** 圖的一塊（0–1）縮放到模型看得清楚的大小 */
function cut(photon, full, [x1, y1, x2, y2]) {
  const [width, height] = [full.get_width(), full.get_height()]
  const part = photon.crop(full, Math.round(x1 * width), Math.round(y1 * height), Math.round(x2 * width), Math.round(y2 * height))
  const scale = LOOK_EDGE / Math.max(part.get_width(), part.get_height())
  const small = photon.resize(part, Math.round(part.get_width() * scale), Math.round(part.get_height() * scale), photon.SamplingFilter.CatmullRom)
  const bytes = Buffer.from(small.get_bytes_jpeg(LOOK_QUALITY))
  part.free()
  small.free()
  return bytes
}

/** @param {(prompt: string, jpeg: Buffer, signal?: AbortSignal) => Promise<string>} see */
async function findBox(photon, full, what, see, signal) {
  const first = boxIn(await see(question(what), cut(photon, full, [0, 0, 1, 1]), signal))
  if (!first || first[2] - first[0] > BIG || first[3] - first[1] > BIG) return first
  const from = (low, high) => Math.min(1 - ZOOM, Math.max(0, (low + high - ZOOM) / 2))
  const [left, top] = [from(first[0], first[2]), from(first[1], first[3])]
  const second = boxIn(await see(question(what), cut(photon, full, [left, top, left + ZOOM, top + ZOOM]), signal))
  return second ? [left + second[0] * ZOOM, top + second[1] * ZOOM, left + second[2] * ZOOM, top + second[3] * ZOOM] : first
}

/** @param {{ dir: string, see: (prompt: string, jpeg: Buffer, signal?: AbortSignal) => Promise<string> }} deps dir＝這段對話的資料夾 */
function createLocateTool({ dir, see }) {
  return {
    name: 'find_in_image',
    label: '在圖上找位置',
    description: '找出圖上某個東西在哪裡，回傳可以圈起來的編號。截圖附的清單裡沒有、或圖是使用者貼的才用；清單裡有的直接用清單的編號，比較準。',
    parameters: params({
      image: string('圖名，例如 p4.jpg'),
      things: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_THINGS, description: '每個要圈的東西長什麼樣、在圖的哪裡，寫到只看圖就找得到' }
    }),
    async execute(_id, { image, things }, signal) {
      if (!NAME_RE.test(image)) throw new Error('image 要給圖名，例如 p4.jpg')
      const bytes = await fs.readFile(imagePath(dir, image)).catch(() => { throw new Error(`沒有 ${image} 這張圖`) })
      const photon = require('@silvia-odwyer/photon-node')
      const full = decode(bytes)
      const boxes = await Promise.all(things.map((what) => findBox(photon, full, what, see, signal))).finally(() => full.free())
      if (!boxes.some(Boolean)) throw new Error('圖上找不到。換個說法再找一次，還是沒有就跟使用者說找不到，不要亂圈。')
      const { about } = await readImage(dir, image)
      const items = [...about.items || []]
      const lines = things.map((what, index) => {
        if (!boxes[index]) return `找不到：${what}`
        items.push({ box: boxes[index].map((value) => Math.round(value * 1000)), guess: true })
        return `${items.length}：${what}`
      })
      // 存成新的一張：原本那張可能已經畫在前面的回答裡，不去改它
      const name = await saveImage(dir, bytes, { ...about, items })
      return text(`找到了，圖名改用 ${name}（同一張圖，多了位置）：\n${lines.join('\n')}\n直接把 <x-marks src="${name}"> 寫進回答就好。圖名不是資料夾裡的檔案，不用去找或打開檢查。`)
    }
  }
}

module.exports = { createLocateTool }
