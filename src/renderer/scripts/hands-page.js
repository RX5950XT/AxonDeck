/**
 * 手勢滑鼠頁（正式版）：
 * - 左上即時鏡頭舞台（骨架高亮食指與拇指、右上低調效能數值、左上即時動作膠囊）
 * - 左下同頁互動練習場（點擊／拖曳／滾動／右鍵／提起與語音 5 關）
 * - 右側精簡控制＋即時手勢指示表；離開頁面手勢照常運作，只停畫面預覽
 */
import '../styles/hands.css'
import { electronAPI, openSettingsPage, showToast, switchPage } from './app.js'
import { askConfirm } from './app-dialog.js'
import { syncCustomSelects } from './custom-select.js'
import { bindTablistKeys } from './tablist-keys.js'

const $ = (id) => document.getElementById(id)
const api = electronAPI.hands
const SAVE_DELAY_MS = 120
const PRACTICE_KEY = 'handsPracticeDone'
/** 動作有時比畫面早到一點，等下一張再判斷是不是用手做的 */
const HAND_LAG_MS = 150
const HAND_WINDOW_MS = 2000
/** 講完到文字出來要辨識與整理，等得久一點 */
const TALK_WINDOW_MS = 120_000
const SURE_OPEN = 0.7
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
  drag: '移到方塊上，拇指按住拖進右側虛線區再放開。拖到一半想換位置：握拳、把手移回來，再伸食指、拇指保持按著就能接著拖。',
  scroll: '食指與中指一起伸出，上下移動把清單捲到最底。',
  right: '食指與中指伸著，拇指按一下點擊下方目標區。',
  lift: '把整個手掌張開即可「提起暫停」；也可以比出打電話手勢體驗語音輸入。'
}

let status = null
let visible = false
let saveTimer = 0
/** 還沒存好的速度；這時收到的狀態不能把滑桿蓋回去 @type {number | null} */
let speedDraft = null
let cameraKey = ''
/** 每種手勢最後一次出現的時間 @type {Record<string, number>} */
let seenAt = {}
let activeStep = 'click'
let practiceDone = loadPracticeDone()
let liftSeen = { lift: false, talk: false }
/** @type {Record<string, HTMLElement>} 第 5 關的幾塊，狀態變了就地改，重建會把打進去的字洗掉 */
let liftParts = {}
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
  const before = status?.problem?.code
  try {
    status = await call(promise)
  } catch (error) {
    status = await call(api.status()).catch(() => status)
    // 剛出現的原因已經寫在頁面上方，不用再跳一次；跟原本一樣的才要提醒「又失敗了」
    if (!status?.problem || status.problem.code === before) showToast(error.message, 'error')
  }
  render()
}

/* ── 主狀態與畫面 ── */

const percent = () => `${Math.round((status.progress || 0) * 100)}%`

function stateText() {
  const { supported, phase, yielding } = status
  if (!supported) return '不能使用'
  if (phase === 'downloading') return `下載辨識模型 ${percent()}`
  if (phase === 'starting') return '啟動鏡頭…'
  if (phase !== 'on') return '已關閉'
  return yielding ? '已暫讓給真滑鼠' : '控制中'
}

function cameraOptions(cameras, current) {
  const times = new Map()
  const list = cameras.map(({ id, name }) => {
    times.set(name, (times.get(name) || 0) + 1)
    return [times.get(name) > 1 ? `${name} (${times.get(name)})` : name, id]
  })
  // 舊設定存的是名稱，比對順序跟引擎一樣
  const picked = cameras.find((c) => c.id === current) || cameras.find((c) => c.name === current)
    || cameras.find((c) => current.startsWith(c.name))
  const lost = current && !picked ? [['上次選的（沒接上）', current]] : []
  return { options: [['自動（第一顆實體鏡頭）', ''], ...list, ...lost], value: picked?.id || current, lost: lost.length > 0 }
}

