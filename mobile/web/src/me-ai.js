/** 第三頁的「AI 設定」：跟電腦同一組分類，上半是模型，下半是各家 CLI 的工具。 */
import { axonBrainName, axonModelRows } from './axon-models.js'
import { defaultBrain, setDefaultBrain } from './brain-defaults.js'
import { brainName, pickBrain } from './brain-sheet.js'
import { desk } from './bridge.js'
import { brainOf } from './commands.js'
import { agentIcon, agentName, store } from './desk.js'
import { providersPage } from './me-providers.js'
import { toolPages } from './me-tools.js'
import { pickModel, pickModels } from './model-sheet.js'
import { attempt, button, card, el, empty, listRow, sheet, switchRow, toast } from './ui.js'

const SLOTS = [['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']]
/** 清單右邊放不下整串，只留 `廠商/` 後面 */
const short = (model) => model.split('/').pop()
const SOURCES = { official: '官方帳號', models: '我的供應商', external: '別的工具設定的' }

/** @param {HTMLElement} box @param {(title: string, fill: (box: HTMLElement) => any) => void} enter @returns {Promise<() => void>} 回到這頁時叫 */
export async function aiPage(box, enter) {
  const rows = {
    axon: () => enter('Axon', axonPage), start: () => enter('開新對話的模型', startPage), claude: () => enter('Claude Code 接哪裡', claudePage),
    opencode: () => enter('OpenCode', openCodePage), providers: () => enter('供應商', providersPage)
  }
  const values = { axon: '', claude: '', providers: '', start: '' }
  const draw = () => box.replaceChildren(
    el('h3', 'section', '模型'), card(
      listRow({ label: 'Axon', icon: 'axon', value: values.axon, more: true, run: rows.axon }),
      listRow({ label: '開新對話', icon: 'terminal', value: values.start, more: true, run: rows.start }),
      listRow({ label: 'Claude Code 接哪裡', icon: 'claude', value: values.claude, more: true, run: rows.claude }),
      listRow({ label: 'OpenCode', icon: 'opencode', more: true, run: rows.opencode }),
      listRow({ label: '供應商', icon: 'cloud', value: values.providers, more: true, run: rows.providers })
    ),
    el('h3', 'section', '各家 CLI'), card(...toolPages(enter))
  )
  const load = async () => {
    const set = START.filter((agent) => defaultBrain(agent).model).length
    values.start = set ? `${set} 家有指定` : '自動'
    draw()
    const [axon, source, providers] = await Promise.all([desk('axon:state'), desk('ccswitch:claudeSource'), desk('remote:providers')])
    Object.assign(values, { axon: axonBrainName(axon), claude: SOURCES[source.active] || '', providers: `${providers.length} 家` })
    draw()
  }
  await load()
  return () => void attempt(load())
}

async function axonPage(box) {
  const draw = async () => box.replaceChildren(card(...axonModelRows(await desk('axon:state'), draw)))
  await draw()
}

/* ── 開新對話用哪個 ── */

const START = ['claude', 'codex', 'agy', 'grok']

async function startPage(box) {
  const mine = START.filter((agent) => store.catalog?.presets.some((row) => row.key === agent))
  const models = new Map(await Promise.all(mine.map(async (agent) => /** @type {const} */ ([agent, await brainOf(agent) || []]))))
  const draw = () => box.replaceChildren(card(...mine.map((agent) => listRow({
    label: agentName(agent), icon: agentIcon(agent), value: brainName(models.get(agent), defaultBrain(agent)), more: true,
    run: () => pickBrain({ title: agentName(agent), models: models.get(agent), ...defaultBrain(agent), auto: '自動', done: (picked) => { setDefaultBrain(agent, picked); draw() } })
  }))), el('p', 'side-note', '從手機開新對話時先選好這個，開的時候還是能換。'))
  draw()
}

/* ── Claude Code 接哪裡 ── */

