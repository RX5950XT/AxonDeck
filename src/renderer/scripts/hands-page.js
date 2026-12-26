/**
 * 手勢滑鼠頁（正式版）：
 * - 左上即時鏡頭舞台（骨架高亮食指與拇指、右上低調效能數值、左上即時動作膠囊）
 * - 左下同頁互動練習場（點擊／拖曳／滾動／右鍵／提起與語音 5 關）
 * - 右側精簡控制＋即時手勢指示表；離開頁面手勢照常運作，只停畫面預覽
 */
import '../styles/hands.css'
import { electronAPI, showToast } from './app.js'
import { syncCustomSelects } from './custom-select.js'

const $ = (id) => document.getElementById(id)
const api = electronAPI.hands
const SAVE_DELAY_MS = 120
const PRACTICE_KEY = 'handsPracticeDone'
const BONES = [[0, 1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20], [0, 5, 9, 13, 17, 0]]
const STATE_LABELS = {
  point: '移動游標',
  press: '左鍵按下',
  drag: '拖曳中',
  hold: '握拳續拖',
  scroll: '兩指滾動',
  right: '右鍵',
  lift: '提起暫停',
  talk: '語音輸入'
}
const STEPS = ['click', 'drag', 'scroll', 'right', 'lift']
const PROMPTS = {
  click: '伸出食指移到圓點上，拇指往下按一下，依序點亮 3 顆目標。',
  drag: '移到方塊上，拇指按住拖進右側虛線區再放開（拖一半也能握拳換手再續拖）。',
  scroll: '食指與中指一起伸出，上下移動把清單捲到最底。',
  right: '食指與中指伸著，拇指按一下點擊下方目標區。',
  lift: '把整個手掌張開即可「提起暫停」；也可以比出打電話手勢體驗語音輸入。'
}

let status = null
let visible = false
let saveTimer = 0
let activeStep = 'click'
let practiceDone = loadPracticeDone()
let liftSeen = { lift: false, talk: false }
let advanceTimer = 0

