/**
 * 螢幕亮邊與即時框選標記專用 preload：只收顯示狀態，不暴露任何其他 API。
 */
/* global document */
const { ipcRenderer } = require('electron')

ipcRenderer.on('axonGlow:theme', (_event, theme) => {
  document.documentElement.dataset.theme = String(theme || 'dark')
})

ipcRenderer.on('axonGlow:mode', (_event, mode) => {
  const next = String(mode || 'off')
  document.body.dataset.mode = 'off'
  // 強制 reflow，確保連續兩次 flash 都能完整重播亮光動畫
  void document.body.offsetWidth
  if (next !== 'off') document.body.dataset.mode = next
})

ipcRenderer.on('axonGlow:marks', (_event, marks) => {
  const layer = document.getElementById('marksLayer')
  if (!layer) return
  layer.replaceChildren()
  if (!Array.isArray(marks) || !marks.length) return
  const many = marks.length > 1
  marks.forEach((m, index) => {
    const box = document.createElement('div')
    box.className = 'mark-box'
    box.style.left = `${Math.round(Number(m.left) || 0)}px`
    box.style.top = `${Math.round(Number(m.top) || 0)}px`
    box.style.width = `${Math.max(16, Math.round(Number(m.width) || 0))}px`
    box.style.height = `${Math.max(16, Math.round(Number(m.height) || 0))}px`
    const label = String(m.label || '').trim()
    if (label || many) {
      const tag = document.createElement('div')
      tag.className = Number(m.top) < 42 ? 'mark-tag is-below' : 'mark-tag'
      tag.textContent = many ? (label ? `${index + 1}. ${label}` : `${index + 1}`) : label
      box.append(tag)
    }
    layer.append(box)
  })
})

ipcRenderer.on('axonGlow:cursor', (_event, payload) => {
  const el = document.getElementById('cuaCursor')
  if (!el) return
  if (!payload || payload.visible === false) {
    el.classList.remove('is-on')
    return
  }
  const x = Math.round(Number(payload.x) || 0)
  const y = Math.round(Number(payload.y) || 0)
  el.style.transform = `translate3d(${x}px, ${y}px, 0)`
  el.classList.add('is-on')
  const act = String(payload.action || '')
  if (act === 'click' || act === 'double_click' || act === 'right_click' || act === 'drag') {
    const rip = document.createElement('div')
    rip.className = act === 'right_click' ? 'cua-ripple is-right' : 'cua-ripple'
    rip.style.left = `${x}px`
    rip.style.top = `${y}px`
    document.body.append(rip)
    setTimeout(() => rip.remove(), 540)
  }
})

ipcRenderer.on('axonGlow:banner', (_event, payload) => {
  const box = document.getElementById('gazeBanner')
  if (!box) return
  if (!payload || !payload.title) {
    box.hidden = true
    return
  }
  const titleEl = document.getElementById('gazeBannerTitle')
  const detailEl = document.getElementById('gazeBannerDetail')
  const fillEl = document.getElementById('gazeBannerFill')
  if (titleEl) titleEl.textContent = String(payload.title || '')
  if (detailEl) detailEl.textContent = String(payload.detail || '')
  if (fillEl) fillEl.style.width = `${Math.max(0, Math.min(100, Math.round(Number(payload.progress) || 0)))}%`
  box.hidden = false
})