function renderCameras() {
  if (!status.cameras) return
  const next = cameraOptions(status.cameras, status.config.camera)
  const key = JSON.stringify(next)
  // 沒變就不重畫，不然選單開著時會被洗掉
  if (key === cameraKey) return
  cameraKey = key
  const select = $('handsCamera')
  select.replaceChildren(...next.options.map(([text, value]) => new Option(text, value)))
  select.value = next.value
  select.disabled = false
  $('handsCameraNote').textContent = next.lost ? '上次選的鏡頭沒接上，先用第一顆實體鏡頭。' : 'AxonDeck 別的功能也在用鏡頭時，會自動共用同一顆。'
  syncCustomSelects()
}

function renderProblem() {
  const { supported, unsupported, problem } = status
  const stopped = problem?.code === 'STOPPED'
  $('handsProblem').hidden = supported && !problem
  $('handsProblem').dataset.tone = !supported || stopped ? 'note' : 'error'
  $('handsProblemText').textContent = supported ? problem?.message || '' : unsupported
  $('handsProblemBtn').hidden = !supported || !problem || stopped
  $('handsProblemBtn').textContent = problem?.settings ? '開啟系統設定' : '再試一次'
}

function renderStart() {
  const { supported, phase, downloadMb } = status
  const button = $('handsStartBtn')
  const focused = document.activeElement === button
  button.disabled = !supported || phase === 'starting'
  button.textContent = phase === 'downloading' ? `取消下載 ${percent()}`
    : phase === 'starting' ? '啟動中…' : downloadMb ? '下載並開啟' : '開啟手勢滑鼠'
  $('handsDownloadNote').textContent = downloadMb ? `第一次要先下載約 ${downloadMb} MB 的辨識模型。` : ''
  $('handsStageHint').hidden = phase === 'on'
  // 按鈕停用或收起來會把鍵盤焦點弄丟，移到作用一樣的開關上
  if (focused && (button.disabled || phase === 'on')) $('handsOn').focus()
}

function renderPractice() {
  const { supported, phase } = status
  $('handsPracticeOff').hidden = !supported || phase === 'on'
  $('handsPracticeOffText').textContent = phase === 'off' ? '先開啟手勢滑鼠再練習。' : '正在開啟，等一下就能練習。'
  $('handsPracticeStart').hidden = phase !== 'off'
  $('handsArena').inert = phase !== 'on'
  if (activeStep === 'lift') renderLift()
}

function render() {
  if (!status) return
  const { supported, phase, config } = status
  $('handsOn').checked = phase !== 'off'
  $('handsOn').disabled = !supported
  const badge = $('handsState')
  badge.textContent = stateText()
  badge.dataset.live = String(phase === 'on' && !status.yielding)
  if (speedDraft === null) $('handsSpeed').value = $('handsSpeedOut').value = config.speed
  renderProblem()
  renderStart()
  renderCameras()
  renderPractice()
  if (phase !== 'on') clearStage()
}

