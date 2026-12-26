/**
 * Computer Use 頂部即時狀態膠囊 preload：同步主題與文字狀態，回傳「停止」與「觀看背景」點擊事件。
 */
/* global document */
const { ipcRenderer } = require('electron')

function bind() {
  const stopBtn = document.getElementById('hudStop')
  const pipBtn = document.getElementById('hudPip')
  stopBtn?.addEventListener('click', () => ipcRenderer.send('axonCuaHud:stop'))
  pipBtn?.addEventListener('click', () => ipcRenderer.send('axonCuaHud:pip'))
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true })
else bind()

ipcRenderer.on('axonCuaHud:theme', (_event, theme) => {
  if (theme) document.body.dataset.theme = String(theme)
})

ipcRenderer.on('axonCuaHud:state', (_event, payload) => {
  if (payload?.theme) document.body.dataset.theme = String(payload.theme)
  const hud = document.getElementById('hud')
  const badge = document.getElementById('hudBadge')
  const text = document.getElementById('hudText')
  const pipBtn = document.getElementById('hudPip')
  const stopBtn = document.getElementById('hudStop')
  if (!hud || !badge || !text) return
  const isBg = payload?.mode === 'background'
  hud.classList.toggle('is-bg', isBg)
  badge.textContent = String(payload?.badge || (isBg ? '背景並行' : 'AI 操控中'))
  text.textContent = String(payload?.text || '正在操作…')
  if (pipBtn) {
    pipBtn.hidden = !payload?.hasPip
    pipBtn.textContent = payload?.pipOpen ? '隱藏預覽' : '觀看畫面'
  }
  if (stopBtn) stopBtn.textContent = isBg ? '全部停止' : '停止 (Esc)'
})
