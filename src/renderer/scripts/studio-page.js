/**
 * 設定頁的「收音與鏡頭」：麥克風降噪、虛擬背景、自動置中。
 * 影音都在 main 底下的引擎處理，這裡只有設定、預覽與試聽；捲走或離開設定頁就放開鏡頭和麥克風的預覽。
 */
import { electronAPI, showToast } from './app.js'
import { mediaControls } from './media-controls.js'
import { pressTwice } from './press-twice.js'
import { syncCustomSelects } from './custom-select.js'
import { registerRetireGuard } from './page-windows.js'

const $ = (id) => document.getElementById(id)
const section = $('set-studio')
const api = electronAPI.studio
const SAVE_DELAY_MS = 120
/** 看音量會打開麥克風：設定頁捲動時只是路過就不要開 */
const SETTLE_MS = 600
const PREVIEW_HINT = '只有你看得到，按下才會開鏡頭'
/** 音量條左端的分貝；再小聲就當作安靜 */
const METER_FLOOR_DB = -60
const DIM_FPS = 15
const ENGINE_NAMES = { gpu: '顯示卡去背', light: '輕量去背', off: '沒有去背' }

let status = null
let visible = false
let settleTimer = 0
let previewing = false
let sampling = false
let sampleUrls = []
/** 還沒送出的設定；送出前收到的狀態不可以把它蓋回去 */
const pending = { mic: {}, camera: {} }
const timers = {}

registerRetireGuard(() => !previewing && !sampling && !status?.installing && status?.mic.progress == null && status?.camera.progress == null)

async function call(promise) {
  const result = await promise
  if (!result.ok) throw new Error(result.error?.message || '操作失敗')
  return result.data
}

/** 使用者按的動作：失敗就說原因，不往外丟 */
async function attempt(promise) {
  try {
    await call(promise)
    return true
  } catch (error) {
    showToast(error.message, 'error')
    return false
  }
}

const valueOf = (kind, key) => (key in pending[kind] ? pending[kind][key] : status[kind].config[key])

async function flush(kind) {
  clearTimeout(timers[kind])
  const patch = pending[kind]
  await attempt(api.configure(kind, patch))
  // 送出期間又改過的欄位留著等下一次
  for (const [key, value] of Object.entries(patch)) if (pending[kind][key] === value) delete pending[kind][key]
  render()
}

function change(kind, key, value) {
  pending[kind] = { ...pending[kind], [key]: value }
  clearTimeout(timers[kind])
  timers[kind] = setTimeout(() => { void flush(kind) }, SAVE_DELAY_MS)
  render()
}

/* ── 畫面 ── */

function fillSelect(key, options, empty) {
  const select = section.querySelector(`select[data-key="${key}"]`)
  const list = options.length ? options : [['', empty]]
  const signature = JSON.stringify(list)
  if (select.dataset.options === signature) return
  select.dataset.options = signature
  select.replaceChildren(...list.map(([value, label]) => new Option(label, value)))
}

function fillDevices() {
  const { microphones = [], cameras = [], gpus = [] } = status.devices || {}
  fillSelect('input', microphones.length ? [['', '系統預設'], ...microphones.map((m) => [m.id, m.name])] : [], '找不到麥克風')
  fillSelect('camera', cameras.length ? [['', '自動選擇'], ...cameras.map((c) => [c.id, c.name])] : [], '找不到鏡頭')
  fillSelect('gpu', gpus.map((g) => [String(g.index), g.name]), '找不到顯示卡')
}

function renderInputs() {
  for (const input of section.querySelectorAll('[data-kind][data-key]')) {
    const value = valueOf(input.dataset.kind, input.dataset.key)
    if (input.type === 'checkbox') input.checked = value
    else {
      // 存著的裝置被拔掉：顯示第一個選項（引擎也是這樣退回）
      const known = input.tagName !== 'SELECT' || [...input.options].some((o) => o.value === String(value))
      input.value = known ? String(value) : input.options[0].value
    }
    const output = input.parentElement.querySelector('output')
    if (output) output.value = input.value
  }
  syncCustomSelects()
}

function renderBackground() {
  const background = valueOf('camera', 'background')
  for (const button of $('studioBackground').children) {
    const on = button.dataset.value === background
    button.setAttribute('aria-checked', String(on))
    button.classList.toggle('active', on)
    button.tabIndex = on ? 0 : -1
  }
  const shown = {
    blur: background === 'blur',
    image: background === 'image',
    color: background === 'color',
    follow: valueOf('camera', 'follow'),
    gpu: valueOf('camera', 'quality') !== 'light' && (status.devices?.gpus.length || 0) > 1
  }
  for (const field of section.querySelectorAll('[data-for]')) field.hidden = !shown[field.dataset.for]
  const { thumb } = status.camera.config
  $('studioThumb').hidden = !thumb
  if (thumb && $('studioThumb').src !== thumb) $('studioThumb').src = thumb
  $('studioPickImage').textContent = thumb ? '換一張' : '選擇圖片'
}

