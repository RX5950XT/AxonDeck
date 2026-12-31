/**
 * AxonDeck — 系統監控 ▸ 風扇控制。
 *
 * 左邊機殼圖（`fan-case.js`）、中間通道清單、右邊選中那條的設定（曲線在 `fan-curve.js`）。
 * 主機板只給得出接頭名稱，給不出實體位置：開機第一次由接頭編號猜一個，
 * 「識別」把那條拉到全速幾秒，用聽的認出來之後自己改位置。
 *
 * 每秒輪詢一次，但只有內容真的變了才重建節點，平常只改數字：
 * 重建會把鍵盤焦點、打到一半的字、開著的下拉選單一起洗掉。
 */

import '../styles/fans.css'
import { electronAPI, showToast } from './app.js'
import { askConfirm } from './app-dialog.js'
import { initCustomSelects, syncCustomSelects } from './custom-select.js'
import { createFanCase } from './fan-case.js'
import { CURVE_PRESETS, aboveFloor, createCurve, samePoints } from './fan-curve.js'

const POLL_MS = 1000
const MODES = [['bios', 'BIOS 自動'], ['fixed', '固定轉速'], ['curve', '溫度曲線']]
/** 「套用到其他機殼風扇」的範圍：處理器、顯示卡與水冷泵各有各的需求，不一起改 */
const CASE_SLOT = /^(front|rear|top|bottom|side)/

const state = {
  inited: false,
  timer: 0,
  /** @type {any} */ data: null,
  /** @type {string|null} */ selectedId: null,
  /** 正在圖上替選中的風扇挑位置 */
  placing: false,
  /** 拖曳曲線或滑桿中：這一輪不重畫設定 */
  dragging: false,
  /** @type {ReturnType<typeof createFanCase>|null} */ chassis: null,
  /** @type {ReturnType<typeof createCurve>|null} */ curve: null,
  /** @type {any} */ taskStatus: null,
  busy: false
}

const $ = (id) => document.getElementById(id)
const el = (tag, className = '', text = '') => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}
const known = (value) => value !== null && value !== undefined && Number.isFinite(Number(value))
const rpmText = (channel) => (known(channel.rpm) ? `${Math.round(channel.rpm)} RPM` : '無訊號')
const outputOf = (channel) => (known(channel.applied) ? channel.applied : channel.pwm)
const nameOf = (channel) => channel.label || channel.name
const selected = () => state.data?.channels.find((channel) => channel.id === state.selectedId)

function button(className, text, dataset = {}) {
  const node = el('button', className, text)
  node.type = 'button'
  Object.assign(node.dataset, dataset)
  return node
}

// ===== 通道清單 =====

const modeText = (channel) => (
  channel.mode === 'curve' ? '曲線' : channel.mode === 'fixed' ? `固定 ${channel.fixed}%` : 'BIOS'
)

/** 照機殼圖的槽位順序；沒指派的排最後，同組照接頭名稱 */
function sortChannels(data) {
  const order = new Map(data.slots.map((slot, i) => [slot.id, i]))
  const rank = (channel) => order.get(channel.slot) ?? 99
  return [...data.channels].sort((a, b) => rank(a) - rank(b)
    || String(a.name).localeCompare(String(b.name), 'en', { numeric: true }))
}

function buildRow(channel, data) {
  const row = button('fan-row', '', { id: channel.id })
  const name = el('span', 'fan-row-name', nameOf(channel))
  name.append(el('span', 'fan-row-slot', data.slots.find((slot) => slot.id === channel.slot)?.label || '未指派位置'))
  const meter = el('span', 'fan-row-meter')
  meter.append(el('span', 'fan-row-fill'))
  row.append(name, el('span', 'fan-row-rpm'), meter, el('span', 'fan-row-pwm'),
    el('span', `fan-row-mode${channel.mode === 'bios' ? '' : ' is-on'}`, modeText(channel)))
  return row
}

