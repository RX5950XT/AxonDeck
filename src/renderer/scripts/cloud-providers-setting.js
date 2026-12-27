/**
 * 設定頁「模型設定」的供應商清單：全部直接列出來，點一家才展開編輯（一次一家）。
 *
 * 草稿 `draft` 是唯一的資料，欄位一改就寫進去，存檔時整批送回 main。
 * 存檔時機由 app.js 管：這裡的修改都以 `change`／`input` 冒泡到 `#set-cloud`。
 */

import { showToast, electronAPI, cleanIpcError, openSettingsPage } from './app.js'
import { classifyModel, MODEL_PLACES, MODEL_TYPES } from '../../shared/cloud-model-types.mjs'
import { AGY_ID, builtinOf } from '../../shared/cloud-builtins.mjs'
import { initCustomSelects } from './custom-select.js'
import { toolIcon } from './ws-tool-icons.js'

/** 與 main 的 cloud-providers.js 對齊；這裡只是提早擋下，真正的上限在 main */
const MAX_PROVIDERS = 30
const MAX_MODELS = 120
const DELETE_ARM_MS = 3000

/** @typedef {{ id: string, type: string }} Model */
/** @typedef {{ id: string, name: string, apiUrl: string, apiKey: string, models: Model[] }} Provider */

/** @type {Provider[]} */
let draft = []
/** 展開中的那一家 */
let openId = ''
let bound = false

const byId = (id) => document.getElementById(id)
const listEl = () => byId('cloudProviderList')

