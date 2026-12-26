'use strict'

const { desktopCapturer, screen } = require('electron')
const { resolveProbeExe, runProbe } = require('../native-probe')
const { fail } = require('../user-error')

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

const sources = (type, side) => desktopCapturer.getSources({ types: [type], fetchWindowIcons: false, thumbnailSize: { width: side, height: side } })

/**
 * 畫面上按得到的東西與位置（只有 Windows 列得出來）。模型挑編號，框由這裡給，才圈得準。
 * 同時回傳目標本身的實體像素矩形 rect（第一行），讓亮邊框能精準框在 AI 實際看的地方。
 * @param {string[]} target `axondeck-probe ui-elements` 的參數
 * @returns {Promise<{ items: Array<{ kind: string, name: string, box: number[] }>, rect: { x: number, y: number, width: number, height: number } | null }>}
 */
async function pressables(target) {
  const exe = process.platform === 'win32' && resolveProbeExe()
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
  const rawRect = { x: left, y: top, width: right - left, height: bottom - top }
  const rect = typeof screen.screenToDipRect === 'function' ? screen.screenToDipRect(null, rawRect) : rawRect
  return { items, rect }
}

/** 列出所有螢幕的編號與左右相對位置，讓語音模型聽得懂「看右邊螢幕／換另一個螢幕」 */
function describeDisplays() {
  const displays = screen.getAllDisplays()
  const primaryId = screen.getPrimaryDisplay().id
  if (displays.length <= 1) return '目前只有 1 塊螢幕（螢幕1）。'
  const xs = displays.map((d) => d.bounds.x)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const rows = displays.map((d, i) => {
    const pos = d.bounds.x === minX && minX !== maxX ? '左側' : d.bounds.x === maxX && minX !== maxX ? '右側' : '中間'
    const main = d.id === primaryId ? '、主螢幕' : ''
    return `螢幕${i + 1}（${pos}${main}，${d.bounds.width}×${d.bounds.height}）`
  })
  return `目前共有 ${displays.length} 塊螢幕：${rows.join('；')}。`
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

async function pack(source, text, target, { onRect, maxSide = MAX_SIDE, quality = JPEG_QUALITY, skipProbe = false, display = null } = {}) {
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

async function lookAtScreen(number, onLook, opts = {}) {
  const displays = screen.getAllDisplays()
  const display = number ? displays[number - 1] : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  if (!display) throw fail('NO_SCREEN', `只有 ${displays.length} 個螢幕`)
  onLook?.(display)
  const source = (await sources('screen', opts.maxSide ? Math.min(SCREEN_SIDE, opts.maxSide) : SCREEN_SIDE)).find((item) => item.display_id === String(display.id))
  if (!source || source.thumbnail.isEmpty()) throw fail('CAPTURE_FAILED', '拍不到這個螢幕')
  const more = displays.length > 1 ? `共 ${displays.length} 個螢幕，要看別的用「螢幕1」到「螢幕${displays.length}」。` : ''
  const { x, y, width, height } = screen.dipToScreenRect ? screen.dipToScreenRect(null, display.bounds) : display.bounds
  return pack(source, `這是第 ${displays.indexOf(display) + 1} 個螢幕。${more}`, ['screen', x, y, x + width, y + height].map(String), { ...opts, skipProbe: Boolean(opts.skipProbe || opts.skipScreenProbe), display })
}

/** 最近用過的視窗排前面；只有 Windows 有這份清單，其他平台照擷取給的順序 */
async function byRecent(open) {
  const exe = process.platform === 'win32' && resolveProbeExe()
  if (!exe) return open
  const order = (await runProbe(exe, ['front-windows'], { timeoutMs: 3000 }).catch(() => '')).toString().split(/\r?\n/).filter(Boolean)
  const ranked = order.map((hwnd) => open.find((item) => item.id.split(':')[1] === hwnd)).filter(Boolean)
  return ranked.length ? ranked : open
}

/** @param {string} wanted 留空或「螢幕」「螢幕2」＝看整塊螢幕；給視窗標題關鍵字＝只看那個視窗 @param {{ onLook?: (target: any) => void, maxSide?: number, quality?: number, skipProbe?: boolean }} [opts] */
async function look(wanted, opts = {}) {
  const { onLook } = opts
  const name = String(wanted || '').trim()
  // 留空或指定「螢幕／螢幕2」直接看整塊螢幕，不再硬限於單一應用程式
  if (!name) return lookAtScreen(0, onLook, opts)
  const asked = name.match(SCREEN_RE)
  if (asked) return lookAtScreen(Number(asked[1]) || 0, onLook, opts)
  // id 結尾 `:1` 是 AxonDeck 自己的視窗
  const open = (await sources('window', opts.maxSide || MAX_SIDE)).filter((item) => !item.id.endsWith(':1') && item.name && !item.thumbnail.isEmpty())
  const hit = open.find((item) => item.name.toLowerCase().includes(name.toLowerCase()))
  if (hit) {
    return pack(hit, `這是「${hit.name}」視窗。`, [hit.id.split(':')[1]], {
      ...opts,
      onRect: (glowTarget) => {
        const display = glowTarget?.bounds
          ? screen.getDisplayNearestPoint({ x: Math.round(glowTarget.bounds.x + glowTarget.bounds.width / 2), y: Math.round(glowTarget.bounds.y + glowTarget.bounds.height / 2) })
          : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
        onLook?.(glowTarget || display)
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
  if (!display) return null
  const source = (await sources('screen', 768)).find((item) => item.display_id === String(display.id))
  if (!source || source.thumbnail.isEmpty()) return null
  const jpg = source.thumbnail.toJPEG(72)
  return { data: jpg.toString('base64'), display, sample: tinySample(source.thumbnail) }
}

module.exports = { look, captureFrame, describeDisplays, frameChanged }