async function claudePage(box) {
  const draw = (data) => {
    const flat = data.providers.flatMap((row) => row.models.map((model) => ({ value: `${row.id} ${model}`, id: model, group: row.name })))
    const { selection } = data
    const save = async (patch) => { const next = await attempt(desk('ccswitch:saveClaudeModels', { opus: selection.opus, sonnet: selection.sonnet, haiku: selection.haiku, context1m: selection.context1m, ...patch })); if (next) draw(next) }
    const use = async (source) => {
      if (source === data.active) return
      const next = await attempt(desk('ccswitch:activateClaude', source))
      if (next) { draw(next); toast('換好了，新開的工作階段生效') }
    }
    const pick = (slot, label) => pickModel(`${label} 換成`, flat, selection[slot] ? `${selection[slot].providerId} ${selection[slot].model}` : '', (value) => {
      const at = value.indexOf(' ')
      void save({ [slot]: value ? { providerId: value.slice(0, at), model: value.slice(at + 1) } : null })
    }, { none: '自動' })
    const own = data.active === 'models' ? [
      el('h3', 'section', '選這個名字時，實際用哪個'),
      card(...SLOTS.map(([slot, label]) => listRow({ label, value: selection[slot] ? short(selection[slot].model) : ['自動', short(data.auto)].filter(Boolean).join(' · '), more: true, run: () => pick(slot, label) })),
        switchRow({ label: '長記憶（100 萬）', note: '模型支援才打開', on: selection.context1m, change: (on) => save({ context1m: on }) })),
      button({ label: '試試看通不通', className: 'btn btn-wide', run: test })
    ] : []
    box.replaceChildren(card(
      listRow({ label: '官方帳號', note: '用登入的 Claude 訂閱', on: data.active === 'official', run: () => use('official') }),
      listRow({ label: '我的供應商', note: '模型自己挑，費用算在那家', on: data.active === 'models', run: () => use('models') }),
      data.active === 'external' && listRow({ label: '別的工具設定的', note: '選上面任一個就會換掉它', on: true })
    ), ...own)
  }
  draw(await desk('ccswitch:claudeSource'))
}
async function test(event) {
  const node = /** @type {HTMLButtonElement} */ (event.currentTarget)
  node.disabled = true
  const rows = await attempt(desk('ccswitch:testClaudeModels'))
  node.disabled = false
  if (rows) sheet({ title: '測試結果', body: card(...rows.map((row) => listRow({ label: row.model || row.name || '模型', note: row.ok ? '' : row.message || row.error || '', value: row.ok ? '可以用' : '不通' }))) })
}

/* ── OpenCode ── */

async function openCodePage(box) {
  const change = async (work) => { const next = await attempt(work); if (next) draw(next.providers ? next : await desk('ccswitch:openCodeConfig', false)) }
  const draw = (data) => {
    const open = data.providers.filter((row) => row.enabled)
    const shown = open.flatMap((row) => row.models.filter((model) => model.visible).map((model) => ({ value: `${row.id}/${model.id}`, id: model.name, group: row.name })))
    const name = shown.find((row) => row.value === data.model)?.id || data.model || '自動'
    if (!data.providers.length) { box.replaceChildren(empty('還沒有供應商', '到電腦的「AI 設定 › OpenCode」加一家。')); return }
    box.replaceChildren(
      card(listRow({ label: '預設模型', value: name, more: true, run: () => pickModel('OpenCode 預設模型', shown, data.model, (value) => void change(desk('ccswitch:setOpenCodeModel', value)), { none: '自動' }) })),
      el('h3', 'section', '供應商'),
      card(...data.providers.map((row) => {
        const line = el('div', 'row-pair')
        const picked = row.models.filter((model) => model.visible).map((model) => model.id)
        line.append(listRow({ label: row.name, note: `列出 ${picked.length}／${row.models.length} 個模型`, run: () => pickModels(row.name, row.models.map((model) => ({ value: model.id, label: model.name, group: '' })), picked,
          (ids) => void change(desk('remote:openCodeModels', row.id, row.models.map((model) => ({ id: model.id, visible: ids.includes(model.id) }))))) }))
        const flip = switchRow({ label: row.name, on: row.enabled, change: (on) => change(desk('ccswitch:setOpenCodeProviderEnabled', row.id, on)) })
        flip.querySelector('.row-words').remove()
        line.append(flip)
        return line
      })),
      ...(data.catalogError ? [el('p', 'side-note', data.catalogError)] : [])
    )
  }
  draw(await desk('ccswitch:openCodeConfig', true))
}