const installed = (kind) => (kind === 'mic' ? Boolean(status.devices?.cable) : status.devices?.vcam === 'ready')

function stateText(kind) {
  const item = status[kind]
  if (!item.supported || !item.ready || !installed(kind)) return ''
  if (item.live) return '使用中'
  if (!valueOf(kind, 'enabled')) return '已關閉'
  return kind === 'mic' ? '待命中，有程式收音時才開麥克風' : '待命中，有程式看鏡頭時才開鏡頭'
}

function renderKind(kind, name) {
  const item = status[kind]
  const usable = item.supported && status.engine
  const setup = $(`studio${name}Setup`)
  setup.hidden = !usable || (item.ready && installed(kind))
  const [downloadRow, installRow] = setup.children
  downloadRow.hidden = item.ready
  installRow.hidden = installed(kind)
  const busy = item.progress != null
  const button = downloadRow.querySelector('button')
  button.textContent = busy ? '取消' : '下載'
  button.disabled = !busy && (status.mic.progress != null || status.camera.progress != null)
  $(`studio${name}Size`).textContent = busy
    ? `下載中 ${item.progress}%`
    : `約 ${Math.max(1, Math.round(item.pendingBytes / 1e6))} MB，只需下載一次`
  const install = installRow.querySelector('.btn')
  install.textContent = status.installing === kind ? '安裝中…' : kind === 'camera' && status.devices?.vcam === 'outdated' ? '更新' : '安裝'
  install.disabled = Boolean(status.installing)

  const power = $(`studio${name}On`)
  power.checked = valueOf(kind, 'enabled')
  power.disabled = !usable || (!power.checked && !(item.ready && installed(kind)))
  const state = $(`studio${name}State`)
  state.textContent = stateText(kind)
  state.dataset.live = String(Boolean(item.live))
  const problem = $(`studio${name}Problem`)
  problem.textContent = item.problem
  problem.hidden = !item.problem
}

function render() {
  if (!status) return
  const notice = !status.mic.supported ? '收音與鏡頭目前只支援 Windows 與 Linux。'
    : !status.engine ? '這個版本沒有附上影音引擎，請更新 AxonDeck。'
      : !status.camera.supported ? '這台電腦可以用麥克風降噪；虛擬鏡頭目前只支援 Windows 11。' : ''
  $('studioNotice').textContent = notice
  $('studioNotice').hidden = !notice
  // Linux、Windows 10 沒有虛擬鏡頭：整塊收起來，不留一排按不了的開關
  $('studioCamera').hidden = !status.camera.supported
  fillDevices()
  renderInputs()
  renderBackground()
  renderKind('mic', 'Mic')
  renderKind('camera', 'Camera')
  const cameraReady = status.engine && status.camera.supported && status.camera.ready
  $('studioPreviewBtn').disabled = !cameraReady
  const noCamera = !['ready', 'outdated'].includes(status.devices?.vcam)
  for (const id of ['studioRemoveCamera', 'studioShareCamera']) $(id).hidden = noCamera
  $('studioSampleBtn').disabled = sampling || !status.engine || !status.mic.ready
  $('studioMeters').hidden = !status.mic.running
  const { cable, vcamName } = status.devices || {}
  $('studioMicUse').hidden = !cable
  $('studioMicUse').textContent = cable ? `視訊軟體的麥克風選「${cable}」` : ''
  $('studioCameraUse').hidden = !vcamName
  $('studioCameraUse').textContent = vcamName ? `視訊軟體的鏡頭選「${vcamName}」` : ''
}

/* ── 預覽、音量、試聽 ── */

async function setPreview(on) {
  if (previewing === on) return
  previewing = on
  const button = $('studioPreviewBtn')
  button.textContent = on ? '關閉預覽' : '開啟預覽'
  button.setAttribute('aria-pressed', String(on))
  $('studioStage').hidden = !on
  if (!on) clearPreview()
  if (!await attempt(api.watch('camera', on)) && on) void setPreview(false)
}

function clearPreview() {
  $('studioPreview').hidden = true
  $('studioPreview').removeAttribute('src')
  $('studioStageHint').hidden = false
  $('studioStats').textContent = PREVIEW_HINT
}

function showFrame(jpeg) {
  if (!previewing) return
  $('studioPreview').src = `data:image/jpeg;base64,${jpeg}`
  $('studioPreview').hidden = false
  $('studioStageHint').hidden = true
}

/** 處理來得及、張數卻很低，就是鏡頭自己放慢（暗的時候會拉長曝光） */
function statsText({ fps, workMs, engine }) {
  const dim = fps < DIM_FPS && workMs < 1000 / DIM_FPS
  return `每秒 ${Math.round(fps)} 張，每張處理 ${Math.round(workMs)} 毫秒，${ENGINE_NAMES[engine]}${dim ? '。光線偏暗時鏡頭會自己放慢，開亮一點就會順。' : ''}`
}

