'use strict'

const { screen } = require('electron')
const { resolveProbeExe, runProbe } = require('../native-probe')
const { isWindows } = require('../platform')
const { fail } = require('../user-error')
const { getSources, isWayland, ownWindowIds, pickSource, toDipRect, toScreenRect } = require('./capture')

/** 看一眼畫面：只在模型叫 look_at_screen 時拍一張，拍了什麼會放進對話給使用者看。 */

const MAX_SIDE = 1600
/** 整個螢幕存大一點：放大圈出來時字才清楚（給模型看的還是 MAX_SIDE） */
const SCREEN_SIDE = 2560
const JPEG_QUALITY = 82
const PROBE_MS = 6000
const MAX_ITEMS = 300
const MAX_NAME = 60
/** 圖示字型的字，模型看不懂 */
const ICON_GLYPHS = /[\uE000-\uF8FF]/g
const SCREEN_RE = /^(?:整個|全部)?(?:螢幕|畫面|桌面|screen)\s*(\d)?$/i
const REL_SCREEN_RE = /^(?:(?:最)?(左|右|上|下)(?:邊|側|方)?|(主)|(目前|現在|正(?:在)?看(?:的)?|我看(?:的)?))(?:那塊|那個|這塊|這個)?(?:螢幕|畫面|桌面)$/i

const sources = (type, side) => getSources({ types: [type], thumbnailSize: { width: side, height: side } })

/**
 * 畫面上按得到的東西與位置（Windows UIA、macOS 輔助使用、X11 AT-SPI）。模型挑編號，框由這裡給，才圈得準。
 * macOS 沒給「輔助使用」權限時清單是空的，只有外框。
 * 同時回傳目標本身的實體像素矩形 rect（第一行），讓亮邊框能精準框在 AI 實際看的地方。
 * @param {string[]} target `axondeck-probe ui-elements` 的參數
 * @returns {Promise<{ items: Array<{ kind: string, name: string, box: number[] }>, rect: { x: number, y: number, width: number, height: number } | null }>}
 */
async function pressables(target) {
  const exe = resolveProbeExe()
  if (!exe) return { items: [], rect: null }
  const out = await runProbe(exe, ['ui-elements', ...target], { timeoutMs: PROBE_MS }).catch((error) => { console.error('[axon] ui-elements:', error.message); return '' })
  const rows = out.toString().split(/\r?\n/).filter(Boolean).map((line) => {
    const [kind, left, top, right, bottom, ...name] = line.split('\t')
    return { kind, name: name.join(' ').replace(ICON_GLYPHS, '').trim().slice(0, MAX_NAME), sides: [left, top, right, bottom].map(Number) }
  })
  const [left, top, right, bottom] = rows.shift()?.sides || []
  if (!(right > left && bottom > top)) return { items: [], rect: null }
  const part = (value, from, to) => Math.round(Math.min(1, Math.max(0, (value - from) / (to - from))) * 1000)
  const items = rows.slice(0, MAX_ITEMS).map(({ kind, name, sides: [x1, y1, x2, y2] }) => ({
    kind, name, box: [part(x1, left, right), part(y1, top, bottom), part(x2, left, right), part(y2, top, bottom)]
  }))
  return { items, rect: toDipRect({ x: left, y: top, width: right - left, height: bottom - top }) }
}

function snapPx(dip, scale) {
  const raw = Math.round((Number(dip) || 0) * scale)
  if (Math.abs(scale - 1) < 0.01) return raw
  const near8 = Math.round(raw / 8) * 8
  return Math.abs(raw - near8) <= 1 ? near8 : raw
}

/** 依實體位置左到右、上到下排序，讓螢幕編號與多螢幕扭頭跟隨完全一致 */
function orderedDisplays(displays = screen.getAllDisplays()) {
  return [...displays].sort((a, b) => {
    const dx = a.bounds.x - b.bounds.x
    if (Math.abs(dx) > 60) return dx
    return a.bounds.y - b.bounds.y
  })
}