function renderList(data) {
  const host = $('fanList')
  const channels = sortChannels(data)
  const signature = JSON.stringify([data.available, channels.map((c) => [c.id, nameOf(c), c.slot, modeText(c)])])
  if (host.dataset.signature !== signature) {
    const focused = /** @type {HTMLElement|null} */ (document.activeElement?.closest?.('.fan-row'))?.dataset.id
    host.dataset.signature = signature
    host.replaceChildren(...channels.map((channel) => buildRow(channel, data)))
    if (!channels.length) {
      host.append(el('p', 'fan-empty', data.available
        ? '沒有可調整的風扇通道（桌機通常有，筆電多半不行）' : '請先啟用感測器'))
    }
    if (focused) host.querySelector(`.fan-row[data-id="${CSS.escape(focused)}"]`)?.focus()
  }
  for (const channel of channels) {
    const row = host.querySelector(`.fan-row[data-id="${CSS.escape(channel.id)}"]`)
    const output = outputOf(channel)
    row.setAttribute('aria-pressed', String(channel.id === state.selectedId))
    row.querySelector('.fan-row-rpm').textContent = rpmText(channel)
    row.querySelector('.fan-row-pwm').textContent = known(output) ? `${Math.round(output)}%` : '—'
    row.querySelector('.fan-row-fill').style.width = `${known(output) ? output : 0}%`
  }
}

// ===== 選中那條的設定 =====

function field(labelText, control) {
  const wrap = el('label', 'fan-field')
  wrap.append(el('span', 'fan-field-label', labelText), control)
  return wrap
}

function selectFor(fieldName, value, options) {
  const select = el('select', 'select fan-select')
  select.dataset.field = fieldName
  select.append(...options.map((option) => new Option(option.label, option.id, false, option.id === value)))
  return select
}

function editorHead(channel) {
  const head = el('div', 'fan-editor-head')
  const name = el('input', 'input fan-name')
  name.type = 'text'
  name.maxLength = 24
  name.value = channel.label
  name.placeholder = channel.name
  name.title = '改名稱'
  name.setAttribute('aria-label', '風扇名稱')
  name.dataset.field = 'label'
  const identify = button('btn btn-secondary btn-sm', channel.identifying ? '轉動中…' : '識別', { action: 'identify' })
  identify.disabled = channel.identifying
  identify.title = '全速轉幾秒，用聽的認是哪一顆'
  head.append(name, identify)
  return head
}

function editorFacts(channel, source) {
  const facts = el('dl', 'fan-facts')
  const items = [['轉速', 'rpm'], ['輸出', 'out'], ...(channel.mode === 'curve' ? [[source?.label || '來源', 'source']] : []), ['接頭', 'port']]
  for (const [label, key] of items) {
    const item = el('div', `fan-fact is-${key}`)
    const value = el('dd', '', key === 'port' ? channel.name : '')
    value.dataset.live = key
    item.append(el('dt', '', label), value)
    facts.append(item)
  }
  return facts
}

function placeField(channel, data) {
  const wrap = el('div', 'fan-place')
  wrap.append(selectFor('slot', channel.slot, [{ id: '', label: '未指派' }, ...data.slots]),
    button('btn btn-secondary btn-sm', '在圖上選', { action: 'place' }))
  return field('位置', wrap)
}

function modePicker(channel) {
  const modes = el('div', 'segmented fan-modes')
  modes.setAttribute('role', 'group')
  modes.setAttribute('aria-label', '控制方式')
  for (const [id, text] of MODES) {
    const node = button(`seg-btn${channel.mode === id ? ' active' : ''}`, text, { mode: id })
    node.setAttribute('aria-pressed', String(channel.mode === id))
    modes.append(node)
  }
  return modes
}

/** 滑桿＋數字；放開才存 */
function slider(fieldName, value, min) {
  const wrap = el('div', 'fan-range-wrap')
  const range = el('input', 'fan-range')
  Object.assign(range, { type: 'range', min: String(min), max: '100', value: String(value) })
  range.dataset.field = fieldName
  wrap.append(range, el('span', 'fan-range-out', `${value}%`))
  return wrap
}

