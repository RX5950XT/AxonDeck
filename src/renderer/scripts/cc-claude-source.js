/**
 * 供應商抽屜的「Claude Code」區：只有一個「模型轉接」開關。
 * 開＝Claude Code 改用設定頁「模型設定」裡的模型；關＝用 Claude 官方訂閱（帳號在額度條的 Claude Code 卡片管）。
 */

import { openSettingsPage } from './app.js'

const api = window.electronAPI.ccswitch
const RESTART_NOTE = '開著的 Claude Code 要重開才生效'
const HINTS = Object.freeze({
  official: '關著時用 Claude 官方訂閱；帳號在額度條的「Claude Code」切換。',
  models: '在 Claude Code 打 /model 就能換成上面任何一個模型。AxonDeck 要開著，關掉後 Claude Code 會連不上。',
  lost: '之前選的模型已經不在「模型設定」裡，Claude Code 會連不上。按「管理模型」重新選轉接模型。',
  external: 'settings.json 目前指向其他工具設的位址，打開就換成模型轉接。'
})

/** 頁面共用的小工具，由 ccswitch-page.js 傳進來 @type {any} */
let ui = null
/** @type {{ active: 'official' | 'models' | 'external', gatewayRunning: boolean, selection: any, providers: Array<{ id: string, name: string, models: string[] }> } | null} */
let source = null

const byId = (id) => document.getElementById(id)
const relaySwitch = () => /** @type {HTMLInputElement} */ (byId('ccRelaySwitch'))
const testBtn = () => /** @type {HTMLButtonElement} */ (byId('ccModelsTestBtn'))

export function bindClaudeSource(tools) {
  ui = tools
  relaySwitch().addEventListener('change', () => void activate(relaySwitch().checked ? 'models' : 'official'))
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
  const { active, providers } = source
  paintChip()
  byId('ccRelayCard').classList.toggle('is-active', active === 'models')
  byId('ccModelsMeta').textContent = providers.map((item) => `${item.name} ${item.models.length}`).join('、')
    || '還沒有可以用的模型，按「管理模型」加入'
  byId('ccRelayHint').textContent = HINTS[active === 'models' && source.selection.lost ? 'lost' : active]
  byId('ccOfficialBtn').classList.toggle('hidden', active !== 'external')
  relaySwitch().checked = active === 'models'
  // 沒有模型時不能開，但開著的要關得掉
  relaySwitch().disabled = !providers.length && active !== 'models'
  testBtn().disabled = !providers.length
}

/** 額度條上那顆「供應商」按鈕：Claude Code 目前用哪邊、閘道有沒有在跑 */
function paintChip() {
  const names = { official: '官方訂閱', models: '模型轉接', external: '其他工具設定' }
  byId('quotaProviderName').textContent = names[source.active]
  const dot = byId('quotaGatewayDot')
  dot.className = `agy-dot ${source.gatewayRunning ? 'is-running' : 'is-stopped'}`
  dot.title = source.gatewayRunning ? '本機閘道執行中' : ''
}

/** @param {'official' | 'models'} name */
async function activate(name) {
  relaySwitch().disabled = true
  try {
    source = await ui.call(api.activateClaude(name), '切換失敗')
    ui.showStatus(`${name === 'models' ? '模型轉接已開啟' : '已改用官方訂閱'}；${RESTART_NOTE}`)
  } catch {
    // call() 已經顯示訊息；下面重畫會把開關撥回原位
  }
  render()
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