/** 計算各螢幕的位置標籤（左／中／右、上／下、橫向／直立、主螢幕、實體解析度） */
function inspectDisplays(displays = screen.getAllDisplays()) {
  const ordered = orderedDisplays(displays)
  const primaryId = screen.getPrimaryDisplay().id
  if (!ordered.length) return []
  const centers = ordered.map((d) => ({
    x: d.bounds.x + d.bounds.width / 2,
    y: d.bounds.y + d.bounds.height / 2
  }))
  const xs = centers.map((c) => c.x)
  const ys = centers.map((c) => c.y)
  const avgW = ordered.reduce((s, d) => s + d.bounds.width, 0) / ordered.length
  const avgH = ordered.reduce((s, d) => s + d.bounds.height, 0) / ordered.length
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const hasX = (maxX - minX) >= avgW * 0.35
  const hasY = (maxY - minY) >= avgH * 0.35
  return ordered.map((d, i) => {
    const c = centers[i]
    const pos = []
    if (hasX) pos.push(c.x <= minX + avgW * 0.25 ? '左側' : c.x >= maxX - avgW * 0.25 ? '右側' : '中間')
    if (hasY) pos.push(c.y <= minY + avgH * 0.25 ? '上方' : c.y >= maxY - avgH * 0.25 ? '下方' : '中層')
    const portrait = d.bounds.height > d.bounds.width
    const primary = d.id === primaryId
    const scale = Number(d.scaleFactor) || 1
    return {
      display: d,
      id: d.id,
      index: i + 1,
      pos: pos.join('') || '單一',
      portrait,
      primary,
      width: snapPx(d.bounds.width, scale),
      height: snapPx(d.bounds.height, scale),
      scale
    }
  })
}

/** 列出所有螢幕的編號、排列方向、解析度，以及使用者正看著／懸浮視窗／滑鼠所在螢幕 */
function describeDisplays(ctx = {}) {
  const info = inspectDisplays()
  if (!info.length) return '目前偵測不到螢幕。'
  const byId = (id) => (id != null ? info.find((r) => r.id === id) : null)
  const cursorDisp = byId(screen.getDisplayNearestPoint(screen.getCursorScreenPoint())?.id)
  const lookingDisp = byId(ctx.lookingDisplayId)
  const overlayDisp = byId(ctx.overlayDisplayId)
  if (info.length === 1) {
    const r = info[0]
    return `目前只有 1 塊螢幕：螢幕1（${r.portrait ? '直立，' : ''}${r.width}×${r.height}）。`
  }
  const rows = info.map((r) => {
    const tags = [r.pos]
    if (r.primary) tags.push('主螢幕')
    if (r.portrait) tags.push('直立')
    if (lookingDisp?.id === r.id) tags.push('使用者正看著')
    return `螢幕${r.index}（${tags.join('、')}，${r.width}×${r.height}）`
  })
  const notes = []
  if (lookingDisp) notes.push(`扭頭／眼神跟隨偵測到使用者目前正看著螢幕${lookingDisp.index}`)
  else if (ctx.gazeEnabled) notes.push('多螢幕扭頭跟隨已開啟（目前尚未鎖定新視線）')
  if (overlayDisp) notes.push(`懸浮視窗在螢幕${overlayDisp.index}`)
  if (cursorDisp) notes.push(`滑鼠游標在螢幕${cursorDisp.index}`)
  return `目前共有 ${info.length} 塊螢幕：${rows.join('；')}。${notes.length ? `${notes.join('，')}。` : ''}`
}

const SAMPLE_W = 48
const SAMPLE_H = 27
const DIFF_PIXEL_THRESHOLD = 18
const DIFF_MEAN_MIN = 5.5
const DIFF_RATIO_MIN = 0.04

const tinySample = (img) => img.resize({ width: SAMPLE_W, height: SAMPLE_H, quality: 'good' }).toBitmap()

/**
 * 比較兩張 48×27 BGRA 縮圖是否有實質畫面變化：
 * - 過濾系統時鐘跳動、閃爍游標、微小壓縮噪點（不浪費畫面額度）
 * - 切視窗、捲動、遊戲動作、跳出對話框時立刻放行
 */