function curveSection(channel, data, source) {
  const section = el('section', 'fan-plot')
  const presets = el('div', 'fan-presets')
  presets.setAttribute('role', 'group')
  presets.setAttribute('aria-label', '現成曲線')
  presets.append(...CURVE_PRESETS.map((preset) => button('fan-preset', preset.label, { preset: preset.id })))
  const bar = el('div', 'fan-plot-head')
  bar.append(field('依據', selectFor('source', channel.source, data.sources)), presets)
  state.curve = createCurve({
    points: channel.points,
    floor: channel.minPwm,
    unit: source?.unit || '',
    onDrag: (on) => { state.dragging = on },
    onSave: (points) => {
      // 本機已經是新的樣子：先記下來，伺服器回一樣的東西就不必重建（鍵盤焦點才留得住）
      channel = { ...channel, points }
      $('fanEditor').dataset.signature = editorSignature(channel)
      markPreset(channel)
      saveChannel(channel.id, { points })
    }
  })
  section.append(bar, state.curve.el, el('p', 'fan-hint', '點空白加點，拖曳調整，右鍵刪除。'))
  return section
}

function markPreset(channel) {
  for (const node of $('fanEditor').querySelectorAll('.fan-preset')) {
    const preset = CURVE_PRESETS.find((one) => one.id === node.dataset.preset)
    node.setAttribute('aria-pressed', String(samePoints(aboveFloor(preset.points, channel.minPwm), channel.points)))
  }
}

const caseMates = (channel) => (CASE_SLOT.test(channel.slot)
  ? state.data.channels.filter((one) => one.id !== channel.id && CASE_SLOT.test(one.slot)) : [])

const editorSignature = (channel) => JSON.stringify([
  channel.id, channel.label, channel.slot, channel.mode, channel.fixed, channel.minPwm, channel.source,
  channel.points, channel.identifying, channel.panic, caseMates(channel).length
])

function buildEditor(channel, data) {
  const host = $('fanEditor')
  const source = data.sources.find((one) => one.id === channel.source)
  state.curve = null
  const parts = [editorHead(channel), editorFacts(channel, source)]
  if (channel.panic) parts.push(el('p', 'fan-note is-warn', `溫度超過 ${data.panicTemp}°C，已強制全速。`))
  parts.push(placeField(channel, data), modePicker(channel))
  if (channel.mode === 'fixed') parts.push(field('轉速', slider('fixed', channel.fixed, channel.minPwm)))
  if (channel.mode === 'curve') parts.push(curveSection(channel, data, source))
  if (channel.mode !== 'bios') {
    const floor = field('最低轉速', slider('minPwm', channel.minPwm, data.minFloor))
    floor.title = 'App 被強制關閉時，風扇會停在最後的轉速；下限就是保險。'
    parts.push(floor)
  }
  const mates = caseMates(channel).length
  if (mates && channel.mode !== 'bios') {
    parts.push(button('btn btn-secondary btn-sm fan-copy', `套用到其他 ${mates} 顆機殼風扇`, { action: 'copy' }))
  }
  host.replaceChildren(...parts)
  markPreset(channel)
  initCustomSelects(host)
  syncCustomSelects(host)
}

function renderEditor(data) {
  const host = $('fanEditor')
  if (state.dragging) return
  const channel = selected()
  host.hidden = !channel
  if (!channel) return
  const signature = editorSignature(channel)
  const active = document.activeElement
  const typing = host.contains(active) && active.matches('input[type="text"]')
  // 正在打字或下拉開著時不重建；換了一條風扇就一定要換
  const locked = host.dataset.id === channel.id && (typing || host.querySelector('[aria-expanded="true"]'))
  if (host.dataset.signature !== signature && !locked) {
    host.dataset.signature = signature
    host.dataset.id = channel.id
    buildEditor(channel, data)
  }
  const output = outputOf(channel)
  const unit = data.sources.find((one) => one.id === channel.source)?.unit || ''
  const live = {
    rpm: rpmText(channel),
    out: known(output) ? `${Math.round(output)}%` : '—',
    source: known(channel.sourceValue) ? `${Math.round(channel.sourceValue)}${unit}` : '讀不到'
  }
  for (const [key, text] of Object.entries(live)) {
    const node = host.querySelector(`[data-live="${key}"]`)
    if (node) node.textContent = text
  }
  state.curve?.live(channel.sourceValue, output)
}

// ===== 狀態列與提醒 =====

