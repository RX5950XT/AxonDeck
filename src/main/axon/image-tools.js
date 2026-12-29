'use strict'

/**
 * 跟圖有關的工具：找真實照片、用 AI 生一張、拿電腦裡的圖檔。圖存進這段對話的圖庫，模型拿到圖名，寫進回答使用者才看得到。
 */

const fs = require('fs/promises')
const { generate } = require('../chat-imagegen')
const { NAME_RE, imagePath, saveImage, sizeOf } = require('./gallery')
const { decode } = require('./pixels')
const { resolvePath } = require('./scope')
const { params, string } = require('./tool-kit')

/** 給模型看的縮圖：看得出是不是那個東西就好，省 token */
const LOOK_EDGE = 512
const LOOK_QUALITY = 78
const MADE_LOOK_EDGE = 768
const MAX_REFERENCES = 3
const MAX_FILE_BYTES = 12 * 1024 * 1024
/** 生圖一張常常要半分鐘以上 */
const MAKE_TIMEOUT_MS = 180 * 1000
const SHAPES = { 橫: ['3:2', '1536x1024'], 直: ['2:3', '1024x1536'], 方: ['1:1', '1024x1024'], 寬: ['16:9', '1792x1024'] }
/** 2K 跟 1K 同價，字比較清楚 */
const FINE = /^meta\/muse-image/
const DATA_URL_RE = /^data:image\/\w+;base64,(.+)$/s

/** 縮小成 JPEG；解不開就丟錯 */
const shrink = (bytes, edge) => toJpeg(decode(bytes), edge)

/** @param {any} full photon 的圖，用完會收掉 */
function toJpeg(full, edge) {
  const { resize, SamplingFilter } = require('@silvia-odwyer/photon-node')
  const [width, height] = [full.get_width(), full.get_height()]
  const scale = Math.min(1, edge / Math.max(width, height))
  const small = resize(full, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), SamplingFilter.Triangle)
  const out = Buffer.from(small.get_bytes_jpeg(LOOK_QUALITY))
  full.free()
  small.free()
  return out
}

