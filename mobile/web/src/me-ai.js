/** 第三頁的「AI」：供應商、Claude Code 用哪家、外接工具、技能、規則檔。 */
import { desk } from './bridge.js'
import { pickModel } from './model-sheet.js'
import { askConfirm, attempt, button, choose, el, empty, field, listRow, sheet, switchRow, toast } from './ui.js'

const TYPES = { chat: '對話', image: '畫圖', asr: '聽寫', tts: '唸出來', video: '影片', unknown: '其他' }
const SLOTS = [['opus', 'Opus 這格'], ['sonnet', 'Sonnet 這格'], ['haiku', 'Haiku 這格']]
const card = (...rows) => { const box = el('div', 'rows is-card'); box.append(...rows); return box }

/** @param {{ enter: (title: string, fill: (box: HTMLElement) => any) => void }} on */
export function aiGroups({ enter }) {
  return [el('h3', 'section', 'AI'), card(
    listRow({ label: '供應商', note: '模型從哪裡來', icon: 'cloud', more: true, run: () => enter('供應商', providers) }),
    listRow({ label: 'Claude Code 用哪家', icon: 'claude', more: true, run: () => enter('Claude Code 用哪家', claudeSource) }),
    listRow({ label: '外接工具（MCP）', icon: 'proxy', more: true, run: () => enter('外接工具', (box) => perHome(box, 'ccswitch:mcpHomes', mcp)) }),
    listRow({ label: '技能', icon: 'sparkles', more: true, run: () => enter('技能', (box) => perHome(box, 'ccswitch:skillHomes', skills)) }),
    listRow({ label: '規則檔', note: 'CLAUDE.md、AGENTS.md', icon: 'text', more: true, run: () => enter('規則檔', (box) => perHome(box, 'ccswitch:skillHomes', memory)) })
  )]
}

/* ── 供應商 ── */

async function providers(box) {
  const draw = (rows) => box.replaceChildren(
    card(...rows.map((row) => listRow({
      label: row.name, note: row.locked ? '由電腦管理' : row.apiUrl, value: row.locked || row.hasKey ? `${row.models.length} 個模型` : '沒有金鑰', more: !row.locked,
      ...(row.locked ? {} : { run: () => edit(row, draw) })
    }))),
    button({ icon: 'plus', label: '加供應商', className: 'btn btn-wide', run: () => edit(null, draw) })
  )
  draw(await desk('remote:providers'))
}

function edit(row, draw) {
  const name = field({ label: '名稱', value: row?.name || '', placeholder: '例如 OpenRouter' })
  const url = field({ label: '網址', value: row?.apiUrl || '', placeholder: 'https://…/v1', type: 'url' })
  const key = field({ label: '金鑰', type: 'password', placeholder: row?.hasKey ? '已經有了，要換才填' : 'sk-…', note: '加密送到電腦存起來，手機上不留。' })
  let models = row?.models || []
  const list = el('div', 'rows is-card')
  const paint = () => {
    list.replaceChildren(...models.map((model) => listRow({ label: model.id, value: TYPES[model.type] || model.type, run: () => choose(model.id, [
      ...Object.entries(TYPES).map(([type, label]) => ({ label, on: type === model.type, run: () => { models = models.map((item) => (item === model ? { ...item, type } : item)); paint() } })),
      { label: '拿掉', icon: 'trash', danger: true, run: () => { models = models.filter((item) => item !== model); paint() } }
    ]) })))
    if (!models.length) list.append(el('p', 'card-note', '還沒有模型。先存好，再按「抓模型清單」。'))
  }
  paint()
  const add = button({ icon: 'plus', label: '自己打模型名稱', className: 'btn', run: () => { const more = field({ label: '模型名稱', hideLabel: true, placeholder: '模型名稱' }); const ok = button({ label: '加入', className: 'btn btn-primary btn-wide', run: () => { const id = more.input.value.trim(); if (id && !models.some((item) => item.id === id)) models = [...models, { id, type: 'chat' }]; paint(); small.close() } }); const small = sheet({ title: '加模型', body: [more.node, ok] }) } })
  const scan = button({ icon: 'search', label: '抓模型清單', className: 'btn', run: async () => {
    scan.disabled = true
    const found = await attempt(desk('chat:scanModels', row.id))
    scan.disabled = false
    const rows = (found?.models || found || []).map((item) => (typeof item === 'string' ? { id: item, type: 'chat' } : item)).filter((item) => item.id)
    if (!rows.length) { if (found) toast('沒有抓到模型。', true); return }
    pickModel('要加哪一個？', rows.map((item) => ({ value: item.id, id: item.id, group: TYPES[item.type] || '其他' })), '', (id) => { if (!models.some((item) => item.id === id)) models = [...models, { id, type: rows.find((item) => item.id === id).type || 'chat' }]; paint() })
  } })
  const tools = el('div', 'btn-row')
  tools.append(...(row?.hasKey ? [scan] : []), add)
  const save = button({ label: '存起來', className: 'btn btn-primary btn-wide', run: async () => {
    const saved = await attempt(desk('remote:saveProvider', { ...(row ? { id: row.id } : {}), name: name.input.value, apiUrl: url.input.value, models, ...(key.input.value ? { apiKey: key.input.value } : {}) }))
    if (!saved) return
    key.input.value = ''
    panel.close()
    draw(saved)
    toast('存好了')
  } })
  const remove = row ? [button({ label: '刪除這個供應商', className: 'btn btn-danger btn-wide', run: async () => {
    if (!await askConfirm(`刪除「${row.name}」？`, { desc: '金鑰會一起刪掉，用到它的功能要重選模型。', confirmText: '刪除', danger: true })) return
    const left = await attempt(desk('remote:removeProvider', row.id))
    if (left) { panel.close(); draw(left) }
  } })] : []
  const panel = sheet({ title: row?.name || '加供應商', tall: true, body: [name.node, url.node, key.node, el('h3', 'section', '模型'), list, tools, save, ...remove] })
}