function noticeLines(data) {
  const task = state.taskStatus
  const lines = []
  if (data.crashedLastRun) lines.push(['warn', '上次結束時風扇還在手動模式，重新開機才會回 BIOS 曲線。'])
  if (data.enabled && !data.available) lines.push(['warn', '感測器沒有連線，風扇交由 BIOS 控制。'])
  if (task?.manual && task.hint) lines.push(['info', task.hint])
  if (task && !task.manual && !task.installed) {
    lines.push(['info', task.canInstall ? '建立排程工作後，開機就能接管，也不必每次按允許。' : task.reason])
  }
  return lines
}

function renderBar(data) {
  const toggle = /** @type {HTMLInputElement} */ ($('fanEnabled'))
  if (document.activeElement !== toggle) toggle.checked = data.enabled
  const taken = data.channels.filter((channel) => known(channel.applied)).length
  $('fanStatus').textContent = data.enabled
    ? `已接管 ${taken} / ${data.channels.length} 顆` : `BIOS 控制中，共 ${data.channels.length} 顆`
  const task = state.taskStatus
  $('fanTaskBtn').hidden = !(task && !task.installed && task.canInstall)
  // Linux 的授權按鈕換字（Windows 不帶 label，維持 HTML 原字）
  if (task?.label) $('fanTaskBtn').textContent = task.label
  const lines = noticeLines(data)
  const signature = JSON.stringify(lines)
  if ($('fanNotices').dataset.signature === signature) return
  $('fanNotices').dataset.signature = signature
  $('fanNotices').replaceChildren(...lines.map(([kind, text]) => el('p', `fan-note is-${kind}`, text)))
}

function renderCase(data) {
  state.chassis.update(data, state.selectedId)
  const channel = selected()
  $('fanCaseCard').classList.toggle('is-placing', state.placing)
  $('fanCaseHint').textContent = state.placing && channel ? `點一個位置，放「${nameOf(channel)}」` : '拖曳可以轉動'
  $('fanPlaceCancel').hidden = !state.placing
}

// ===== 資料流 =====

/** 每條通道各留最後一次還沒送出的修改（只留一筆的話，改 B 再改 A 會把 B 弄丟） */
const pendingSaves = new Map()

function saveChannel(id, patch) {
  if (state.busy) {
    // 上一次還沒回來：留住、回來後補送，不然晶片停在舊曲線，下一秒輪詢又把點畫回去
    pendingSaves.set(id, { ...(pendingSaves.get(id) || {}), ...patch })
    return
  }
  state.busy = true
  electronAPI.sysmon.fanSetChannel(id, patch)
    .then((res) => {
      if (!res?.ok) showToast(res?.error?.message || '風扇設定沒存成功', 'error')
      // 還有等著送的就不畫這次的回應，免得把畫面拉回較舊的那一版
      else if (!pendingSaves.size) render(res.data)
    })
    .finally(() => {
      state.busy = false
      const [next] = pendingSaves
      if (!next) return
      pendingSaves.delete(next[0])
      saveChannel(next[0], next[1])
    })
}

function render(data) {
  state.data = data
  if (!selected()) state.selectedId = sortChannels(data)[0]?.id ?? null
  renderCase(data)
  renderBar(data)
  renderList(data)
  renderEditor(data)
}

/** @param {Promise<any>} request */
const renderWhen = (request) => request.then((res) => { if (res?.ok) render(res.data) }).catch(() => {})

function poll() {
  // 有修改還沒送完時不畫：讀回來的是舊值
  if (document.hidden || state.busy) return
  electronAPI.sysmon.fanList()
    .then((res) => { if (res?.ok && !state.busy) render(res.data) })
    .catch(() => {})
}

function select(id) {
  state.selectedId = id
  state.placing = false
  if (state.data) render(state.data)
}

// ===== 事件 =====

function onSlot(slot) {
  const channel = selected()
  if (state.placing && channel) {
    state.placing = false
    saveChannel(channel.id, { slot })
    render(state.data)
    return
  }
  // 同一格裝了不只一顆時，再點一次換下一顆
  const here = state.data.channels.filter((one) => one.slot === slot)
  if (here.length) select(here[(here.findIndex((one) => one.id === state.selectedId) + 1) % here.length].id)
}