function el(tag, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function button(label, className, onClick) {
  const node = /** @type {HTMLButtonElement} */ (el('button', className, label))
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}

/** 告訴設定頁「有東西改了，該存了」 */
const touch = () => listEl().dispatchEvent(new Event('change', { bubbles: true }))

// ===== 給 app.js =====

export async function loadCloudProviders() {
  if (!listEl()) return
  if (!bound) bind()
  const saved = await electronAPI.store.get('cloudProviders', [])
  const next = (Array.isArray(saved) ? saved : []).map((provider) => ({
    ...provider,
    // 以前認不出來、停在「待選用途」的重新認一次
    models: provider.models.map(({ id, type }) => ({ id, type: type === 'unknown' ? classifyModel(id) : type }))
  }))
  if (listEl().childElementCount && JSON.stringify(next) === JSON.stringify(draft)) return
  draft = next
  render()
}

/** @returns {string} 不能存的原因；空字串＝可以存 */
export function cloudProvidersError() {
  const bad = draft.find((provider) => provider.apiUrl && !/^https?:\/\//i.test(provider.apiUrl))
  return bad ? `尚未儲存：${bad.name || '供應商'}的 API URL 要以 http:// 或 https:// 開頭` : ''
}

export const saveCloudProviders = () => electronAPI.store.set('cloudProviders', draft)

// ===== 清單 =====

function bind() {
  bound = true
  byId('cloudAddProviderBtn').addEventListener('click', addProvider)
  bindScanDialog()
}

function render() {
  listEl().replaceChildren(...draft.map(providerItem))
  initCustomSelects(listEl())
}

/** @param {Provider} provider @returns {{ text: string, warn: boolean }} */
function summary(provider) {
  const count = provider.models.length
  if (provider.id === AGY_ID) return { text: `${count} 個模型 · 跟著反向代理自動更新`, warn: false }
  if (!provider.apiUrl) return { text: '還沒填 API URL', warn: true }
  if (!provider.apiKey && builtinOf(provider.apiUrl)) return { text: '還沒填 API Key', warn: true }
  if (!count) return { text: '還沒加入模型', warn: true }
  return { text: `${count} 個模型 · ${provider.apiUrl.replace(/^https?:\/\//, '').split('/')[0]}`, warn: false }
}

/** @param {Provider} provider */
function providerItem(provider) {
  const open = provider.id === openId
  const item = el('div', `cloud-provider${open ? ' is-open' : ''}`)
  item.dataset.id = provider.id
  const head = button('', 'cloud-provider-head', () => toggle(provider.id))
  head.setAttribute('aria-expanded', String(open))
  head.append(el('span', 'cloud-provider-name'), el('span', 'cloud-provider-sub'), toolIcon('chevron-down'))
  item.append(head)
  if (open) item.append(provider.id === AGY_ID ? proxyBody(provider) : editorBody(provider))
  paintHead(item, provider)
  return item
}

/** 邊打字邊更新標題列，不重畫（重畫會丟掉輸入焦點） @param {HTMLElement} item @param {Provider} provider */
function paintHead(item, provider) {
  const { text, warn } = summary(provider)
  item.querySelector('.cloud-provider-name').textContent = provider.name || '未命名供應商'
  const sub = item.querySelector('.cloud-provider-sub')
  sub.textContent = text
  sub.classList.toggle('is-warn', warn)
}

const itemOf = (id) => /** @type {HTMLElement | null} */ (listEl().querySelector(`[data-id="${CSS.escape(id)}"]`))

/** 重畫後把鍵盤焦點放回去 @param {string} id @param {string} selector */
function focusIn(id, selector) {
  const target = /** @type {HTMLElement | null} */ (itemOf(id)?.querySelector(selector))
  target?.focus({ preventScroll: true })
}

/** 只重畫這一家 @param {Provider} provider */
function repaint(provider) {
  const item = providerItem(provider)
  itemOf(provider.id)?.replaceWith(item)
  initCustomSelects(item)
  return item
}

function toggle(id) {
  const before = openId
  openId = openId === id ? '' : id
  for (const provider of draft) if (provider.id === before || provider.id === id) repaint(provider)
  focusIn(id, '.cloud-provider-head')
}

function addProvider() {
  if (draft.length >= MAX_PROVIDERS) return showToast(`最多 ${MAX_PROVIDERS} 組供應商`, 'error')
  const id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  // 還沒填任何東西就不存，免得按了又離開留下空的一家
  draft = [...draft, { id, name: '', apiUrl: '', apiKey: '', models: [] }]
  openId = id
  render()
  itemOf(id).scrollIntoView({ block: 'nearest' })
  focusIn(id, 'input')
}

/** @param {Provider} provider */
function removeProvider(provider) {
  draft = draft.filter((item) => item !== provider)
  openId = ''
  render()
  touch()
}

// ===== 展開後 =====

/** 反向代理的網址、金鑰、模型都由 main 同步，改了也會被蓋掉，所以只給看 @param {Provider} provider */
function proxyBody(provider) {
  const body = el('div', 'cloud-provider-body')
  const link = button('反向代理設定', 'btn btn-secondary btn-sm', () => openSettingsPage('agy'))
  const actions = el('div', 'cloud-provider-actions')
  actions.append(link)
  body.append(modelGroups(provider, true), actions)
  return body
}

/** @param {Provider} provider */
function editorBody(provider) {
  const body = el('div', 'cloud-provider-body')
  const builtin = builtinOf(provider.apiUrl)
  const fields = el('div', 'cloud-provider-fields')
  // 內建的幾家名稱與網址都填好了，只需要金鑰
  if (!builtin || builtin.name !== provider.name) fields.append(textField(provider, 'name', '名稱', '例如 DeepSeek', 40))
  fields.append(keyField(provider))
  if (!builtin) fields.append(textField(provider, 'apiUrl', 'API URL', 'https://api.example.com/v1', 500))
  body.append(fields, modelGroups(provider, false), modelTools(provider), dangerRow(provider))
  return body
}

/** @param {Provider} provider @param {'name' | 'apiUrl' | 'apiKey'} key */
function textField(provider, key, label, placeholder, maxLength) {
  const group = el('div', `setting-group${key === 'apiUrl' ? ' is-wide' : ''}`)
  const input = /** @type {HTMLInputElement} */ (el('input', 'input'))
  Object.assign(input, { type: 'text', id: `cloudField-${key}`, value: provider[key], placeholder, maxLength, spellcheck: false, autocomplete: 'off' })
  input.addEventListener('input', () => {
    provider[key] = input.value.trim()
    paintHead(itemOf(provider.id), provider)
  })
  const caption = /** @type {HTMLLabelElement} */ (el('label', '', label))
  caption.htmlFor = input.id
  group.append(caption, input)
  return group
}

/** @param {Provider} provider */
function keyField(provider) {
  const group = textField(provider, 'apiKey', 'API Key', 'sk-…', 600)
  const input = group.querySelector('input')
  input.type = 'password'
  const reveal = button('顯示', 'btn btn-secondary btn-sm', () => {
    const hidden = input.type === 'password'
    input.type = hidden ? 'text' : 'password'
    reveal.textContent = hidden ? '隱藏' : '顯示'
  })
  reveal.setAttribute('aria-label', '顯示或隱藏 API Key')
  const row = el('div', 'input-group')
  row.append(input, reveal)
  group.append(row)
  return group
}

/** 模型照用途分組；每組寫明會出現在哪裡 @param {Provider} provider @param {boolean} readOnly */
function modelGroups(provider, readOnly) {
  const box = el('div', 'cloud-models')
  if (!provider.models.length) box.append(el('p', 'cloud-models-empty', '還沒有模型。按「掃描模型」從這家的清單挑，或直接輸入模型 ID。'))
  for (const [type, label] of Object.entries(MODEL_TYPES)) {
    const models = provider.models.filter((model) => model.type === type)
    if (!models.length) continue
    const group = el('section', 'cloud-model-group')
    const head = el('div', 'cloud-model-group-head')
    head.append(el('h4', 'cloud-model-group-title', `${label}（${models.length}）`), el('p', 'cloud-model-group-places', MODEL_PLACES[type]))
    group.append(head, ...models.map((model) => modelRow(provider, model, readOnly)))
    box.append(group)
  }
  return box
}

/** @param {Provider} provider @param {Model} model @param {boolean} readOnly */
function modelRow(provider, model, readOnly) {
  const row = el('div', 'cloud-model-row')
  const name = el('span', 'cloud-model-id', model.id)
  name.title = model.id
  row.append(name)
  if (readOnly) return row
  const type = /** @type {HTMLSelectElement} */ (el('select', 'select'))
  type.setAttribute('aria-label', `${model.id} 的用途`)
  for (const [key, label] of Object.entries(MODEL_TYPES)) if (key !== 'unknown' || model.type === 'unknown') type.add(new Option(label, key))
  type.value = model.type
  type.addEventListener('change', (event) => {
    // 重畫後這顆已不在畫面上，冒泡上去設定頁認不出來；改由清單自己通知
    event.stopPropagation()
    model.type = type.value
    repaint(provider)
    touch()
  })
  const remove = button('', 'cloud-model-remove', () => {
    provider.models = provider.models.filter((item) => item !== model)
    repaint(provider)
    touch()
  })
  remove.append(toolIcon('close'))
  remove.title = '移除'
  remove.setAttribute('aria-label', `移除 ${model.id}`)
  row.append(type, remove)
  return row
}

/** @param {Provider} provider */
function modelTools(provider) {
  const row = el('div', 'cloud-model-tools')
  const scan = button('掃描模型', 'btn btn-primary btn-sm', () => void scanModels(provider, scan))
  scan.dataset.action = 'scan'
  const input = /** @type {HTMLInputElement} */ (el('input', 'input'))
  Object.assign(input, { type: 'text', placeholder: '或輸入模型 ID', maxLength: 200, spellcheck: false, autocomplete: 'off' })
  input.setAttribute('aria-label', '要加入的模型 ID')
  // 還沒按加入的字不算修改
  for (const type of ['input', 'change']) input.addEventListener(type, (event) => event.stopPropagation())
  const add = () => {
    const id = input.value.trim()
    if (!id) return input.focus()
    addModels(provider, [{ id, type: classifyModel(id) }])
    focusIn(provider.id, '.cloud-model-tools input')
  }
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    add()
  })
  row.append(scan, input, button('加入', 'btn btn-secondary btn-sm', add))
  return row
}