function setMeter(id, db) {
  const level = Math.min(1, Math.max(0, 1 - db / METER_FLOOR_DB))
  $(id).firstElementChild.style.transform = `scaleX(${level.toFixed(3)})`
}

function receive(event) {
  if (event.type === 'preview') showFrame(event.jpeg)
  else if (event.type === 'level') {
    setMeter('studioMeterIn', event.input)
    setMeter('studioMeterOut', event.output)
  } else if (event.type === 'stats') {
    if (previewing) $('studioStats').textContent = statsText(event)
  } else if (event.type === 'status') {
    const wasOn = status?.mic.config.enabled
    status = event.status
    render()
    if (status.mic.config.enabled !== wasOn) watchMic()
  }
}

/** 降噪開著、而且人停在這一區，才顯示音量（會打開麥克風） */
function watchMic() {
  void attempt(api.watch('mic', visible && Boolean(status?.mic.config.enabled)))
}

async function recordSample() {
  sampling = true
  render()
  $('studioSampleBtn').textContent = '錄音中，請說話…'
  try {
    const { before, after } = await call(api.sample())
    sampleUrls.forEach((url) => URL.revokeObjectURL(url))
    sampleUrls = [before, after].map((bytes) => URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })))
    ;[$('studioBefore').src, $('studioAfter').src] = sampleUrls
    $('studioSampleResult').hidden = false
  } catch (error) {
    showToast(error.message, 'error')
  } finally {
    sampling = false
    $('studioSampleBtn').textContent = $('studioSampleResult').hidden ? '錄 5 秒試聽' : '重新錄 5 秒'
    render()
  }
}

/* ── 事件 ── */

const ACTIONS = {
  'download-mic': () => toggleDownload('mic'),
  'download-camera': () => toggleDownload('camera'),
  'install-cable': async () => { if (await attempt(api.installCable())) showToast('虛擬麥克風裝好了') },
  'install-camera': async () => { if (await attempt(api.installCamera())) showToast('虛擬鏡頭裝好了') },
  'uninstall-camera': async (button) => {
    if (pressTwice(button, '確定移除？', '移除後視訊軟體看不到「AxonDeck Camera」，之後可以再裝') && await attempt(api.uninstallCamera())) showToast('虛擬鏡頭已移除')
  },
  'cable-page': () => attempt(api.openCablePage()),
  'camera-settings': () => attempt(api.openCameraSettings())
}

const toggleDownload = (kind) => attempt(status[kind].progress == null ? api.download(kind) : api.cancelDownload())

function onInput({ target }) {
  const { kind, key } = target.dataset
  if (!kind || !key) return
  const number = target.type === 'range' || key === 'gpu'
  change(kind, key, target.type === 'checkbox' ? target.checked : number ? Number(target.value) : target.value)
}

async function togglePower(kind, input) {
  change(kind, 'enabled', input.checked)
  await flush(kind)
}

function pickBackground(value) {
  if (value === 'image' && !status.camera.config.thumb) void attempt(api.pickImage())
  else change('camera', 'background', value)
}

function onBackgroundKey(event) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
  if (!step) return
  event.preventDefault()
  const buttons = [...$('studioBackground').children]
  const next = buttons[(buttons.indexOf(event.target) + step + buttons.length) % buttons.length]
  next.focus()
  pickBackground(next.dataset.value)
}

function bind() {
  section.addEventListener('input', onInput)
  section.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]')
    if (button) void ACTIONS[button.dataset.action](button)
  })
  $('studioBackground').addEventListener('click', (event) => {
    const { value } = event.target.dataset
    if (value) pickBackground(value)
  })
  $('studioBackground').addEventListener('keydown', onBackgroundKey)
  $('studioPickImage').addEventListener('click', () => attempt(api.pickImage()))
  $('studioPreviewBtn').addEventListener('click', () => setPreview(!previewing))
  $('studioSampleBtn').addEventListener('click', recordSample)
  mediaControls($('studioBefore'))
  mediaControls($('studioAfter'))
  $('studioMicOn').addEventListener('change', (event) => togglePower('mic', event.target))
  $('studioCameraOn').addEventListener('change', (event) => togglePower('camera', event.target))
  api.onEvent(receive)
}

bind()

export async function refreshStudioPage() {
  if (visible) return
  visible = true
  try {
    status = await call(api.status())
    render()
    clearTimeout(settleTimer)
    if (visible) settleTimer = setTimeout(watchMic, SETTLE_MS)
  } catch (error) {
    showToast(error.message, 'error')
  }
}

export function cooldownStudioPage() {
  if (!visible) return
  visible = false
  clearTimeout(settleTimer)
  void setPreview(false)
  watchMic()
}
