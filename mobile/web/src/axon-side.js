/** Axon 頁的側欄：主對話、頻道、收藏、排程、設定。 */
import { desk } from './bridge.js'
import { askConfirm, askInput, attempt, button, choose, el, empty, listRow, sheet, switchRow, toast, ago } from './ui.js'
import { pickModel } from './model-sheet.js'

const DAILY = 'daily'
const KINDS = { remind: '提醒', task: '自動做事' }
const THINKING = [['off', '不想，直接答'], ['low', '想一下'], ['high', '想久一點']]

/** @param {HTMLElement} panel @param {{ state: () => any, current: () => string, busy: Set<string>, close: () => void, open: (id: string, key?: string) => void, reload: () => Promise<void> }} on */
export function createAxonSide(panel, { state, current, busy, close, open, reload }) {
  const list = el('div', 'side-list scroll')
  panel.append(list)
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

  function render() {
    const now = state()
    if (!now) { list.replaceChildren(empty('還沒連上電腦', '連上後這裡會有你的頻道。')); return }
    const inside = (id) => now.channels.filter((row) => (row.categoryId || '') === id).map((row) => thread(row.id, row.name, 'hash'))
    const head = el('div', 'side-line')
    head.append(el('h3', 'section', '頻道'), button({ icon: 'plus', title: '新頻道', className: 'icon-btn', run: () => void newChannel() }))
    list.replaceChildren(
      thread(DAILY, '主對話', 'axon'),
      count(button({ icon: 'clock', label: '排程', className: 'side-item', run: schedules }), now.schedules.length),
      count(button({ icon: 'bookmark', label: '收藏', className: 'side-item', run: bookmarks }), now.bookmarks.length),
      button({ icon: 'settings', label: 'Axon 設定', className: 'side-item', run: settings }),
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
    const body = el('div', 'rows')
    const panel = sheet({ title: '排程', body, tall: true })
    const draw = () => body.replaceChildren(...state().schedules.map((row) => listRow({
      label: row.text, note: `${KINDS[row.kind] || '排程'} · ${row.when} · 下一次 ${row.next}`, icon: row.kind === 'remind' ? 'bell' : 'clock',
      run: () => choose(row.text, [
        { label: `到「${nameOf(row.threadId)}」`, icon: 'bubbles', run: () => { panel.close(); open(row.threadId) } },
        { label: '取消排程', icon: 'trash', danger: true, run: async () => { if (await attempt(desk('axon:cancelSchedule', row.id)) !== undefined) { await attempt(reload()); draw() } } }
      ])
    })), ...(state().schedules.length ? [] : [empty('還沒有排程', '跟 Axon 說「每天早上 8 點整理新聞」，它就會記在這裡。')]))
    draw()
  }

  function bookmarks() {
    const body = el('div', 'rows')
    const panel = sheet({ title: '收藏', body, tall: true })
    const rows = [...state().bookmarks].sort((a, b) => b.createdAt - a.createdAt)
    body.append(...rows.map((row) => listRow({ label: row.preview || row.text, note: `${nameOf(row.threadId)} · ${ago(row.createdAt)}`, icon: 'bookmark-filled', run: () => { panel.close(); open(row.threadId, row.itemKey) } })))
    if (!rows.length) body.append(empty('還沒有收藏', '回答下面按「收藏」，就能從這裡找回來。'))
  }

  function settings() {
    const now = state()
    if (!now) { toast('還沒連上電腦。', true); return }
    const body = el('div', 'stack')
    sheet({ title: 'Axon 設定', body, tall: true })
    const save = async (patch) => { const next = await desk('axon:configure', patch); await reload(); return next }
    const nameOfModel = (list, value) => list.find((row) => row.value === value)?.id || '還沒選'
    const draw = () => {
      const { settings: set, models, imageModels } = state()
      const main = el('div', 'rows is-card')
      main.append(
        listRow({ label: '對話模型', value: nameOfModel(models, set.model).split('/').pop(), more: true, run: () => pickModel('對話模型', models, set.model, async (value) => { await attempt(save({ model: value })); draw() }) }),
        listRow({ label: '想多久', value: THINKING.find(([key]) => key === set.thinking)?.[1] || '', more: true, run: () => choose('想多久', THINKING.map(([key, label]) => ({ label, on: key === set.thinking, run: async () => { await attempt(save({ thinking: key })); draw() } }))) }),
        listRow({ label: '畫圖模型', value: nameOfModel(imageModels, set.imageModel).split('/').pop(), more: true, run: () => pickModel('畫圖模型', imageModels, set.imageModel, async (value) => { await attempt(save({ imageModel: value })); draw() }) })
      )
      const pc = el('div', 'rows is-card')
      pc.append(
        switchRow({ label: '操作電腦時螢幕發光', on: set.screenGlow, change: (on) => save({ screenGlow: on }) }),
        switchRow({ label: '提醒時用說的', note: '電腦會唸出來', on: set.remindVoice, change: (on) => save({ remindVoice: on }) })
      )
      const more = el('div', 'rows is-card')
      more.append(listRow({ label: '它記得的事', icon: 'text', more: true, run: () => void memory() }), listRow({ label: '工具與技能', icon: 'sliders', more: true, run: () => void abilities() }))
      body.replaceChildren(main, pc, more)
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

  return { render, settings }
}
