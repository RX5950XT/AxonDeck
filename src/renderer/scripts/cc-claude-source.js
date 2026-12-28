/**
 * 「模型管理」分頁的 Claude Code 區：「模型轉接」開關，以及 Opus／Sonnet／Haiku 三個內建名字各換成哪一顆。
 * 開＝Claude Code 改用設定頁「模型設定」裡的模型；關＝用 Claude 官方訂閱（帳號在額度條的 Claude Code 卡片管）。
 * 所有對話模型都會出現在 Claude Code 的 `/model`；三格只管子代理與背景小工作會指名用的那三個名字。
 */

import { openSettingsPage } from './app.js'
import { syncCustomSelects } from './custom-select.js'

const api = window.electronAPI.ccswitch
const RESTART_NOTE = '開著的 Claude Code 要重開才生效'
const SLOTS = Object.freeze([['opus', 'claudeOpusSelect'], ['sonnet', 'claudeSonnetSelect'], ['haiku', 'claudeHaikuSelect']])
const HINTS = Object.freeze({
  official: '關著時用 Claude 官方訂閱；帳號在額度條的「Claude Code」切換。',
  models: '在 Claude Code 打 /model 能換成任何一個轉接的模型。AxonDeck 要開著，關掉後 Claude Code 會連不上。',
  external: 'settings.json 目前指向其他工具設的位址，打開就換成模型轉接。'
})
const LOST_HINT = '之前選的模型已經不在了，請重新選；選好之前不會自動換成別家。'

/** 頁面共用的小工具，由 ccswitch-page.js 傳進來 @type {any} */
let ui = null
/** @type {{ active: 'official' | 'models' | 'external', gatewayRunning: boolean, selection: any, auto: string, providers: Array<{ id: string, name: string, models: string[] }> } | null} */
let source = null

const byId = (id) => document.getElementById(id)
const relaySwitch = () => /** @type {HTMLInputElement} */ (byId('ccRelaySwitch'))
const context1m = () => /** @type {HTMLInputElement} */ (byId('claudeContext1mCheck'))
const testBtn = () => /** @type {HTMLButtonElement} */ (byId('ccModelsTestBtn'))
const slotSelect = (id) => /** @type {HTMLSelectElement} */ (byId(id))
/** 供應商代號不含斜線，第一個斜線後面整段都是模型 */
const refOf = (slot) => (slot ? `${slot.providerId}/${slot.model}` : '')
const slotOf = (ref) => (ref ? { providerId: ref.slice(0, ref.indexOf('/')), model: ref.slice(ref.indexOf('/') + 1) } : null)

export function bindClaudeSource(tools) {
  ui = tools
  relaySwitch().addEventListener('change', () => void activate(relaySwitch().checked ? 'models' : 'official'))
  for (const [, id] of SLOTS) byId(id).addEventListener('change', () => void saveSlots())
  context1m().addEventListener('change', () => void saveSlots())
  testBtn().addEventListener('click', () => void testModels())
  byId('ccModelsManageBtn').addEventListener('click', () => openSettingsPage('cloud'))
  byId('ccOfficialBtn').addEventListener('click', () => void activate('official'))
}

export async function reloadClaudeSource() {
  try {
    source = await ui.call(api.claudeSource(), '讀取 Claude Code 設定失敗')
  } finally {
    render()
  }
}

function render() {
  // 設定檔讀不到：開關撥回去、留著能再按，原因寫在卡片上（共用的錯誤列會被下面 OpenCode 區清掉）
  if (!source) {
    byId('ccRelayHint').textContent = '讀不到 Claude Code 的設定（~/.claude/settings.json），請確認檔案內容沒有寫壞。'
    relaySwitch().checked = false
    relaySwitch().disabled = false
    return
  }
  const { active, providers, selection } = source
  byId('ccModelsMeta').textContent = providers.map((item) => `${item.name} ${item.models.length}`).join('、')
    || '還沒有可以用的模型，按「模型設定」加入'
  byId('ccRelayHint').textContent = selection.lost ? LOST_HINT : HINTS[active]
  byId('ccRelayHint').classList.toggle('is-warn', Boolean(selection.lost))
  byId('ccOfficialBtn').classList.toggle('hidden', active !== 'external')
  relaySwitch().checked = active === 'models'
  // 沒有模型時不能開，但開著的要關得掉
  relaySwitch().disabled = !providers.length && active !== 'models'
  testBtn().disabled = !providers.length
  for (const [key, id] of SLOTS) fillSlot(slotSelect(id), refOf(selection[key]))
  context1m().checked = selection.context1m
  syncCustomSelects()
}

/** @param {HTMLSelectElement} select @param {string} value */
function fillSlot(select, value) {
  const option = (ref, label, full = '') => {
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

/** 送出後照回來的那份重畫；失敗時 call() 已經顯示訊息，重畫會把控制項撥回原位 */
async function apply(request, fallback, note) {
  try {
    source = await ui.call(request, fallback)
    ui.showStatus(note)
  } catch {
    // 見上
  }
  render()
}

/** @param {'official' | 'models'} name */
function activate(name) {
  relaySwitch().disabled = true
  return apply(api.activateClaude(name), '切換失敗', `${name === 'models' ? '模型轉接已開啟' : '已改用官方訂閱'}；${RESTART_NOTE}`)
}

function saveSlots() {
  const slots = Object.fromEntries(SLOTS.map(([key, id]) => [key, slotOf(slotSelect(id).value)]))
  return apply(api.saveClaudeModels({ ...slots, context1m: context1m().checked }), '儲存失敗',
    source?.active === 'models' ? `已儲存；${RESTART_NOTE}` : '已儲存')
}

async function testModels() {
  testBtn().disabled = true
  testBtn().textContent = '測試中…'
  ui.showStatus('')
  try {
    const results = await ui.call(api.testClaudeModels(), '測試失敗')
    byId('ccModelsResult').replaceChildren(...results.map((item) => {
      const row = ui.el('li', item.ok ? 'is-ok' : 'is-bad')
      row.append(ui.el('span', 'cc-test-model', item.model),
        ui.el('span', 'cc-test-state', item.ok ? `正常 · ${(item.ms / 1000).toFixed(1)} 秒` : item.error || '失敗'))
      return row
    }))
  } catch {
    // call() 已經顯示訊息
  } finally {
    testBtn().disabled = false
    testBtn().textContent = '測試'
  }
}
