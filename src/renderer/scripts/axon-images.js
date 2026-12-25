/**
 * 回答裡的照片、AI 生的圖與截圖：模型只寫圖名（`![說明](p12.jpg)`），這裡跟 main 拿檔案來畫。
 * 它寫的網址一律不載：網址本身就能夾帶資料，讀過惡意網頁的模型會被騙去寫。
 */

export const IMAGE_NAME = /^p\d{1,6}\.(?:jpg|png|webp|gif)$/

/** @typedef {{ blob: Blob, url: string, about: { kind?: string, title?: string, page?: string, credit?: string, license?: string,
 *   items?: Array<{ box: number[], guess?: boolean }> } }} Picture items＝圖上可以圈的東西 */

/** 目前這段對話的圖，換對話就整批放掉 @param {(name: string) => Promise<{ bytes: Uint8Array, mime: string, about: any }>} load */
export function createImages(load) {
  /** @type {Map<string, Promise<Picture | null>>} */
  const cache = new Map()
  const fetchOne = async (name) => {
    try {
      const { bytes, mime, about } = await load(name)
      const blob = new Blob([/** @type {BlobPart} */ (bytes)], { type: mime })
      return { blob, url: URL.createObjectURL(blob), about }
    } catch { return null }
  }
  return {
    get(name) {
      if (!cache.has(name)) cache.set(name, fetchOne(name))
      return /** @type {Promise<Picture | null>} */ (cache.get(name))
    },
    clear() {
      for (const picture of cache.values()) void picture.then((row) => { if (row) URL.revokeObjectURL(row.url) })
      cache.clear()
    }
  }
}

function make(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

/** 照片是別人拍的、圖是 AI 畫的，都要讓使用者看得出來；沒什麼好註明的回 null */
export function creditOf({ kind, page, credit, license }) {
  if (kind === 'made') return make('span', 'axon-credit', 'AI 生成')
  if (kind !== 'photo') return null
  const text = [credit, license].filter(Boolean).join('，')
  const link = make('a', 'axon-credit', `照片：${text || '來源'}`)
  link.href = page
  link.target = '_blank'
  link.rel = 'noreferrer'
  return link
}

/**
 * 文字之間的一張圖。
 * @param {string} label @param {string} name
 * @param {{ images: { get: (name: string) => Promise<Picture | null> }, onImage: (url: string) => void }} ctx
 */
export function photoFigure(label, name, ctx) {
  const figure = make('span', 'axon-photo')
  void ctx.images.get(name).then(async (picture) => {
    if (!picture) { figure.append(make('span', 'axon-credit', `（找不到「${label || name}」這張圖）`)); return }
    const img = make('img')
    img.src = picture.url
    img.alt = label
    img.tabIndex = 0
    img.addEventListener('click', () => ctx.onImage(picture.url))
    img.addEventListener('keydown', (event) => { if (event.key === 'Enter') ctx.onImage(picture.url) })
    // 解好碼、知道多高才放進去，畫面只跳一次
    await img.decode().catch(() => {})
    const caption = make('span', 'axon-photo-caption', label)
    const credit = creditOf(picture.about)
    if (credit) caption.append(credit)
    figure.append(img, caption)
  })
  return figure
}
