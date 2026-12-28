/** 手機 ↔ 電腦搬檔案，一段一段送。 */
import { bytesOf, desk, native, on } from './bridge.js'

const PART = 180 * 1024

async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let text = ''
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(text)
}

/** @param {File} file @param {(ratio: number) => void} [progress] @returns {Promise<string>} 電腦上的路徑 */
export async function upload(file, progress) {
  const { id } = await desk('remote:uploadBegin', file.name || 'photo.jpg')
  for (let at = 0; at < file.size; at += PART) {
    await desk('remote:uploadPart', id, await base64(file.slice(at, at + PART)))
    progress?.(Math.min(1, (at + PART) / file.size))
  }
  return (await desk('remote:uploadEnd', id)).path
}

/** @param {(offset: number) => Promise<{ size: number, name: string, data: string }>} read @returns {Promise<{ name: string, blob: Blob }>} */
async function gather(read) {
  const parts = []
  let at = 0
  for (;;) {
    const part = await read(at)
    const bytes = bytesOf(part.data)
    parts.push(bytes)
    at += bytes.length
    if (at >= part.size || !bytes.length) return { name: part.name, blob: new Blob(parts) }
  }
}
export const download = (projectId, rel) => gather((offset) => desk('remote:fetch', projectId, rel, offset))
export const downloadPath = (path) => gather((offset) => desk('remote:fetchPath', path, offset))

const MAX_SIDE = 1600
/** 給模型看的照片：縮小再送，省流量也省 token @param {File} file @returns {Promise<string>} data URL */
export async function shrink(file) {
  const picture = await createImageBitmap(file)
  const ratio = Math.min(1, MAX_SIDE / Math.max(picture.width, picture.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(picture.width * ratio)
  canvas.height = Math.round(picture.height * ratio)
  canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.86)
}

/** 存檔的編號 → 等手機說這一段存好了 @type {Map<number, (answer: any) => void>} */
const saving = new Map()
let saves = 0
on('native:saved', (answer) => saving.get(answer.key)?.(answer))

/** 存進手機的「下載」 @param {{ name: string, blob: Blob }} file @returns {Promise<string>} 存好的檔名 */
export async function saveToPhone({ name, blob }) {
  const key = ++saves
  let id = ''
  try {
    for (let at = 0; ; at += PART) {
      const last = at + PART >= blob.size
      const data = await base64(blob.slice(at, at + PART))
      const answer = await new Promise((resolve) => { saving.set(key, resolve); native('savePart', { key, id, name, data, last }) })
      if (answer.error) throw new Error(answer.error)
      if (last) return answer.name
      id = answer.id
    }
  } finally { saving.delete(key) }
}