function frameChanged(prev, next) {
  if (!Buffer.isBuffer(prev) || !Buffer.isBuffer(next) || prev.length !== next.length || prev.length < 4) return true
  const pixels = Math.floor(prev.length / 4)
  let totalDiff = 0
  let changedPixels = 0
  for (let i = 0; i < prev.length; i += 4) {
    const d = (Math.abs(prev[i] - next[i]) + Math.abs(prev[i + 1] - next[i + 1]) + Math.abs(prev[i + 2] - next[i + 2])) / 3
    totalDiff += d
    if (d >= DIFF_PIXEL_THRESHOLD) changedPixels += 1
  }
  return (totalDiff / pixels) >= DIFF_MEAN_MIN || (changedPixels / pixels) >= DIFF_RATIO_MIN
}

async function pack(source, text, target, { onCaptured, onRect, maxSide = MAX_SIDE, quality = JPEG_QUALITY, skipProbe = false, display = null } = {}) {
  onCaptured?.()
  const { width } = source.thumbnail.getSize()
  const seen = width > maxSide ? source.thumbnail.resize({ width: maxSide, quality: 'best' }) : source.thumbnail
  const { items, rect } = skipProbe ? { items: [], rect: null } : await pressables(target)
  const glowTarget = rect ? { bounds: rect } : display
  const captureRect = (display ? display.bounds : rect) || glowTarget?.bounds || null
  if (onRect) onRect(glowTarget)
  return {
    text,
    data: seen.toJPEG(quality).toString('base64'),
    sample: tinySample(seen),
    ...(seen === source.thumbnail || skipProbe ? {} : { full: source.thumbnail.toJPEG(JPEG_QUALITY).toString('base64') }),
    items,
    rect: captureRect ? { x: Math.round(captureRect.x), y: Math.round(captureRect.y), width: Math.round(captureRect.width), height: Math.round(captureRect.height) } : null,
    display,
    glowTarget
  }
}

function pickRelativeDisplay(match, displays, preferredDisplayId) {
  const info = inspectDisplays(displays)
  const [, dir, isPrimary, isCurrent] = match
  if (isPrimary) return info.find((r) => r.primary)?.display || displays[0]
  if (isCurrent) {
    return (preferredDisplayId != null && displays.find((d) => d.id === preferredDisplayId))
      || screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  }
  if (dir === '左') return [...displays].sort((a, b) => a.bounds.x - b.bounds.x)[0]
  if (dir === '右') return [...displays].sort((a, b) => (b.bounds.x + b.bounds.width) - (a.bounds.x + a.bounds.width))[0]
  if (dir === '上') return [...displays].sort((a, b) => a.bounds.y - b.bounds.y)[0]
  if (dir === '下') return [...displays].sort((a, b) => (b.bounds.y + b.bounds.height) - (a.bounds.y + a.bounds.height))[0]
  return null
}

async function lookAtScreen(number, onLook, opts = {}) {
  const rawDisplays = screen.getAllDisplays()
  const ordered = orderedDisplays(rawDisplays)
  const preferred = opts.preferredDisplayId != null ? ordered.find((d) => d.id === opts.preferredDisplayId) : null
  const display = opts.explicitDisplay
    || (number ? ordered[number - 1] : (preferred || screen.getDisplayNearestPoint(screen.getCursorScreenPoint())))
  if (!display) throw fail('NO_SCREEN', `只有 ${ordered.length} 個螢幕`)
  // Mac／Linux 的截圖會拍到亮邊，拍完才亮；Windows 有內容保護，先亮再拍
  if (isWindows) onLook?.(display)
  const source = pickSource(await sources('screen', opts.maxSide ? Math.min(SCREEN_SIDE, opts.maxSide) : SCREEN_SIDE), display, rawDisplays)
  if (!source || source.thumbnail.isEmpty()) throw fail('CAPTURE_FAILED', '拍不到這個螢幕')
  opts.onCaptured?.()
  if (!isWindows) onLook?.(display)
  const idx = ordered.findIndex((d) => d.id === display.id) + 1
  const more = ordered.length > 1 ? `共 ${ordered.length} 個螢幕，要看別的用「螢幕1」到「螢幕${ordered.length}」。` : ''
  const { x, y, width, height } = toScreenRect(display.bounds)
  return pack(source, `這是第 ${idx || 1} 個螢幕。${more}`, ['screen', x, y, x + width, y + height].map(String), { ...opts, skipProbe: Boolean(opts.skipProbe || opts.skipScreenProbe), display })
}