function el(tag, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function loadPracticeDone() {
  try {
    const arr = JSON.parse(localStorage.getItem(PRACTICE_KEY) || '[]')
    return new Set(Array.isArray(arr) ? arr.filter((k) => STEPS.includes(k)) : [])
  } catch {
    return new Set()
  }
}

function savePracticeDone() {
  try { localStorage.setItem(PRACTICE_KEY, JSON.stringify([...practiceDone])) } catch { /* ignore */ }
}

async function call(promise) {
  const result = await promise
  if (!result.ok) throw new Error(result.error?.message || '操作失敗')
  return result.data
}

async function attempt(promise) {
  try {
    status = await call(promise)
  } catch (error) {
    showToast(error.message, 'error')
    status = await call(api.status()).catch(() => status)
  }
  render()
}

/* ── 主狀態與畫面 ── */

function stateText() {
  const { supported, phase, progress, yielding } = status
  if (!supported) return '僅支援 Windows'
  if (phase === 'downloading') return `下載辨識模型 ${Math.round((progress || 0) * 100)}%`
  if (phase === 'starting') return '啟動鏡頭…'
  if (phase !== 'on') return '已關閉'
  return yielding ? '已暫讓給真滑鼠' : '控制中'
}

function renderCameras() {
  const select = $('handsCamera')
  if (!select || !status) return
  const list = Array.isArray(status.cameras) ? status.cameras : []
  const current = status.config?.camera || ''
  select.replaceChildren(
    new Option('自動（第一顆實體鏡頭）', ''),
    ...list.map((c) => new Option(c.name, c.name))
  )
  select.value = list.some((c) => c.name === current) ? current : ''
  syncCustomSelects()
}

function render() {
  if (!status) return
  const { supported, phase, problem, config } = status
  const on = phase !== 'off'
  $('handsOn').checked = on
  $('handsOn').disabled = !supported
  $('handsStartBtn').disabled = !supported || on
  $('handsStartBtn').textContent = phase === 'downloading'
    ? `下載中 ${Math.round((status.progress || 0) * 100)}%`
    : (phase === 'starting' ? '啟動中…' : '開啟手勢滑鼠')
  const badge = $('handsState')
  badge.textContent = stateText()
  badge.dataset.live = String(phase === 'on' && !status.yielding)
  $('handsProblem').hidden = supported && !problem
  $('handsProblem').textContent = supported ? problem : '手勢滑鼠目前僅支援 Windows。'
  $('handsSpeed').value = config.speed
  $('handsSpeedOut').value = config.speed
  renderCameras()
  if (phase !== 'on') clearStage()
}

function clearStage() {
  const canvas = $('handsView')
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
  $('handsStageHint').hidden = false
  $('handsLivePose').hidden = true
  $('handsStats').hidden = true
  markMove('')
}

function markMove(state) {
  for (const row of $('handsMoves').children) {
    row.dataset.on = String(row.dataset.state.split(' ').includes(state))
  }
}

function drawHand(pen, points, width, height, state) {
  const scale = width / 480
  const pressing = state === 'press' || state === 'drag' || state === 'right'
  for (const [color, line] of [['rgba(0,0,0,.55)', 6.5], ['rgba(255,255,255,.92)', 2.8]]) {
    pen.strokeStyle = color
    pen.lineWidth = line * scale
    pen.lineCap = pen.lineJoin = 'round'
    pen.beginPath()
    for (const bone of BONES) {
      bone.forEach((i, k) => pen[k ? 'lineTo' : 'moveTo'](points[i][0] * width, points[i][1] * height))
    }
    pen.stroke()
  }
  // 標出食指尖（#8）與拇指尖（#4），讓使用者一眼對準操作感
  for (const [idx, color] of [[8, '#38bdf8'], [4, pressing ? '#22c55e' : '#fbbf24']]) {
    pen.beginPath()
    pen.arc(points[idx][0] * width, points[idx][1] * height, (pressing ? 7.5 : 5.5) * scale, 0, Math.PI * 2)
    pen.fillStyle = color
    pen.fill()
    pen.lineWidth = 2 * scale
    pen.strokeStyle = '#fff'
    pen.stroke()
  }
}

async function drawFrame({ image, width, height, points, state, stats }) {
  const picture = await createImageBitmap(new Blob([image], { type: 'image/jpeg' }))
  if (!visible || status?.phase !== 'on') return
  const canvas = $('handsView')
  if (canvas.width !== width * 2 || canvas.height !== height * 2) {
    Object.assign(canvas, { width: width * 2, height: height * 2 })
  }
  const pen = canvas.getContext('2d')
  pen.drawImage(picture, 0, 0, canvas.width, canvas.height)
  if (points) drawHand(pen, points, canvas.width, canvas.height, state)
  $('handsStageHint').hidden = true

  const pill = $('handsLivePose')
  pill.hidden = false
  pill.textContent = points ? (STATE_LABELS[state] || '偵測到手部') : '請將手舉進畫面'
  pill.dataset.active = String(Boolean(points && STATE_LABELS[state]))

  const statEl = $('handsStats')
  statEl.hidden = false
  statEl.textContent = `${stats.fps} fps · ${stats.cost} ms`

  markMove(state)
  handlePracticeLiveState(state)
}

/* ── 同頁互動練習場 ── */

function updatePracticeHeader() {
  const score = $('handsPracticeScore')
  const count = practiceDone.size
  score.textContent = count === STEPS.length ? `${count} / ${STEPS.length} · 已上手` : `${count} / ${STEPS.length}`
  score.dataset.live = String(count === STEPS.length)
  for (const tab of $('handsPracticeTabs').querySelectorAll('.hands-step-tab')) {
    const step = tab.dataset.step
    const active = step === activeStep
    tab.classList.toggle('is-active', active)
    tab.classList.toggle('is-done', practiceDone.has(step))
    tab.setAttribute('aria-selected', String(active))
  }
}

function completeStep(step) {
  const fresh = !practiceDone.has(step)
  practiceDone.add(step)
  savePracticeDone()
  updatePracticeHeader()
  if (fresh) {
    const next = STEPS.find((s) => !practiceDone.has(s))
    if (next && activeStep === step) {
      clearTimeout(advanceTimer)
      advanceTimer = setTimeout(() => setPracticeStep(next), 900)
    }
  }
}

function buildClickArena(arena) {
  const wrap = el('div', 'hands-targets')
  let hits = 0
  for (let i = 1; i <= 3; i += 1) {
    const btn = el('button', 'hands-target-btn', String(i))
    btn.type = 'button'
    btn.addEventListener('click', () => {
      if (btn.classList.contains('is-hit')) return
      btn.classList.add('is-hit')
      btn.textContent = '✓'
      hits += 1
      if (hits >= 3) completeStep('click')
    })
    wrap.append(btn)
  }
  arena.replaceChildren(wrap)
}

function buildDragArena(arena) {
  const board = el('div', 'hands-drag-board')
  const zone = el('div', 'hands-drag-zone', '放到這裡')
  const chip = el('div', 'hands-drag-chip', '拖動我')
  board.append(zone, chip)
  arena.replaceChildren(board)

  let dragging = false
  let offsetX = 0
  let offsetY = 0
  const checkHit = () => {
    const c = chip.getBoundingClientRect()
    const z = zone.getBoundingClientRect()
    const cx = c.left + c.width / 2
    const cy = c.top + c.height / 2
    return cx >= z.left && cx <= z.right && cy >= z.top && cy <= z.bottom
  }
  chip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    dragging = true
    const rect = chip.getBoundingClientRect()
    offsetX = e.clientX - rect.left
    offsetY = e.clientY - rect.top
    chip.classList.add('is-dragging')
    chip.setPointerCapture(e.pointerId)
  })
  chip.addEventListener('pointermove', (e) => {
    if (!dragging) return
    const b = board.getBoundingClientRect()
    const x = Math.max(0, Math.min(b.width - chip.offsetWidth, e.clientX - b.left - offsetX))
    const y = Math.max(0, Math.min(b.height - chip.offsetHeight, e.clientY - b.top - offsetY))
    chip.style.left = `${x}px`
    chip.style.top = `${y}px`
    chip.style.transform = 'none'
    zone.classList.toggle('is-over', checkHit())
  })
  const finish = () => {
    if (!dragging) return
    dragging = false
    chip.classList.remove('is-dragging')
    const hit = checkHit()
    zone.classList.remove('is-over')
    if (hit) {
      zone.classList.add('is-done')
      zone.textContent = '拖曳完成 ✓'
      chip.hidden = true
      completeStep('drag')
    }
  }
  chip.addEventListener('pointerup', finish)
  chip.addEventListener('pointercancel', finish)
}