/* ── Claude Code 用哪家 ── */

async function claudeSource(box) {
  const draw = (data) => {
    const flat = data.providers.flatMap((row) => row.models.map((model) => ({ value: `${row.id} ${model}`, id: model, group: row.name })))
    const { selection } = data
    const save = async (patch) => { const next = await attempt(desk('ccswitch:saveClaudeModels', { opus: selection.opus, sonnet: selection.sonnet, haiku: selection.haiku, context1m: selection.context1m, ...patch })); if (next) draw(next) }
    const use = async (source) => {
      if (source === data.active) return
      const next = await attempt(desk('ccswitch:activateClaude', source))
      if (next) { draw(next); toast('換好了，新開的工作階段生效') }
    }
    box.replaceChildren(
      card(listRow({ label: '官方帳號', note: '用登入的 Claude 訂閱', on: data.active === 'official', run: () => use('official') }), listRow({ label: '我的供應商', note: '用下面選的模型，費用算在那家', on: data.active === 'models', run: () => use('models') })),
      el('h3', 'section', '用供應商時，每一格對到誰'),
      card(...SLOTS.map(([slot, label]) => listRow({ label, value: selection[slot]?.model || '自動', more: true, run: () => pickModel(label, flat, selection[slot] ? `${selection[slot].providerId} ${selection[slot].model}` : '', (value) => { const at = value.indexOf(' '); void save({ [slot]: value ? { providerId: value.slice(0, at), model: value.slice(at + 1) } : null }) }, { none: '自動' }) })),
        switchRow({ label: '長記憶（100 萬）', note: '模型支援才打開', on: selection.context1m, change: (on) => save({ context1m: on }) })),
      button({ label: '試試看通不通', className: 'btn btn-wide', run: async (event) => {
        const node = /** @type {HTMLButtonElement} */ (event.currentTarget)
        node.disabled = true
        const rows = await attempt(desk('ccswitch:testClaudeModels'))
        node.disabled = false
        if (rows) sheet({ title: '測試結果', body: card(...rows.map((row) => listRow({ label: row.model || row.name || '模型', note: row.ok ? '' : row.message || row.error || '', value: row.ok ? '可以用' : '不通' }))) })
      } })
    )
  }
  draw(await desk('ccswitch:claudeSource'))
}

/* ── 每個 CLI 各一份的 ── */

async function perHome(box, method, fill) {
  const homes = await desk(method)
  const tabs = el('div', 'tabs is-scroll')
  const body = el('div', 'stack')
  const open = (home) => {
    for (const node of tabs.children) node.setAttribute('aria-selected', String(node.dataset.key === home.id))
    void attempt(fill(body, home))
  }
  for (const home of homes) {
    const node = button({ label: home.label, className: 'tab', run: () => open(home) })
    node.dataset.key = home.id
    tabs.append(node)
  }
  box.replaceChildren(tabs, body)
  open(homes[0])
}

async function mcp(box, home) {
  const { servers } = await desk('ccswitch:listMcp', home.id)
  box.replaceChildren(servers.length ? card(...servers.map((row) => switchRow({ label: row.id, note: row.spec?.url || [row.spec?.command, ...(row.spec?.args || [])].join(' ').slice(0, 120), on: row.enabled, change: (on) => desk('ccswitch:toggleMcp', home.id, row.id, on) }))) : empty('沒有外接工具', `${home.label} 還沒接任何 MCP。`))
}
async function skills(box, home) {
  const { skills: rows } = await desk('ccswitch:listSkills', home.id)
  box.replaceChildren(rows.length ? card(...rows.map((row) => switchRow({ label: row.name, note: row.description, on: row.enabled, change: (on) => desk('ccswitch:setSkillEnabled', home.id, row.id, on) }))) : empty('沒有技能', `${home.label} 的技能資料夾是空的。`))
}
async function memory(box, home) {
  const rows = await desk('ccswitch:memoryFiles', home.id)
  box.replaceChildren(card(...rows.map((row) => listRow({ label: row.file, note: row.exists ? row.path : '還沒有，存了就會建立', icon: 'file', more: true, run: () => void write(home, row) }))))
}
async function write(home, { file }) {
  const data = await attempt(desk('ccswitch:readMemory', home.id, file))
  if (data === undefined) return
  const area = /** @type {HTMLTextAreaElement} */ (el('textarea', 'big-text is-code'))
  area.value = typeof data === 'string' ? data : data?.content ?? ''
  area.spellcheck = false
  area.setAttribute('aria-label', file)
  const save = button({ label: '存起來', className: 'btn btn-primary btn-wide', run: async () => { if (await attempt(desk('ccswitch:writeMemory', home.id, file, area.value)) !== undefined) { toast('存好了'); panel.close() } } })
  const panel = sheet({ title: file, body: [area, save], tall: true })
}
