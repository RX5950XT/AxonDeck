/**
 * 手勢滑鼠頁：開關、看得到自己的手、認到哪個手勢。
 * 鏡頭、辨識與控制滑鼠都在 main 那邊（`src/main/hands/`），離開這一頁手勢照常，只停預覽。
 */
import '../styles/hands.css'
import { electronAPI, showToast } from './app.js'
import { syncCustomSelects } from './custom-select.js'

const $ = (id) => document.getElementById(id)
const api = electronAPI.hands
const SAVE_DELAY_MS = 120
const POSES = { point: '指', two: '兩指', fist: '拳', open: '張開', call: '打電話' }
/** 虛擬鏡頭不能拿來看手（同 `native/axondeck-studio` 的 VIRTUAL） */
const VIRTUAL = /AxonDeck|NVIDIA Broadcast|OBS Virtual|Unity Video|Virtual Camera/
/** 手的骨架：每根手指一條線，加上手掌一圈 */
const BONES = [[0, 1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20], [0, 5, 9, 13, 17, 0]]

let status = null
let visible = false
let saveTimer = 0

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

/* ── 畫面 ── */

function stateText() {
  const { phase, progress, yielding } = status
  if (phase === 'downloading') return `第一次使用，正在下載辨識模型 ${Math.round((progress || 0) * 100)}%`
  if (phase === 'starting') return '正在打開鏡頭'
  if (phase !== 'on') return ''
  return yielding ? '你在用滑鼠，先讓給你' : '控制中'
}

function render() {
  const { supported, phase, problem, config } = status
  const on = phase !== 'off'
  $('handsOn').checked = on
  $('handsOn').disabled = !supported
  $('handsState').textContent = stateText()
  $('handsState').dataset.live = String(phase === 'on' && !status.yielding)
  $('handsProblem').hidden = supported && !problem
  $('handsProblem').textContent = supported ? problem : '手勢滑鼠目前只有 Windows 版。'
  $('handsSpeed').value = config.speed
  $('handsSpeedOut').value = config.speed
  renderClip(status)
  if (phase !== 'on') clearStage()
}

function renderClip({ phase, clip, clipSaved }) {
  $('handsClipNow').hidden = !clip
  $('handsClipNow').textContent = clip ? `${clip.step}／${clip.steps}　${clip.text}` : ''
  $('handsRecordBtn').disabled = phase !== 'on' || Boolean(clip)
  $('handsRecordBtn').textContent = clipSaved ? '重錄' : '錄我的手'
  $('handsForgetBtn').hidden = !clipSaved || Boolean(clip)
  $('handsClipHint').textContent = clip ? '錄影中，這時手勢不會動到滑鼠。'
    : clipSaved ? '錄好了，只存在這台電腦。' : '平常用不到。一直認錯時再錄 28 秒，留下來修辨識用。'
}

function clearStage() {
  const canvas = $('handsView')
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
  $('handsStageHint').hidden = false
  $('handsStats').textContent = ''
  markMove('')
}

function markMove(state) {
  for (const row of $('handsMoves').children) row.dataset.on = String(row.dataset.state.split(' ').includes(state))
}

function drawHand(pen, points, width, height) {
  const scale = width / 480
  for (const [color, line] of [['rgb(0 0 0 / .55)', 7], ['#fff', 3]]) {
    pen.strokeStyle = color
    pen.lineWidth = line * scale
    pen.lineCap = pen.lineJoin = 'round'
    pen.beginPath()
    for (const bone of BONES) bone.forEach((i, k) => pen[k ? 'lineTo' : 'moveTo'](points[i][0] * width, points[i][1] * height))
    pen.stroke()
  }
}

async function drawFrame({ image, width, height, points, state, stats }) {
  const picture = await createImageBitmap(new Blob([image], { type: 'image/jpeg' }))
  if (!visible || status?.phase !== 'on') return
  const canvas = $('handsView')
  if (canvas.width !== width * 2 || canvas.height !== height * 2) Object.assign(canvas, { width: width * 2, height: height * 2 })
  const pen = canvas.getContext('2d')
  pen.drawImage(picture, 0, 0, canvas.width, canvas.height)
  if (points) drawHand(pen, points, canvas.width, canvas.height)
  $('handsStageHint').hidden = true
  markMove(state)
  const hand = points ? `　看成「${POSES[stats.seen]}」${Math.round(stats.sure * 100)}%　拇指距離 ${stats.thumb.toFixed(2)}` : '　沒看到手'
  $('handsStats').textContent = `每秒 ${stats.fps} 張　辨識 ${stats.cost} 毫秒${hand}`
}

async function fillCameras() {
  const names = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'videoinput' && d.label && !VIRTUAL.test(d.label)).map((d) => d.label)
  const select = $('handsCamera')
  select.replaceChildren(new Option('自動選擇', ''), ...names.map((name) => new Option(name, name)))
  select.value = names.includes(status.config.camera) ? status.config.camera : ''
  syncCustomSelects()
}

/* ── 操作 ── */

function bind() {
  $('handsOn').addEventListener('change', ({ target }) => attempt(target.checked ? api.start() : api.stop()))
  $('handsSpeed').addEventListener('input', ({ target }) => {
    $('handsSpeedOut').value = target.value
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => attempt(api.configure({ speed: Number(target.value) })), SAVE_DELAY_MS)
  })
  $('handsCamera').addEventListener('change', ({ target }) => attempt(api.configure({ camera: target.value })))
  $('handsRecordBtn').addEventListener('click', () => attempt(api.record()))
  $('handsForgetBtn').addEventListener('click', () => attempt(api.forget()))
  navigator.mediaDevices.addEventListener('devicechange', () => { if (visible && status) void fillCameras() })
  api.onEvent((event) => {
    if (event.type === 'frame') void drawFrame(event)
    else if (event.type === 'status') { status = event.status; render() }
  })
}

bind()

export async function refreshHandsPage() {
  visible = true
  await attempt(api.status())
  if (!status) return
  await fillCameras()
  if (visible) await api.watch(true)
}

export function cooldownHandsPage() {
  if (!visible) return
  visible = false
  void api.watch(false)
}