async function copyToCase(channel) {
  const mates = caseMates(channel)
  const sure = await askConfirm(`把這組設定套用到其他 ${mates.length} 顆機殼風扇？`, {
    desc: `會蓋掉這幾顆原本的設定：${mates.map(nameOf).join('、')}`, confirmText: '套用'
  })
  if (!sure) return
  const { mode, fixed, source, points, minPwm } = channel
  for (const mate of mates) saveChannel(mate.id, { mode, fixed, source, points, minPwm })
}

function onEditorClick(event) {
  const target = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('button'))
  const channel = selected()
  if (!target || !channel) return
  const { mode, preset, action } = target.dataset
  if (mode) saveChannel(channel.id, { mode })
  if (preset) saveChannel(channel.id, { points: aboveFloor(CURVE_PRESETS.find((one) => one.id === preset).points, channel.minPwm) })
  if (action === 'identify') electronAPI.sysmon.fanIdentify(channel.id).then(poll)
  if (action === 'copy') copyToCase(channel)
  if (action === 'place') {
    // 按鈕包在 <label> 裡：不擋的話會順便打開旁邊的下拉選單
    event.preventDefault()
    state.placing = !state.placing
    renderCase(state.data)
    $('fanCaseCard').scrollIntoView({ block: 'nearest' })
  }
}

function onEditorInput(event) {
  const target = /** @type {HTMLInputElement} */ (event.target)
  const name = target.dataset?.field
  if (!name || !state.selectedId) return
  const isRange = target.type === 'range'
  if (isRange) target.parentElement.querySelector('.fan-range-out').textContent = `${target.value}%`
  // 打完或放開才存：逐字存會打斷輸入法，逐格存會一直寫晶片
  if (event.type === 'input') {
    if (isRange) state.dragging = true
    return
  }
  state.dragging = false
  const channel = selected()
  const patch = { [name]: isRange ? Number(target.value) : target.value }
  // 下限拉高時，曲線與固定值也要跟著墊高，畫面才不會跟實際輸出對不上
  if (name === 'minPwm' && channel) {
    patch.points = aboveFloor(channel.points, patch.minPwm)
    patch.fixed = Math.max(channel.fixed, patch.minPwm)
  }
  saveChannel(state.selectedId, patch)
}

function installTask() {
  electronAPI.sysmon.fanTaskInstall().then((res) => {
    if (res?.ok) state.taskStatus = { ...res.data, canInstall: res.data?.manual ? res.data.canInstall : true, reason: '' }
    // Linux：pkexec 被取消或失敗要講出來，不然按了像沒反應
    else if (state.taskStatus?.manual) state.taskStatus = { ...state.taskStatus, hint: res?.error?.message || '授權失敗。' }
    else showToast(res?.error?.message || '排程工作沒有建立成功', 'error')
    poll()
  })
}

function initFanPanel() {
  if (state.inited) return
  state.inited = true
  state.chassis = createFanCase($('fanChassis'), { onSlot })
  $('fanCaseReset').addEventListener('click', () => state.chassis.resetView())
  $('fanPlaceCancel').addEventListener('click', () => { state.placing = false; renderCase(state.data) })
  $('fanEnabled').addEventListener('change', (event) => {
    renderWhen(electronAPI.sysmon.fanEnable(/** @type {HTMLInputElement} */ (event.target).checked))
  })
  $('fanResetBtn').addEventListener('click', () => renderWhen(electronAPI.sysmon.fanResetAll()))
  $('fanTaskBtn').addEventListener('click', installTask)
  $('fanList').addEventListener('click', (event) => {
    const row = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('.fan-row'))
    if (row) select(row.dataset.id)
  })
  $('fanEditor').addEventListener('click', onEditorClick)
  $('fanEditor').addEventListener('input', onEditorInput)
  $('fanEditor').addEventListener('change', onEditorInput)
}

export function showFanPanel() {
  initFanPanel()
  if (!state.taskStatus) {
    electronAPI.sysmon.fanTaskStatus().then((res) => {
      if (res?.ok) state.taskStatus = res.data
      if (state.data) renderBar(state.data)
    })
  }
  poll()
  if (!state.timer) state.timer = window.setInterval(poll, POLL_MS)
}

export function hideFanPanel() {
  if (!state.timer) return
  window.clearInterval(state.timer)
  state.timer = 0
}
