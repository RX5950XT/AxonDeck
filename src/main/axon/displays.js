'use strict'

/**
 * 多螢幕的編號、位置說法與大小。純函式（不需要 electron）：AI 看到的、設定頁寫的、使用者嘴上說的要是同一套，
 * 不然設定頁寫「中間上方」、AI 卻叫它「左側上方」。
 */

/** 依實體位置左到右、上到下排序：第一塊就是「螢幕1」 */
function sortDisplays(displays) {
  return [...(Array.isArray(displays) ? displays : [])].sort((a, b) => {
    const dx = (a.bounds?.x || 0) - (b.bounds?.x || 0)
    if (Math.abs(dx) > 60) return dx
    return (a.bounds?.y || 0) - (b.bounds?.y || 0)
  })
}

/** 縮放過的寬高換回實體像素會差一點點，靠攏到 8 的倍數（2559 → 2560） */
function snapPx(dip, scale) {
  const raw = Math.round((Number(dip) || 0) * scale)
  if (Math.abs(scale - 1) < 0.01) return raw
  const near8 = Math.round(raw / 8) * 8
  return Math.abs(raw - near8) <= 1 ? near8 : raw
}

function physicalSize(display) {
  const scale = Number(display?.scaleFactor) || 1
  return { width: snapPx(display?.bounds?.width, scale), height: snapPx(display?.bounds?.height, scale) }
}

/**
 * 每塊螢幕在整個桌面的位置（「左側」「中間上方」「右側下方」），順序跟傳進來的一樣；只有一塊就是空字串。
 * @param {Electron.Display[]} displays @returns {string[]}
 */
function positionLabels(displays) {
  const axis = (from, size, names) => {
    const middles = displays.map(({ bounds }) => bounds[from] + bounds[size] / 2)
    const average = displays.reduce((sum, { bounds }) => sum + bounds[size], 0) / displays.length
    const [low, high] = [Math.min(...middles), Math.max(...middles)]
    // 只差一點點是沒對齊，不算兩排
    if (high - low < average * 0.35) return middles.map(() => '')
    return middles.map((at) => (at <= low + average * 0.25 ? names[0] : at >= high - average * 0.25 ? names[2] : names[1]))
  }
  const across = axis('x', 'width', ['左側', '中間', '右側'])
  const down = axis('y', 'height', ['上方', '中層', '下方'])
  return displays.map((_, i) => across[i] + down[i])
}

const SCREEN = '(?:的|那|這)*(?:個|塊|台)?(?:螢幕|畫面|桌面|screen)'
const DIGITS = '一二三四五六七八九'
const named = (body) => new RegExp(`^${body}$`, 'i')
const PLAIN = named(`(?:整個|全部)?${SCREEN}([1-9${DIGITS}])?`)
const NTH = named(`第?([1-9${DIGITS}])號?${SCREEN}`)
const ROLE = named(`(?:(主要?)|(副|次要?)|(另外?一|其他|別)|(?:目前|現在|我?正?在?看))${SCREEN}`)
const SIDE = named(`最?(?:(左|右|中)(?:間|央|邊|側|方|面)?)?(?:(上|下|中層)(?:邊|側|方|面)?)?${SCREEN}`)
const SIDE_LABEL = { 左: '左側', 右: '右側', 中: '中間', 上: '上方', 下: '下方', 中層: '中層' }

/**
 * 模型與使用者怎麼稱呼一塊螢幕：「螢幕2」「第二個螢幕」「左上螢幕」「中間那塊螢幕」「副螢幕」「我看的螢幕」。
 * @param {string} name @param {Electron.Display[]} displays
 * @param {{ primaryId: number, current: Electron.Display }} where `current`＝沒指定哪一塊時用的
 * @returns {{ display?: Electron.Display } | null} 不是在講螢幕回 null；是在講螢幕但沒有那一塊，`display` 是空的
 */
function findDisplay(name, displays, { primaryId, current }) {
  // 清單上的寫法「螢幕2（左側、主螢幕）」可能整段照抄
  const said = String(name || '').replace(/[（(].*$/, '').replace(/\s+/g, '')
  const ordered = sortDisplays(displays)
  const number = said.match(PLAIN) || said.match(NTH)
  if (number) return { display: number[1] ? ordered[(Number(number[1]) || DIGITS.indexOf(number[1]) + 1) - 1] : current }
  const role = said.match(ROLE)
  if (role) {
    const [, main, second, other] = role
    if (main) return { display: ordered.find(({ id }) => id === primaryId) }
    if (second) return { display: ordered.find(({ id }) => id !== primaryId) }
    return { display: other ? ordered.find(({ id }) => id !== current?.id) : current }
  }
  const side = said.match(SIDE)
  if (!side) return null
  if (ordered.length === 1) return { display: ordered[0] }
  const labels = positionLabels(ordered)
  const [across, down] = [SIDE_LABEL[side[1]] || '', SIDE_LABEL[side[2]] || '']
  const at = labels.findIndex((label) => label.includes(across) && label.includes(down))
  // 上下疊的時候，「中間」那塊叫中層
  return { display: ordered[at < 0 && across === '中間' && !down ? labels.indexOf('中層') : at] }
}

module.exports = { sortDisplays, snapPx, physicalSize, positionLabels, findDisplay }
