/** AI 設定 › 供應商：模型從哪裡來。模型一律從供應商的清單勾選，不用打字。 */
import { desk } from './bridge.js'
import { pickModels } from './model-sheet.js'
import { askConfirm, attempt, button, card, choose, el, field, listRow, sheet, toast } from './ui.js'

const TYPES = { chat: '對話', image: '畫圖', asr: '聽寫', tts: '唸出來', video: '影片', realtime: '即時語音', unknown: '其他' }

export async function providersPage(box) {
  const draw = (rows) => box.replaceChildren(
    card(...rows.map((row) => listRow({
      label: row.name, note: row.locked ? '由電腦管理' : row.apiUrl, value: row.locked || row.hasKey ? `${row.models.length} 個模型` : '沒有金鑰', more: !row.locked,
      ...(row.locked ? {} : { run: () => edit(row, draw) })
    }))),
    button({ icon: 'plus', label: '加供應商', className: 'btn btn-wide', run: () => edit(null, draw) })
  )
  draw(await desk('remote:providers'))
}

function edit(first, draw) {
  let row = first
  let models = row?.models || []
  const name = field({ label: '名稱', value: row?.name || '', placeholder: '例如 OpenRouter' })
  const url = field({ label: '網址', value: row?.apiUrl || '', placeholder: 'https://…/v1', type: 'url' })
  const key = field({ label: '金鑰', type: 'password', placeholder: row?.hasKey ? '已經有了，要換才填' : 'sk-…', note: '加密送到電腦存起來，手機上不留。' })
  const list = el('div', 'rows is-card')

  /** 存到電腦；剛加的那家存完才有代號，才能去問它有哪些模型 */
  async function store() {
    const had = new Set((await attempt(desk('remote:providers')))?.map((item) => item.id))
    const saved = await attempt(desk('remote:saveProvider', { ...(row ? { id: row.id } : {}), name: name.input.value, apiUrl: url.input.value, models, ...(key.input.value ? { apiKey: key.input.value } : {}) }))
    if (!saved) return false
    key.input.value = ''
    row = saved.find((item) => (row ? item.id === row.id : !had.has(item.id))) || row
    draw(saved)
    return Boolean(row)
  }
  const paint = () => {
    list.replaceChildren(...models.map((model) => listRow({ label: model.id, value: TYPES[model.type] || model.type, run: () => choose(model.id, [
      ...Object.entries(TYPES).map(([type, label]) => ({ label, on: type === model.type, run: () => { models = models.map((item) => (item === model ? { ...item, type } : item)); paint() } })),
      { label: '拿掉', icon: 'trash', danger: true, run: () => { models = models.filter((item) => item !== model); paint() } }
    ]) })), listRow({ label: '從清單挑模型', icon: 'plus', run: scan }))
  }
  async function scan() {
    toast('正在問有哪些模型')
    if (!await store()) return
    const found = await attempt(desk('chat:scanModels', row.id))
    if (!found) return
    const rows = (found.models || found).map((item) => (typeof item === 'string' ? { id: item, type: 'chat' } : item)).filter((item) => item.id)
    if (!rows.length) { toast('這家沒有列出模型。', true); return }
    // 已經選的可能不在它列的清單裡，照樣留著
    const all = [...models.filter((model) => !rows.some((item) => item.id === model.id)), ...rows]
    // 同一家列很多時再照廠商分（OpenRouter 的 `廠商/模型`）
    const makerOf = (id) => (id.includes('/') ? id.split('/')[0] : '')
    pickModels('用哪些模型？', all.map((item) => ({ value: item.id, label: item.id, note: item.type === 'chat' ? '' : TYPES[item.type] || '', group: makerOf(item.id) || TYPES[item.type] || '其他' })), models.map((item) => item.id), (ids) => {
      models = ids.map((id) => models.find((item) => item.id === id) || { id, type: all.find((item) => item.id === id).type || 'chat' })
      paint()
    })
  }
  paint()
  const save = button({ label: '存起來', className: 'btn btn-primary btn-wide', run: async () => { if (await store()) { panel.close(); toast('存好了') } } })
  const remove = first ? [button({ label: '刪除這個供應商', className: 'btn btn-danger btn-wide', run: async () => {
    if (!await askConfirm(`刪除「${first.name}」？`, { desc: '金鑰會一起刪掉，用到它的功能要重選模型。', confirmText: '刪除', danger: true })) return
    const left = await attempt(desk('remote:removeProvider', first.id))
    if (left) { panel.close(); draw(left) }
  } })] : []
  const panel = sheet({ title: first?.name || '加供應商', tall: true, body: [name.node, url.node, key.node, el('h3', 'section', '模型'), list, save, ...remove] })
}
