/** Axon 頁的兩條側欄：左邊是主對話、頻道、排程與設定，右邊是收藏。 */
import { axonModelRows } from './axon-models.js'
import { desk } from './bridge.js'
import { askConfirm, askInput, attempt, button, card, choose, el, empty, listRow, sheet, switchRow, toast, ago } from './ui.js'

const DAILY = 'daily'
const KINDS = { remind: '提醒', task: '自動做事' }

/** @param {{ left: HTMLElement, right: HTMLElement }} panels @param {{ state: () => any, current: () => string, busy: Set<string>, open: (id: string, key?: string) => void, reload: () => Promise<void> }} on */
export function createAxonSide({ left, right }, { state, current, busy, open, reload }) {
  const list = el('div', 'side-list scroll')
  const foot = el('div', 'side-foot')
  const saved = el('div', 'side-list scroll')
  foot.append(button({ icon: 'settings', label: 'Axon 設定', className: 'side-item', run: settings }))
  left.append(list, foot)
  right.append(el('h2', 'side-title', '收藏'), saved)
  const act = async (work) => { if (await attempt(work) !== undefined) await attempt(reload()) }
  const nameOf = (id) => (id === DAILY ? '主對話' : state()?.channels.find((row) => row.id === id)?.name || '已刪除的頻道')

  function thread(id, label, name) {
    const node = button({ icon: name, label, className: 'side-item', run: () => open(id) })
    node.setAttribute('aria-current', String(current() === id))
    if (busy.has(id)) node.append(el('span', 'pulse'))
    if (id === DAILY) return node
    const line = el('div', 'side-line')
    line.append(node, button({ icon: 'more', title: `${label} 的選項`, className: 'icon-btn', run: () => channelMenu(id, label) }))
    return line
  }
  function channelMenu(id, label) {
    const { categories } = state()
    choose(label, [
      { label: '改名字', icon: 'pencil', run: async () => { const name = await askInput('頻道名稱', { value: label }); if (name) await act(desk('axon:updateChannel', id, { name })) } },
      categories.length && { label: '搬到分類', icon: 'folder', run: () => choose('搬到哪個分類？', [{ id: '', name: '不分類' }, ...categories].map((row) => ({ label: row.name, run: () => void act(desk('axon:updateChannel', id, { categoryId: row.id })) }))) },
      { label: '刪除頻道', icon: 'trash', danger: true, run: async () => { if (await askConfirm(`刪除「${label}」？`, { desc: '裡面的對話會一起刪掉，不能復原。', confirmText: '刪除', danger: true })) await act(desk('axon:removeChannel', id)) } }
    ].filter(Boolean))
  }
  async function newChannel(categoryId = '') {
    const name = await askInput('新頻道', { desc: '給一件事一個自己的對話，才不會混在一起。', placeholder: '例如：論文、裝潢' })
    if (!name) return
    const made = await attempt(desk('axon:createChannel', { name, categoryId }))
    await attempt(reload())
    if (made?.id) open(made.id)
  }

  /** 排程面板開著時，查完要換上新的結果 */
  let drawSchedules = () => {}

  function render() {
    renderSaved()
    if (state()) drawSchedules()
    const now = state()
    if (!now) { list.replaceChildren(empty('還沒連上電腦', '連上後這裡會有你的頻道。')); return }
    const inside = (id) => now.channels.filter((row) => (row.categoryId || '') === id).map((row) => thread(row.id, row.name, 'hash'))
    const head = el('div', 'side-line')
    head.append(el('h3', 'section', '頻道'), button({ icon: 'plus', title: '新頻道', className: 'icon-btn', run: () => void newChannel() }))
    list.replaceChildren(
      thread(DAILY, '主對話', 'axon'),
      count(button({ icon: 'clock', label: '排程', className: 'side-item', run: schedules }), now.schedules.length),
      head, ...inside(''),
      ...now.categories.flatMap((row) => {
        const line = el('div', 'side-line')
        line.append(el('h3', 'section', row.name), button({ icon: 'plus', title: `在 ${row.name} 開頻道`, className: 'icon-btn', run: () => void newChannel(row.id) }))
        return [line, ...inside(row.id)]
      }),
      ...(now.channels.length ? [] : [el('p', 'side-note', '一件事開一個頻道，對話不會混在一起。')])
    )
  }
  const count = (node, number) => { if (number) node.append(el('span', 'side-count', String(number))); return node }

  function schedules() {
    const body = el('div', 'rows schedules')
    const panel = sheet({ title: '排程', body, tall: true })
    const tune = async (id, action) => { if (await attempt(desk('axon:tuneSchedule', id, action)) !== undefined) { await attempt(reload()); draw() } }
    const noteOf = (row) => [
      row.condition && `如果：${row.condition}`,
      `${KINDS[row.kind] || '排程'} · ${row.when} · ${row.paused ? '暫停中' : `下一次 ${row.next}`}`,
      row.checking ? '正在查…' : row.last && `上次：${row.last}`
    ].filter(Boolean).join('\n')
    drawSchedules = () => { if (body.isConnected) draw() }
    const draw = () => body.replaceChildren(...state().schedules.map((row) => listRow({
      label: row.text, note: noteOf(row), icon: row.kind === 'remind' ? 'bell' : 'clock',
      run: () => choose(row.text, [
        !row.checking && { label: row.condition ? '現在查一次' : '現在跑一次', icon: 'refresh', run: () => void tune(row.id, 'run') },
        { label: row.paused ? '繼續' : '暫停', icon: row.paused ? 'check' : 'stop', run: () => void tune(row.id, row.paused ? 'resume' : 'pause') },
        { label: `到「${nameOf(row.threadId)}」`, icon: 'bubbles', run: () => { panel.close(); open(row.threadId) } },
        { label: '取消排程', icon: 'trash', danger: true, run: async () => { if (await attempt(desk('axon:cancelSchedule', row.id)) !== undefined) { await attempt(reload()); draw() } } }
      ].filter(Boolean))
    })), ...(state().schedules.length ? [] : [empty('還沒有排程', '跟 Axon 說「每天早上看會不會下雨，會才提醒我帶傘」，它就會記在這裡。')]))
    draw()
  }

  /** 右邊那條：收藏 */
  function renderSaved() {
    const rows = [...(state()?.bookmarks || [])].sort((a, b) => b.createdAt - a.createdAt)
    saved.replaceChildren(...rows.map((row) => listRow({ label: row.preview || row.text, note: `${nameOf(row.threadId)} · ${ago(row.createdAt)}`, run: () => open(row.threadId, row.itemKey) })),
      ...(rows.length ? [] : [empty('還沒有收藏', '回答下面按「收藏」，就能從這裡找回來。')]))
  }

  function settings() {
    if (!state()) { toast('還沒連上電腦。', true); return }
    const body = el('div', 'stack')
    sheet({ title: 'Axon 設定', body, tall: true })
    const save = async (patch) => { await desk('axon:configure', patch); await reload() }
    const draw = () => {
      const { settings: set } = state()
      body.replaceChildren(
        el('h3', 'section', '模型'), card(...axonModelRows(state(), async () => { await attempt(reload()); draw() })),
        el('h3', 'section', '電腦上'), card(
          switchRow({ label: '操作電腦時螢幕發光', on: set.screenGlow, change: (on) => save({ screenGlow: on }) }),
          switchRow({ label: '提醒時用說的', note: '電腦會唸出來', on: set.remindVoice, change: (on) => save({ remindVoice: on }) })
        ),
        el('h3', 'section', '它會的'), card(listRow({ label: '它記得的事', icon: 'text', more: true, run: () => void memory() }), listRow({ label: '工具與技能', icon: 'sliders', more: true, run: () => void abilities() }))
      )
    }
    draw()
  }

  async function memory() {
    const data = await attempt(desk('axon:resources'))
    if (!data) return
    const area = /** @type {HTMLTextAreaElement} */ (el('textarea', 'big-text'))
    area.value = data.memory
    area.placeholder = '跟 Axon 說「記住…」，它會寫在這裡。'
    area.setAttribute('aria-label', '它記得的事')
    const save = button({ label: '存起來', className: 'btn btn-primary btn-wide', run: async () => { if (await attempt(desk('axon:saveMemory', area.value, data.memory)) !== undefined) { toast('存好了'); panel.close() } } })
    const panel = sheet({ title: '它記得的事', body: [area, save], tall: true })
  }

  async function abilities() {
    const data = await attempt(desk('axon:resources'))
    if (!data) return
    const flip = (key, rows, name) => async (on) => { await desk('axon:configure', { [key]: rows.filter((row) => (row.name === name ? !on : !row.on)).map((row) => row.name) }); rows.find((row) => row.name === name).on = on }
    const group = (title, key, rows) => {
      if (!rows.length) return []
      const box = el('div', 'rows is-card')
      box.append(...rows.map((row) => switchRow({ label: row.name, note: row.description || '', on: row.on, change: flip(key, rows, row.name) })))
      return [el('h3', 'section', title), box]
    }
    sheet({ title: '工具與技能', body: [...group('外接工具（MCP）', 'offMcp', data.mcp), ...group('技能', 'offSkills', data.skills)], tall: true })
  }

  return { render }
}
