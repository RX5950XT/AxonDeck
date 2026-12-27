/**
 * 設定頁「模型設定」裡的 Claude Code 區：所有對話模型都會出現在 Claude Code 的 `/model`，
 * 「轉接模型」只決定 Opus／Sonnet／Haiku 這三個內建名字各換成哪一顆（子代理與背景小工作會指名用它們）。
 */

import { initCustomSelects, syncCustomSelects } from './custom-select.js'

const api = window.electronAPI.ccswitch
const SLOTS = Object.freeze([['opus', 'claudeOpusSelect'], ['sonnet', 'claudeSonnetSelect'], ['haiku', 'claudeHaikuSelect']])

/** @type {{ active: string, selection: any, auto: string, providers: Array<{ id: string, name: string, models: string[] }> } | null} */
let source = null
let bound = false

const byId = (id) => document.getElementById(id)
/** 供應商代號不含斜線，第一個斜線後面整段都是模型 */
const refOf = (slot) => (slot ? `${slot.providerId}/${slot.model}` : '')
const slotOf = (ref) => (ref ? { providerId: ref.slice(0, ref.indexOf('/')), model: ref.slice(ref.indexOf('/') + 1) } : null)

/** 第一次綁事件，之後每次進設定頁或模型設定存檔後重讀 */
export async function refreshClaudeModels() {
  const card = byId('claudeModelsCard')
  if (!card) return
  if (!bound) {
    bound = true
    initCustomSelects(card)
    // 這區自己存檔；冒泡出去會讓設定頁以為供應商表單被改過
    card.addEventListener('change', (event) => { event.stopPropagation(); void save() })
    card.addEventListener('input', (event) => event.stopPropagation())
    document.addEventListener('settings-changed', () => void refreshClaudeModels())
  }
  await load(api.claudeSource(), '讀取 Claude Code 設定失敗')
}

/** @param {Promise<any>} request @param {string} fallback @param {string} [done] */
async function load(request, fallback, done = '') {
  const result = await request
  if (result?.ok) source = result.data
  byId('claudeModelsStatus').textContent = result?.ok ? done : result?.error?.message || fallback
  if (source) render()
}

function render() {
  const total = source.providers.reduce((sum, item) => sum + item.models.length, 0)
  byId('claudeModelsCount').textContent = total
    ? `打開「供應商」裡的模型轉接後，Claude Code 的 Opus、Sonnet、Haiku 會換成這裡選的模型；上面 ${total} 個聊天模型也都能用 /model 選。`
    : '還沒有可以用的模型：上面任一家填好 API Key、加入模型就會出現。'
  if (source.selection.lost) byId('claudeModelsStatus').textContent = '之前選的模型已經不在了，請重新選；選好之前 Claude Code 不會自動換成別家。'
  for (const [key, id] of SLOTS) fill(/** @type {HTMLSelectElement} */ (byId(id)), refOf(source.selection[key]))
  const context1m = /** @type {HTMLInputElement} */ (byId('claudeContext1mCheck'))
  context1m.checked = source.selection.context1m
  syncCustomSelects()
}

/** @param {HTMLSelectElement} select @param {string} value */
function fill(select, value) {
  const option = (ref, label, full) => {
    const node = document.createElement('option')
    node.value = ref
    node.textContent = label
    if (full) node.dataset.full = full
    return node
  }
  const groups = source.providers.map((item) => {
    const group = document.createElement('optgroup')
    group.label = item.name
    group.append(...item.models.map((model) => option(`${item.id}/${model}`, model, `${model} · ${item.name}`)))
    return group
  })
  select.replaceChildren(option('', source.selection.lost ? '請重新選' : source.auto ? `自動（${source.auto}）` : '自動'), ...groups)
  select.value = value
}

function save() {
  const next = Object.fromEntries(SLOTS.map(([key, id]) => [key, slotOf(/** @type {HTMLSelectElement} */ (byId(id)).value)]))
  const context1m = /** @type {HTMLInputElement} */ (byId('claudeContext1mCheck')).checked
  return load(api.saveClaudeModels({ ...next, context1m }), '儲存失敗',
    source?.active === 'models' ? '已儲存；開著的 Claude Code 要重開才生效' : '已儲存')
}