const picture = (bytes) => ({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/jpeg' })

/** 找來的一批照片：能解開的才存。@returns {Promise<Array<{ name: string, photo: any, look: Buffer }>>} */
async function keepPhotos(dir, photos) {
  const rows = []
  for (const photo of photos) {
    let look
    try { look = shrink(photo.bytes, LOOK_EDGE) } catch { continue }
    const { title, page, site, credit, license } = photo
    rows.push({ name: await saveImage(dir, photo.bytes, { kind: 'photo', title, page, credit: credit || site, license }), photo, look })
  }
  return rows
}

/** 圖庫裡的圖名，或電腦裡的檔案 */
async function readPicture(dir, cwd, from) {
  const file = NAME_RE.test(from) ? imagePath(dir, from) : resolvePath(cwd, from)
  const bytes = await fs.readFile(file).catch(() => { throw new Error(`讀不到「${from}」`) })
  if (bytes.length > MAX_FILE_BYTES) throw new Error(`「${from}」太大了`)
  return bytes
}

/** 要拿來改的圖 */
async function readReference(dir, cwd, from) {
  const bytes = await readPicture(dir, cwd, from)
  return `data:image/jpeg;base64,${shrink(bytes, 1600).toString('base64')}`
}

/** OpenRouter 收比例，其他家（反向代理、OpenAI 相容）收像素大小 */
function requestOf(maker, shape) {
  const [aspectRatio, size] = SHAPES[shape]
  if (!maker.openRouter) return { options: {}, extra: { size } }
  const fine = FINE.test(maker.id)
  return { options: { aspectRatio, ...(fine ? { resolution: '2K' } : {}) }, extra: { provider: { data_collection: 'deny' }, ...(fine ? { output_format: 'jpeg' } : {}) } }
}

function whyFailed(status) {
  if (status === 402) return '帳號餘額不夠，沒有畫成。'
  if (status === 404) return '這顆生圖模型在使用者的帳號不能用（可能被 OpenRouter 的隱私設定排除），請使用者到「Axon 設定」換一顆。'
  if (status === 429) return '生圖模型現在太多人用，等一下再試。'
  if (status === 400 || status === 403 || status === 422) return '生圖模型不收這個要求，可能是內容被擋下來。換個說法，或照實告訴使用者。'
  return `生圖失敗（${status}）。`
}

/**
 * @param {{ dir: string, cwd: string, finder: { find: (query: string, signal?: AbortSignal) => Promise<any[]> },
 *   maker: { id: string, baseUrl: string, key: string, openRouter: boolean } | null,
 *   onFound: (names: string[]) => void, onSpent: (usd: number) => void }} deps dir＝這段對話的資料夾
 */
function createImageTool({ dir, cwd, finder, maker, onFound, onSpent }) {
  /** 一次只生一張：每張都要錢 */
  let making = Promise.resolve()

  async function find({ query }, signal) {
    if (!query) throw new Error('find 要給 query')
    const rows = await keepPhotos(dir, await finder.find(query, signal))
    if (!rows.length) throw new Error('沒找到照片。換個說法或換英文再找一次，還是沒有就只寫字，不要放不相干的圖。')
    onFound(rows.map((row) => row.name))
    const list = rows.map(({ name, photo }) => `${name}：${photo.title}（${photo.site}）`).join('\n')
    return {
      content: [{ type: 'text', text: `縮圖照這個順序：\n${list}\n\n放進回答：![說明](${rows[0].name})。出處會自動標在圖下面。` }, ...rows.map((row) => picture(row.look))],
      details: { links: rows.map(({ photo }) => ({ title: photo.title, url: photo.page })) }
    }
  }

  async function make({ prompt, shape = '方', from = [] }, signal) {
    if (!prompt) throw new Error('make 要給 prompt')
    if (from.length && !maker.openRouter) throw new Error('目前選的生圖模型不能拿圖來改，請使用者到「Axon 設定」換一顆 OpenRouter 的。')
    signal?.throwIfAborted()
    const references = await Promise.all(from.map((one) => readReference(dir, cwd, one)))
    const result = await generate({
      apiUrl: maker.baseUrl, apiKey: maker.key, model: maker.id, prompt, references, ...requestOf(maker, shape), guessSize: false,
      signal: AbortSignal.any([AbortSignal.timeout(MAKE_TIMEOUT_MS), ...(signal ? [signal] : [])])
    })
    if (!result.ok) throw new Error(whyFailed(result.status))
    onSpent(result.cost)
    const bytes = Buffer.from(result.images[0]?.match(DATA_URL_RE)?.[1] || '', 'base64')
    if (!bytes.length) throw new Error('生圖模型沒有給圖，可能是內容被擋下來。')
    const name = await saveImage(dir, bytes, { kind: 'made' })
    return {
      content: [{ type: 'text', text: `畫好了，使用者還看不到，放進回答才看得到：![說明](${name})。\n原檔在 ${imagePath(dir, name)}，使用者要存檔就從那裡複製。` }, picture(shrink(bytes, MADE_LOOK_EDGE))],
      details: {}
    }
  }

  async function show({ path: file }) {
    if (!file) throw new Error('show 要給 path')
    const bytes = await readPicture(dir, cwd, file)
    if (!sizeOf(bytes)) throw new Error('只能放 png、jpg、webp、gif')
    const name = await saveImage(dir, bytes, { kind: 'file' })
    return { content: [{ type: 'text', text: `放進回答才看得到：![說明](${name})` }], details: {} }
  }

  function inLine(args, signal) {
    const turn = making.then(() => make(args, signal))
    making = turn.catch(() => {})
    return turn
  }

  const run = { find, show, ...(maker ? { make: inLine } : {}) }
  return {
    name: 'image',
    label: '圖片',
    description: `把圖放進回答用的，回傳圖名。action：
- find 找真實的照片（景點、商品、食物、人物、動植物、實物構造），回最多 6 張縮圖。看過、確定是那個東西才放進回答，沒放的會自動丟掉
- show 拿電腦裡的圖檔（你做好的海報、圖表，資料夾裡的照片）。檔案改過要重拿${maker ? `
- make 用 AI 生一張或拿現有的圖改（換風格、換背景、加東西）。使用者說「畫…」「做一張海報／插畫／卡片」時第一步就用它，十秒就好，中文字也寫得對，不用先讀 Skill、列檔案或自己排版。每張都要花錢，使用者要圖時才用` : ''}`,
    parameters: params({
      action: { type: 'string', enum: Object.keys(run) },
      query: string('find：要找什麼，一次一樣東西，名稱寫完整。找不到就換英文'),
      path: string('show：圖檔的路徑'),
      ...(maker ? {
        prompt: string('make：主體、場景、風格、光線、構圖；圖上要出現的字用「」原樣寫出來'),
        shape: { type: 'string', enum: Object.keys(SHAPES), description: 'make：橫 3:2、直 2:3、方 1:1、寬 16:9' },
        from: { type: 'array', items: { type: 'string' }, maxItems: MAX_REFERENCES, description: 'make：要拿來改或參考的圖，圖名（p3.jpg）或檔案路徑' }
      } : {})
    }, ['action']),
    execute: (_id, { action, ...args }, signal) => run[action](args, signal)
  }
}

module.exports = { createImageTool, picture, toJpeg }