function buildScrollArena(arena) {
  const wrap = el('div', 'hands-scroll-wrap')
  const box = el('div', 'hands-scroll-box')
  for (let i = 1; i <= 10; i += 1) {
    const isLast = i === 10
    const row = el('div', isLast ? 'hands-scroll-item is-goal' : 'hands-scroll-item')
    row.append(
      el('span', '', isLast ? '抵達終點！兩指滾動完成' : `練習項目 ${i}`),
      el('span', '', isLast ? '✓' : `${i * 10}%`)
    )
    box.append(row)
  }
  const track = el('div', 'hands-scroll-track')
  const bar = el('div', 'hands-scroll-bar')
  track.append(bar)
  wrap.append(box, track)
  arena.replaceChildren(wrap)

  box.addEventListener('scroll', () => {
    const max = Math.max(1, box.scrollHeight - box.clientHeight)
    const pct = Math.min(100, Math.round((box.scrollTop / max) * 100))
    bar.style.width = `${pct}%`
    if (pct >= 88) completeStep('scroll')
  })
}

function buildRightArena(arena) {
  const pad = el('div', 'hands-right-pad')
  const title = el('span', '', '在此區按右鍵')
  const sub = el('small', '', '食指＋中指伸直，拇指往下按一下')
  pad.append(title, sub)
  pad.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    pad.classList.add('is-done')
    title.textContent = '右鍵觸發成功 ✓'
    sub.textContent = '動作很準確！'
    completeStep('right')
  })
  arena.replaceChildren(pad)
}