/** Wayland：拍哪裡由使用者在系統跳出的視窗決定，也不知道它在螢幕的哪裡 */
async function lookByChoice(opts) {
  const [source] = await getSources({ types: ['screen', 'window'], thumbnailSize: { width: opts.maxSide || SCREEN_SIDE, height: opts.maxSide || SCREEN_SIDE } })
  if (!source || source.thumbnail.isEmpty()) throw fail('CAPTURE_FAILED', '沒有拿到畫面：要在系統跳出的分享視窗選一個螢幕或視窗')
  return pack(source, '這是使用者在系統視窗選的畫面（Wayland 桌面不能指定要看哪個螢幕或視窗，也不能在螢幕上畫框；要指出位置就圈在對話的截圖上）。', [], { ...opts, onRect: undefined, skipProbe: true })
}

/** 最近用過的視窗排前面；只有 Windows 有這份清單，其他平台照擷取給的順序 */
async function byRecent(open) {
  const exe = isWindows && resolveProbeExe()
  if (!exe) return open
  const order = (await runProbe(exe, ['front-windows'], { timeoutMs: 3000 }).catch(() => '')).toString().split(/\r?\n/).filter(Boolean)
  const ranked = order.map((hwnd) => open.find((item) => item.id.split(':')[1] === hwnd)).filter(Boolean)
  return ranked.length ? ranked : open
}

/** @param {string} wanted 留空或「螢幕」「螢幕2」＝看整塊螢幕；給視窗標題關鍵字＝只看那個視窗 @param {{ onLook?: (target: any) => void, maxSide?: number, quality?: number, skipProbe?: boolean, onCaptured?: () => void }} [opts] `onCaptured`＝拍到了，掃描按鈕之前就叫 */
async function look(wanted, opts = {}) {
  const { onLook } = opts
  if (isWayland()) return lookByChoice(opts)
  const name = String(wanted || '').trim()
  // 留空或指定「螢幕／螢幕2／左邊螢幕／我看的螢幕」直接看整塊螢幕，不再硬限於單一應用程式
  if (!name) return lookAtScreen(0, onLook, opts)
  const asked = name.match(SCREEN_RE)
  if (asked) return lookAtScreen(Number(asked[1]) || 0, onLook, opts)
  const rel = name.match(REL_SCREEN_RE)
  if (rel) {
    const picked = pickRelativeDisplay(rel, screen.getAllDisplays(), opts.preferredDisplayId)
    if (picked) return lookAtScreen(0, onLook, { ...opts, explicitDisplay: picked })
  }
  const own = ownWindowIds()
  const open = (await sources('window', opts.maxSide || MAX_SIDE)).filter((item) => !own.has(item.id.split(':')[1]) && item.name && !item.thumbnail.isEmpty())
  const hit = open.find((item) => item.name.toLowerCase().includes(name.toLowerCase()))
  if (hit) {
    return pack(hit, `這是「${hit.name}」視窗。`, [hit.id.split(':')[1]], {
      ...opts,
      onRect: (glowTarget) => {
        // 不知道視窗在哪就不亮，亮錯螢幕更誤導人
        if (glowTarget) onLook?.(glowTarget)
        else if (isWindows) onLook?.(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()))
      }
    })
  }
  const fallback = (await byRecent(open))[0]
  if (!open.length || !fallback) return lookAtScreen(0, onLook, opts)
  throw fail('NO_WINDOW', `沒有標題含「${name}」的視窗。開著的有：${open.map((item) => item.name).join('、')}`)
}

/** 持續看畫面用（例如玩遊戲即時協助）：跳過無障礙掃描、縮到 768px JPEG（單一 tile 省一半 token），回傳圖與低解析像素樣本供差異門檻判斷 */
async function captureFrame(displayId = null) {
  const displays = screen.getAllDisplays()
  const display = (displayId != null && displays.find((d) => d.id === displayId))
    || screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  if (!display || isWayland()) return null
  const source = pickSource(await sources('screen', 768), display, displays)
  if (!source || source.thumbnail.isEmpty()) return null
  const jpg = source.thumbnail.toJPEG(72)
  return { data: jpg.toString('base64'), display, sample: tinySample(source.thumbnail) }
}

module.exports = { look, captureFrame, describeDisplays, inspectDisplays, frameChanged }