/** @param {Provider} provider @param {Model[]} models */
function addModels(provider, models) {
  const have = new Set(provider.models.map((model) => model.id))
  const merged = [...provider.models, ...models.filter((model) => !have.has(model.id))]
  provider.models = merged.slice(0, MAX_MODELS)
  repaint(provider)
  touch()
  if (merged.length > MAX_MODELS) showToast(`一家最多 ${MAX_MODELS} 個模型，略過 ${merged.length - MAX_MODELS} 個`, 'error')
}

/** 就地二次確認，不跳視窗 @param {Provider} provider */
function dangerRow(provider) {
  const row = el('div', 'cloud-provider-actions')
  let timer = 0
  const remove = button('刪除供應商', 'btn btn-secondary btn-sm', () => {
    if (timer) {
      clearTimeout(timer)
      return removeProvider(provider)
    }
    remove.textContent = '再按一次確定刪除'
    remove.classList.add('is-armed')
    timer = window.setTimeout(() => {
      timer = 0
      remove.textContent = '刪除供應商'
      remove.classList.remove('is-armed')
    }, DELETE_ARM_MS)
  })
  row.append(remove)
  return row
}

// ===== 掃描 =====

/** @type {{ provider: Provider, models: Model[], picked: Set<string> } | null} */
let scan = null
const scanDialog = () => /** @type {HTMLDialogElement} */ (byId('chatScanDialog'))
const scanSearch = () => /** @type {HTMLInputElement} */ (byId('chatScanSearch'))