function buildLiftArena(arena) {
  const grid = el('div', 'hands-pose-grid')
  const liftCard = el('div', liftSeen.lift ? 'hands-pose-card is-done' : 'hands-pose-card')
  liftCard.dataset.pose = 'lift'
  liftCard.append(el('strong', '', liftSeen.lift ? '手張開提起 ✓' : '手張開提起'), el('span', '', '游標立刻停住，方便把移到邊界的手收回來'))
  const talkCard = el('div', liftSeen.talk ? 'hands-pose-card is-done' : 'hands-pose-card')
  talkCard.dataset.pose = 'talk'
  talkCard.append(el('strong', '', liftSeen.talk ? '打電話手勢 ✓' : '打電話手勢（選練）'), el('span', '', '伸出拇指與小指，隨時啟動語音輸入'))
  grid.append(liftCard, talkCard)
  arena.replaceChildren(grid)
}

function handlePracticeLiveState(state) {
  if (activeStep !== 'lift') return
  let changed = false
  if (state === 'lift' && !liftSeen.lift) { liftSeen.lift = true; changed = true }
  if (state === 'talk' && !liftSeen.talk) { liftSeen.talk = true; changed = true }
  if (!changed) return
  buildLiftArena($('handsArena'))
  if (liftSeen.lift || liftSeen.talk) completeStep('lift')
}

function setPracticeStep(step) {
  clearTimeout(advanceTimer)
  activeStep = STEPS.includes(step) ? step : 'click'
  $('handsPracticePrompt').textContent = PROMPTS[activeStep]
  updatePracticeHeader()
  const arena = $('handsArena')
  if (activeStep === 'click') buildClickArena(arena)
  else if (activeStep === 'drag') buildDragArena(arena)
  else if (activeStep === 'scroll') buildScrollArena(arena)
  else if (activeStep === 'right') buildRightArena(arena)
  else buildLiftArena(arena)
}

/* ── 綁定操作 ── */

function bind() {
  $('handsOn').addEventListener('change', ({ target }) => attempt(target.checked ? api.start() : api.stop()))
  $('handsStartBtn').addEventListener('click', () => attempt(api.start()))
  $('handsSpeed').addEventListener('input', ({ target }) => {
    $('handsSpeedOut').value = target.value
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => attempt(api.configure({ speed: Number(target.value) })), SAVE_DELAY_MS)
  })
  $('handsCamera').addEventListener('change', ({ target }) => attempt(api.configure({ camera: target.value })))
  for (const tab of $('handsPracticeTabs').querySelectorAll('.hands-step-tab')) {
    tab.addEventListener('click', () => setPracticeStep(tab.dataset.step))
  }
  $('handsPracticeReset').addEventListener('click', () => {
    practiceDone = new Set()
    liftSeen = { lift: false, talk: false }
    savePracticeDone()
    setPracticeStep('click')
  })
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (visible && status) void attempt(api.status()) })
  api.onEvent((event) => {
    if (event.type === 'frame') void drawFrame(event)
    else if (event.type === 'status') { status = event.status; render() }
  })
}

bind()
setPracticeStep(STEPS.find((s) => !practiceDone.has(s)) || 'click')

export async function refreshHandsPage() {
  visible = true
  await attempt(api.status())
  if (!status) return
  if (visible) await api.watch(true)
}

export function cooldownHandsPage() {
  if (!visible) return
  visible = false
  void api.watch(false)
}
