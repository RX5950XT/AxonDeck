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
 * @param {string[]} target `axondeck-probe ui-elements` 的參數
 * @returns {Promise<Array<{ kind: string, name: string, box: number[] }>>} box＝在圖上的千分比 [左,上,右,下]
 */
async function pressables(target) {
  const exe = process.platform === 'win32' && resolveProbeExe()
  if (!exe) return []
  const out = await runProbe(exe, ['ui-elements', ...target], { timeoutMs: PROBE_MS }).catch((error) => { console.error('[axon] ui-elements:', error.message); return '' })
  const rows = out.toString().split(/\r?\n/).filter(Boolean).map((line) => {
    const [kind, left, top, right, bottom, ...name] = line.split('\t')
    return { kind, name: name.join(' ').replace(ICON_GLYPHS, '').trim().slice(0, MAX_NAME), sides: [left, top, right, bottom].map(Number) }
  })
  const [left, top, right, bottom] = rows.shift()?.sides || []
  if (!(right > left && bottom > top)) return []
  const part = (value, from, to) => Math.round(Math.min(1, Math.max(0, (value - from) / (to - from))) * 1000)
  return rows.slice(0, MAX_ITEMS).map(({ kind, name, sides: [x1, y1, x2, y2] }) => ({
    kind, name, box: [part(x1, left, right), part(y1, top, bottom), part(x2, left, right), part(y2, top, bottom)]
  }))
}

async function pack(source, text, target) {
  const { width } = source.thumbnail.getSize()
  const seen = width > MAX_SIDE ? source.thumbnail.resize({ width: MAX_SIDE, quality: 'best' }) : source.thumbnail
  return {
    text,
    data: seen.toJPEG(JPEG_QUALITY).toString('base64'),
    ...(seen === source.thumbnail ? {} : { full: source.thumbnail.toJPEG(JPEG_QUALITY).toString('base64') }),
    items: await pressables(target)
  }
}

async function lookAtScreen(number, onLook) {
  const displays = screen.getAllDisplays()
  const display = number ? displays[number - 1] : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  if (!display) throw fail('NO_SCREEN', `只有 ${displays.length} 個螢幕`)
  onLook?.(display)
  const source = (await sources('screen', SCREEN_SIDE)).find((item) => item.display_id === String(display.id))
  if (!source || source.thumbnail.isEmpty()) throw fail('CAPTURE_FAILED', '拍不到這個螢幕')
  const more = displays.length > 1 ? `共 ${displays.length} 個螢幕，要看別的用「螢幕1」到「螢幕${displays.length}」。` : ''
  const { x, y, width, height } = screen.dipToScreenRect ? screen.dipToScreenRect(null, display.bounds) : display.bounds
  return pack(source, `這是第 ${displays.indexOf(display) + 1} 個螢幕。${more}`, ['screen', x, y, x + width, y + height].map(String))
}

/** 最近用過的視窗排前面；只有 Windows 有這份清單，其他平台照擷取給的順序 */
async function byRecent(open) {
  const exe = process.platform === 'win32' && resolveProbeExe()
  if (!exe) return open
  const order = (await runProbe(exe, ['front-windows'], { timeoutMs: 3000 }).catch(() => '')).toString().split(/\r?\n/).filter(Boolean)
  const ranked = order.map((hwnd) => open.find((item) => item.id.split(':')[1] === hwnd)).filter(Boolean)
  return ranked.length ? ranked : open
}

/** @param {string} wanted 視窗標題的一部分、「螢幕」「螢幕2」，或空字串＝最前面的別人家視窗 @param {{ onLook?: (display: Electron.Display) => void }} [opts] */
async function look(wanted, { onLook } = {}) {
  const name = String(wanted || '').trim()
  const asked = name.match(SCREEN_RE)
  if (asked) return lookAtScreen(Number(asked[1]) || 0, onLook)
  // id 結尾 `:1` 是 AxonDeck 自己的視窗
  const open = (await sources('window', MAX_SIDE)).filter((item) => !item.id.endsWith(':1') && item.name && !item.thumbnail.isEmpty())
  const hit = name ? open.find((item) => item.name.toLowerCase().includes(name.toLowerCase())) : (await byRecent(open))[0]
  if (hit) {
    onLook?.(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()))
    return pack(hit, `這是「${hit.name}」視窗。`, [hit.id.split(':')[1]])
  }
  if (!open.length) return lookAtScreen(0, onLook)
  throw fail('NO_WINDOW', `沒有標題含「${name}」的視窗。開著的有：${open.map((item) => item.name).join('、')}`)
}

module.exports = { look }