function clearStage() {
  const canvas = $('handsView')
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
  $('handsLivePose').hidden = true
  $('handsStats').hidden = true
  seenAt = {}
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

/** 一秒三十張，用完馬上放掉，不然要等垃圾回收，記憶體會一直往上跑 */
async function drawFrame(frame) {
  // 壞掉的一張跳過就好，下一張馬上就來
  const picture = await createImageBitmap(new Blob([frame.image], { type: 'image/jpeg' })).catch(() => null)
  if (!picture) return
  try {
    if (visible && status?.phase === 'on') paintFrame(picture, frame)
  } finally {
    picture.close()
  }
}

function paintFrame(picture, { width, height, points, state, stats }) {
  const canvas = $('handsView')
  if (canvas.width !== width * 2 || canvas.height !== height * 2) {
    Object.assign(canvas, { width: width * 2, height: height * 2 })
  }
  const pen = canvas.getContext('2d')
  pen.drawImage(picture, 0, 0, canvas.width, canvas.height)
  if (points) drawHand(pen, points, canvas.width, canvas.height, state)

  const pill = $('handsLivePose')
  pill.hidden = false
  pill.textContent = points ? (STATE_LABELS[state] || '偵測到手部') : '請將手舉進畫面'
  pill.dataset.active = String(Boolean(points && STATE_LABELS[state]))

  const statEl = $('handsStats')
  statEl.hidden = false
  statEl.textContent = `${stats.fps} fps · ${stats.cost} ms`

  markMove(state)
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

/** 真滑鼠也點得到、捲得動這些目標，但那不算練會 @param {string} state 要剛出現過的手勢 */
async function byHand(state) {
  await new Promise((resolve) => setTimeout(resolve, HAND_LAG_MS))
  const ok = performance.now() - (seenAt[state] ?? -Infinity) < HAND_WINDOW_MS
  $('handsPracticePrompt').textContent = ok ? PROMPTS[activeStep] : '剛才不是用手勢做的，不算。換用手勢再做一次。'
  return ok
}

function completeStep(step) {
  const fresh = !practiceDone.has(step)
  practiceDone.add(step)
  savePracticeDone()
  updatePracticeHeader()
  // 最後一關有兩個動作可以練，做完一個不要急著跳走
  if (fresh && step !== 'lift') {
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
    btn.addEventListener('click', async () => {
      if (btn.classList.contains('is-hit') || !await byHand('press') || btn.classList.contains('is-hit')) return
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
  const finish = async () => {
    if (!dragging) return
    dragging = false
    chip.classList.remove('is-dragging')
    const hit = checkHit()
    zone.classList.remove('is-over')
    if (!hit) return
    if (await byHand('drag')) {
      zone.classList.add('is-done')
      zone.textContent = '拖曳完成 ✓'
      chip.hidden = true
      completeStep('drag')
    } else chip.removeAttribute('style')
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

  let checking = false
  box.addEventListener('scroll', async () => {
    const max = Math.max(1, box.scrollHeight - box.clientHeight)
    const pct = Math.min(100, Math.round((box.scrollTop / max) * 100))
    bar.style.width = `${pct}%`
    if (pct < 88 || checking) return
    checking = true
    if (await byHand('scroll')) completeStep('scroll')
    checking = false
  })
}

function buildRightArena(arena) {
  const pad = el('div', 'hands-right-pad')
  const title = el('span', '', '在此區按右鍵')
  const sub = el('small', '', '食指＋中指伸直，拇指往下按一下')
  pad.append(title, sub)
  pad.addEventListener('contextmenu', async (e) => {
    e.preventDefault()
    if (!await byHand('right')) return
    pad.classList.add('is-done')
    title.textContent = '右鍵觸發成功 ✓'
    sub.textContent = '動作很準確！'
    completeStep('right')
  })
  arena.replaceChildren(pad)
}

function buildLiftArena(arena) {
  const card = (text) => {
    const node = el('div', 'hands-pose-card')
    node.append(el('strong'), el('span', '', text))
    return node
  }
  const lift = card('游標立刻停住，方便把移到邊界的手收回來')
  const talk = card('伸出拇指與小指開始講，收手就送出')
  const text = el('textarea', 'pane-textarea hands-talk-text')
  text.placeholder = '比出打電話手勢說一句話，文字會出現在這裡'
  text.setAttribute('aria-label', '語音輸入練習')
  text.addEventListener('input', () => {
    if (performance.now() - (seenAt.talk ?? -Infinity) < TALK_WINDOW_MS) finishLift('talk')
  })
  const speechOff = el('div', 'hands-speech-off')
  const go = el('button', 'btn btn-secondary btn-sm', '前往')
  go.type = 'button'
  go.addEventListener('click', () => {
    if (status.speech?.page === 'hfmodels') switchPage('hfmodels', 'recommend')
    else openSettingsPage('cloud')
  })
  speechOff.append(el('span'), go)
  const grid = el('div', 'hands-pose-grid')
  grid.append(lift, talk, text, speechOff)
  arena.replaceChildren(grid)
  liftParts = { lift, talk, text, speechOff }
  renderLift()
}

function renderLift() {
  const { lift, talk, text, speechOff } = liftParts
  lift.classList.toggle('is-done', liftSeen.lift)
  lift.firstChild.textContent = liftSeen.lift ? '手張開提起 ✓' : '手張開提起'
  talk.classList.toggle('is-done', liftSeen.talk)
  talk.firstChild.textContent = liftSeen.talk ? '打電話手勢 ✓' : '打電話手勢（選練）'
  const problem = status?.speech
  text.hidden = Boolean(problem)
  speechOff.hidden = !problem
  speechOff.firstChild.textContent = problem?.message || ''
}

function finishLift(kind) {
  if (liftSeen[kind]) return
  liftSeen = { ...liftSeen, [kind]: true }
  renderLift()
  completeStep('lift')
}

/** 記下剛出現的手勢；最後一關沒有東西可以點，直接看手勢 */
function trackPose({ state, stats }) {
  seenAt[state] = performance.now()
  if (activeStep !== 'lift') return
  // 握拳、看不清楚時狀態也是 lift，要真的張開手才算
  if (state === 'lift' && stats.seen === 'open' && stats.sure > SURE_OPEN) finishLift('lift')
  // 文字會打進游標所在的地方
  if (state === 'talk' && !liftParts.text.hidden) liftParts.text.focus({ preventScroll: true })
}

function setPracticeStep(step) {
  clearTimeout(advanceTimer)
  activeStep = STEPS.includes(step) ? step : 'click'
  $('handsPracticePrompt').textContent = PROMPTS[activeStep]
  updatePracticeHeader()
  const arena = $('handsArena')
  arena.setAttribute('aria-labelledby', `handsStep-${activeStep}`)
  if (activeStep === 'click') buildClickArena(arena)
  else if (activeStep === 'drag') buildDragArena(arena)
  else if (activeStep === 'scroll') buildScrollArena(arena)
  else if (activeStep === 'right') buildRightArena(arena)
  else buildLiftArena(arena)
}

/* ── 綁定操作 ── */

async function saveSpeed() {
  const speed = speedDraft
  await attempt(api.configure({ speed }))
  // 存的這段時間又拉過就等下一次存
  if (speedDraft === speed) { speedDraft = null; render() }
}

async function resetPractice() {
  if (practiceDone.size && !await askConfirm('重新開始練習？', { desc: '已經過關的紀錄會清掉。', confirmText: '重練' })) return
  practiceDone = new Set()
  liftSeen = { lift: false, talk: false }
  savePracticeDone()
  setPracticeStep('click')
}

/** 使用者去系統設定打開權限；其他原因就直接再開一次 */
async function solveProblem() {
  if (!status.problem?.settings) return attempt(api.start())
  await call(api.openSettings()).catch((error) => showToast(error.message, 'error'))
}

function bind() {
  $('handsOn').addEventListener('change', ({ target }) => attempt(target.checked ? api.start() : api.stop()))
  $('handsStartBtn').addEventListener('click', () => attempt(status?.phase === 'downloading' ? api.stop() : api.start()))
  $('handsPracticeStart').addEventListener('click', () => attempt(api.start()))
  $('handsProblemBtn').addEventListener('click', () => void solveProblem())
  $('handsSpeed').addEventListener('input', ({ target }) => {
    $('handsSpeedOut').value = target.value
    speedDraft = Number(target.value)
    clearTimeout(saveTimer)
    saveTimer = setTimeout(saveSpeed, SAVE_DELAY_MS)
  })
  $('handsCamera').addEventListener('change', ({ target }) => attempt(api.configure({ camera: target.value })))
  for (const tab of $('handsPracticeTabs').querySelectorAll('.hands-step-tab')) {
    tab.addEventListener('click', () => setPracticeStep(tab.dataset.step))
  }
  bindTablistKeys($('handsPracticeTabs'))
  $('handsPracticeReset').addEventListener('click', () => void resetPractice())
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (visible && status) void attempt(api.status()) })
  api.onEvent((event) => {
    if (event.type === 'frame') {
      if (!visible) return
      trackPose(event)
      void drawFrame(event)
    } else if (event.type === 'status') { status = event.status; render() }
  })
}

bind()
setPracticeStep(STEPS.find((s) => !practiceDone.has(s)) || 'click')

export async function refreshHandsPage() {
  visible = true
  // 先接上畫面再問狀態，切回來才不會停一下
  void call(api.watch(true)).catch((error) => console.error('[hands]', error.message))
  await attempt(api.status())
}

export function cooldownHandsPage() {
  if (!visible) return
  visible = false
  void api.watch(false)
  // 不然下次進來會先看到上次停住的那一張
  clearStage()
}