function bindScanDialog() {
  scanSearch().addEventListener('input', renderScan)
  byId('chatScanAllBtn').addEventListener('click', () => pickShown(true))
  byId('chatScanNoneBtn').addEventListener('click', () => pickShown(false))
  byId('chatScanCancelBtn').addEventListener('click', () => scanDialog().close())
  byId('chatScanApplyBtn').addEventListener('click', applyScan)
}

/** @param {Provider} provider @param {HTMLButtonElement} btn */
async function scanModels(provider, btn) {
  const problem = !provider.apiUrl ? '請先填 API URL' : !provider.apiKey && builtinOf(provider.apiUrl) ? '請先填 API Key' : cloudProvidersError()
  if (problem) return showToast(problem, 'error')
  btn.disabled = true
  btn.textContent = '掃描中…'
  try {
    // 掃描由 main 拿著存好的網址與金鑰出去打，所以先存；renderer 不能直接指定網址，那等於開一個代理
    await saveCloudProviders()
    const result = await electronAPI.chat.scanModels(provider.id)
    if (!draft.includes(provider)) return
    if (!result?.ok) return showToast(result?.error || '掃描失敗', 'error')
    scan = { provider, picked: new Set(), models: result.models.map((id) => ({ id, type: result.types?.[id] || classifyModel(id) })) }
    scanSearch().value = ''
    byId('chatScanDesc').textContent = `${provider.name || '這家供應商'}有 ${scan.models.length} 個模型，勾選要加入的。`
    renderScan()
    scanDialog().showModal()
  } catch (error) {
    showToast(cleanIpcError(error), 'error')
  } finally {
    btn.disabled = false
    btn.textContent = '掃描模型'
  }
}

const inList = (id) => scan.provider.models.some((model) => model.id === id)

function shownScan() {
  const words = scanSearch().value.toLowerCase().split(/\s+/).filter(Boolean)
  return scan.models.filter(({ id, type }) => words.every((word) => `${id} ${MODEL_TYPES[type]}`.toLowerCase().includes(word)))
}

function renderScan() {
  const rows = shownScan()
  byId('chatScanList').replaceChildren(...rows.map(({ id, type }) => {
    const row = el('label', 'chat-scan-item')
    const box = /** @type {HTMLInputElement} */ (el('input'))
    box.type = 'checkbox'
    box.disabled = inList(id)
    box.checked = box.disabled || scan.picked.has(id)
    box.addEventListener('change', () => {
      if (box.checked) scan.picked.add(id)
      else scan.picked.delete(id)
      paintScanCount(rows.length)
    })
    row.append(box, el('span', 'chat-scan-id', id), el('span', 'cloud-model-kind', box.disabled ? '已加入' : MODEL_TYPES[type]))
    return row
  }))
  paintScanCount(rows.length)
}

/** @param {number} shown */
function paintScanCount(shown) {
  byId('chatScanCount').textContent = `已勾選 ${scan.picked.size} 個，顯示 ${shown} / ${scan.models.length}`
}

/** 只動搜尋篩出來的 @param {boolean} on */
function pickShown(on) {
  for (const { id } of shownScan()) {
    if (on && !inList(id)) scan.picked.add(id)
    else scan.picked.delete(id)
  }
  renderScan()
}

function applyScan() {
  scanDialog().close()
  if (scan.picked.size && draft.includes(scan.provider)) addModels(scan.provider, scan.models.filter(({ id }) => scan.picked.has(id)))
}
