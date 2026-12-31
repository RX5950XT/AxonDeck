/**
 * App 內影片／音訊的播放列：取代 Chromium 內建的 `controls`（那一排跟它的「⋮」選單不跟主題走）。
 * 專案頁的影音分頁、錄音清單、聲音工作室共用；獨立播放視窗另有自己的介面。
 */

import { showMenu } from './ws-menu.js'
import { setIcon } from './ws-tool-icons.js'

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]

/** @param {number} seconds */
function clock(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const pad = (n) => String(n).padStart(2, '0')
  const h = Math.floor(s / 3600)
  return h ? `${h}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`
}

/** @param {string} glyph @param {string} title @param {() => void} onClick */
function button(glyph, title, onClick) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'btn-icon'
  btn.title = title
  btn.setAttribute('aria-label', title)
  setIcon(btn, glyph)
  btn.addEventListener('click', onClick)
  return btn
}

/** @param {string} label @param {number} max */
function slider(label, max) {
  const input = document.createElement('input')
  input.type = 'range'
  input.className = 'mc-range'
  input.min = '0'
  input.max = String(max)
  input.value = '0'
  input.setAttribute('aria-label', label)
  return input
}

/** @param {HTMLInputElement} input @param {number} value */
function setSlider(input, value) {
  input.value = String(value)
  input.style.setProperty('--fill', `${(Number(input.value) / Number(input.max)) * 100}%`)
}

/**
 * 把影片／音訊包進自製的播放列。
 * @param {HTMLMediaElement} media 還沒接上畫面，或已經在畫面裡都可以
 * @returns {HTMLElement} 外框；影片時畫面也在裡面
 */
export function mediaControls(media) {
  const isVideo = media instanceof HTMLVideoElement
  const root = document.createElement('div')
  root.className = isVideo ? 'mc-root is-video' : 'mc-root'
  if (media.parentNode) media.replaceWith(root)
  media.controls = false

  const toggle = () => { if (media.paused) void media.play().catch(() => {}); else media.pause() }
  const full = () => { void (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen()).catch(() => {}) }
  const play = button('play', '播放', toggle)
  play.classList.add('mc-play')
  const time = document.createElement('span')
  time.className = 'mc-time'
  const seek = slider('播放進度', 1000)
  const mute = button('volume', '靜音', () => { media.muted = !media.muted })
  const volume = slider('音量', 100)
  volume.classList.add('mc-volume')

  const items = () => [
    { label: media.paused ? '播放' : '暫停', glyph: media.paused ? 'play' : 'pause', onSelect: toggle },
    { label: '播放速度', glyph: 'speed', children: SPEEDS.map((s) => ({ label: `${s}×`, checked: media.playbackRate === s, onSelect: () => { media.playbackRate = s } })) },
    { label: '重複播放', glyph: 'repeat', checked: media.loop || undefined, onSelect: () => { media.loop = !media.loop } },
    ...(isVideo ? [{ label: '全螢幕', glyph: 'fullscreen', onSelect: full }] : [])
  ]
  const more = button('more', '更多操作', () => {
    const r = more.getBoundingClientRect()
    showMenu({ x: r.left, y: r.bottom + 4 }, items())
  })

  const bar = document.createElement('div')
  bar.className = 'mc-bar'
  bar.append(play, time, seek, mute, volume, ...(isVideo ? [button('fullscreen', '全螢幕', full)] : []), more)
  root.append(...(isVideo ? [media] : []), bar)
  if (!isVideo) { media.hidden = true; root.append(media) }

  const paint = () => {
    const glyph = media.paused ? 'play' : 'pause'
    if (play.dataset.ic !== glyph) {
      setIcon(play, glyph)
      play.title = media.paused ? '播放' : '暫停'
      play.setAttribute('aria-label', play.title)
    }
    // 錄音的 webm 常沒有長度（Infinity）：拖不了，只顯示走到哪
    const known = Number.isFinite(media.duration) && media.duration > 0
    seek.disabled = !known
    setSlider(seek, known ? Math.round((media.currentTime / media.duration) * 1000) : 0)
    time.textContent = known ? `${clock(media.currentTime)} / ${clock(media.duration)}` : clock(media.currentTime)
  }
  const paintVolume = () => {
    const silent = media.muted || media.volume === 0
    setIcon(mute, silent ? 'volume-off' : 'volume')
    setSlider(volume, silent ? 0 : Math.round(media.volume * 100))
  }
  for (const type of ['timeupdate', 'play', 'pause', 'durationchange', 'ended', 'emptied', 'seeked']) media.addEventListener(type, paint)
  media.addEventListener('volumechange', paintVolume)
  seek.addEventListener('input', () => { if (Number.isFinite(media.duration)) media.currentTime = (Number(seek.value) / 1000) * media.duration })
  volume.addEventListener('input', () => { media.muted = false; media.volume = Number(volume.value) / 100 })
  if (isVideo) {
    media.addEventListener('click', toggle)
    media.addEventListener('dblclick', full)
  }
  root.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); showMenu({ x: e.clientX, y: e.clientY }, items()) })
  paint()
  paintVolume()
  return root
}
