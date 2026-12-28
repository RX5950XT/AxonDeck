/** 第二頁：Axon 助手。對話的畫法直接用電腦版 `axon-view.js`，側欄放主對話、頻道、收藏、排程、設定。 */
import { createImages } from '@desk/axon-images.js'
import { askNodes, baseName, buildItem, paintBookmarkButton, replaceItem } from '@desk/axon-view.js'
import { createAxonSide } from './axon-side.js'
import { bytesOf, desk, link, native, on } from './bridge.js'
import { createComposer } from './composer.js'
import { createDrawer } from './drawer.js'
import { downloadPath, saveToPhone, shrink, upload } from './transfer.js'
import { attempt, button, choose, el, empty, openViewer, skeleton, toast } from './ui.js'

const DAILY = 'daily'
const LAST = 'axon.lastThread'
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i
const EXAMPLES = ['電腦上哪些工作階段做完了？各用一句話說', '把手機最近的通知整理成重點', '每天早上 8:00 整理今天的科技新聞']

export function createAxonPage(page, { topbar }) {
  const box = el('div', 'axon-scroll scroll')
  const list = el('div', 'axon-messages')
  const askBox = el('div', 'axon-ask')
  const working = el('p', 'axon-working', '想一想')
  const panel = el('aside', 'side')
  /** @type {any} */
  let state = null
  let current = localStorage.getItem(LAST) || DAILY
  let shown = new Map()
  let dirty = new Set()
  let asks = []
  let before = 0
  let token = 0
  let queue = null
  let frame = 0
  let pinned = true
  let loading = false
  const busy = new Set()

  const bar = topbar(page, { menu: () => drawer.open() })
  const composer = createComposer({ placeholder: '交代一件事…', send, stop: () => void attempt(desk('axon:stop', current)) })
  const view = el('div', 'view')
  askBox.hidden = true
  box.append(list)
  view.append(box, askBox, composer.node)
  page.append(view)
  const drawer = createDrawer(page, panel, { onOpen: () => side.render() })
  const side = createAxonSide(panel, { state: () => state, current: () => current, busy, close: () => drawer.close(), open: (id, key) => void openThread(id, key), reload: load })

  const ctx = {
    images: createImages(async (name) => { const row = await desk('axon:image', current, name); return { ...row, bytes: bytesOf(row.bytes) } }),
    busy: () => busy.has(current),
    writing: (key) => busy.has(current) && [...shown.keys()].at(-1) === key,
    onImage: openViewer,
    onFile: (path, dir) => { if (dir) toast(`在電腦上：${path}`); else void openFile(path) },
    onCopy: (text) => { native('copy', text); toast('已複製') },
    onBookmark: async (key, text, node) => {
      const result = await attempt(desk('axon:toggleBookmark', { threadId: current, itemKey: key, text }))
      if (!result) return
      if (result.bookmarks) state.bookmarks = result.bookmarks
      paintBookmarkButton(node, Boolean(result.bookmarked))
    },
    isBookmarked: (key) => Boolean(state?.bookmarks.some((row) => row.threadId === current && row.itemKey === key)),
    onAsk: (text) => void attempt(send({ text, files: [] }))
  }

  /** Axon 交出來的檔案：圖直接看，其他存進手機 */
  async function openFile(path) {
    toast(`正在拿「${baseName(path)}」`)
    const file = await attempt(downloadPath(path))
    if (!file) return
    const type = /\.svg$/i.test(path) ? 'image/svg+xml' : `image/${path.split('.').pop().toLowerCase().replace('jpg', 'jpeg')}`
    const keep = async () => { const name = await attempt(saveToPhone(file)); if (name) toast(`「${name}」存到手機的「下載」了`) }
    if (!IMAGE.test(path)) { await keep(); return }
    choose(file.name, [{ label: '看圖', icon: 'image', run: () => openViewer(URL.createObjectURL(new Blob([file.blob], { type }))) }, { label: '存到手機', icon: 'download', run: () => void keep() }])
  }

  /* ── 對話 ── */

  const toBottom = () => { pinned = true; box.scrollTop = box.scrollHeight }
  box.addEventListener('scroll', () => {
    pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 90
    if (box.scrollTop < 260 && before && !loading) void earlier()
  }, { passive: true })
  new ResizeObserver(() => { if (pinned) toBottom() }).observe(list)
  new ResizeObserver(() => { if (pinned) toBottom() }).observe(box)

  function drop(key) { shown.get(key)?.node?.remove(); shown.delete(key); dirty.delete(key) }
  function merge(items) {
    for (const incoming of items) {
      if (incoming.replaces) drop(incoming.replaces)
      const row = shown.get(incoming.key)
      if (!row && shown.size) dirty.add([...shown.keys()].at(-1))
      shown.set(incoming.key, { node: row?.node || null, item: { ...row?.item, ...incoming } })
      dirty.add(incoming.key)
    }
    frame ||= requestAnimationFrame(draw)
  }
  const drawable = (item) => item.type && (item.type !== 'tool' || item.name)
  function draw() {
    frame = 0
    if (shown.size) list.querySelector(':scope > .empty, :scope > .skeleton')?.remove()
    for (const key of dirty) {
      const row = shown.get(key)
      if (!row || !drawable(row.item)) continue
      if (row.node) row.node = replaceItem(row.node, row.item, ctx)
      else { row.node = buildItem(row.item, ctx); list.append(row.node) }
    }
    dirty.clear()
    drawWorking()
    if (pinned) toBottom()
  }
  function drawWorking() {
    const items = [...shown.values()].map((row) => row.item)
    const quiet = busy.has(current) && !asks.some((ask) => ask.threadId === current) && items.at(-1)?.type !== 'text' && !items.some((item) => item.state === 'running')
    if (quiet) list.append(working)
    else working.remove()
    composer.setBusy(busy.has(current))
  }
  function drawEmpty() {
    const node = empty('有事就說', '它會操作電腦上的 AxonDeck，也能看這支手機。')
    for (const text of EXAMPLES) node.append(button({ label: text, className: 'btn example', run: () => void attempt(send({ text, files: [] })) }))
    list.replaceChildren(node)
  }

  async function openThread(id, jumpTo = '') {
    drawer.close()
    const mine = ++token
    current = id
    localStorage.setItem(LAST, id)
    queue = []
    before = 0
    shown = new Map()
    dirty = new Set()
    ctx.images.clear()
    list.replaceChildren(skeleton(4))
    composer.use(`axon:${id}`)
    paintBar()
    drawAsk()
    native('watching', page.hidden ? '' : id)
    try {
      const row = await desk('axon:open', id)
      if (mine !== token) return
      before = row.before
      if (row.busy) busy.add(id)
      else busy.delete(id)
      asks = [...asks.filter((ask) => ask.threadId !== id), ...row.asks.map((ask) => ({ ...ask, threadId: id }))]
      if (row.items.length) { merge(row.items); draw() } else drawEmpty()
      const missed = queue
      queue = null
      missed.forEach(onEvent)
      drawAsk()
      toBottom()
      if (jumpTo) await reveal(jumpTo)
    } catch (error) {
      if (mine !== token) return
      queue = null
      if (error.code === 'OFFLINE') return
      toast(error.message, true)
      if (id !== DAILY) void openThread(DAILY)
    }
  }
  async function earlier() {
    loading = true
    const mine = token
    const row = await attempt(desk('axon:open', current, before))
    loading = false
    if (!row || mine !== token) return false
    before = row.before
    const height = box.scrollHeight
    const rows = row.items.filter(drawable).map((item) => [item.key, { item, node: buildItem(item, ctx) }])
    list.prepend(...rows.map(([, value]) => value.node))
    shown = new Map([...rows, ...shown])
    box.scrollTop += box.scrollHeight - height
    return rows.length > 0
  }
  /** 收藏的那則可能在很前面，一直往前翻到有 */
  async function reveal(key) {
    while (!shown.get(key)?.node && before) if (!await earlier()) break
    const node = shown.get(key)?.node
    if (!node) { toast('這則訊息已經不在了。', true); return }
    pinned = false
    node.scrollIntoView({ block: 'center' })
    node.classList.add('is-flash')
    setTimeout(() => node.classList.remove('is-flash'), 1600)
  }

  /* ── 問你 ── */

  function drawAsk() {
    const ask = asks.find((row) => row.threadId === current)
    askBox.hidden = !ask
    if (askBox.dataset.askId === (ask?.id || '')) return
    askBox.dataset.askId = ask?.id || ''
    askBox.replaceChildren(...(ask ? askNodes(ask, (value) => void answer(value)) : []))
    composer.setPlaceholder(ask?.kind === 'question' ? '打字回答，或按上面的選項' : '交代一件事…')
  }
  async function answer(value) {
    const ask = asks.find((row) => row.threadId === current)
    asks = asks.filter((row) => row !== ask)
    drawAsk()
    await attempt(desk('axon:answer', ask.id, value))
  }

  /* ── 事件 ── */

  function onEvent(event) {
    if (event.type === 'schedules') { if (state) state.schedules = event.rows; side.render(); return }
    if (event.type === 'ask') asks = [...asks.filter((ask) => ask.id !== event.ask.id), { ...event.ask, threadId: event.id }]
    if (event.type === 'answered') asks = asks.filter((ask) => ask.id !== event.askId)
    if (event.type === 'items' && !event.voice) busy.add(event.id)
    if (event.type === 'settled') { busy.delete(event.id); asks = asks.filter((ask) => ask.threadId !== event.id) }
    if (event.id !== current) return
    if (queue) { queue.push(event); return }
    if (event.type === 'items') merge(event.items)
    if (event.type === 'dropped') drop(event.key)
    if (event.type === 'settled') {
      event.unsent.forEach(({ key }) => drop(key))
      const back = event.unsent.filter((row) => !row.toOverlay).map((row) => row.text).filter(Boolean).join('\n')
      if (back) composer.putBack(back)
      const last = [...shown.values()].findLast((row) => row.item.type === 'text')
      if (last) merge([{ key: last.item.key }])
    }
    drawAsk()
    drawWorking()
  }
  on('axon:event', onEvent)

  async function send({ text, files }) {
    const ask = asks.find((row) => row.threadId === current)
    if (ask?.kind === 'question' && text && !files.length) { await answer(text); return }
    const images = await Promise.all(files.filter((row) => row.url).map((row) => shrink(row.file)))
    const paths = []
    for (const row of files.filter((item) => !item.url)) { toast(`正在傳「${row.name}」`); paths.push(await upload(row.file)) }
    pinned = true
    await desk('axon:send', { id: current, text, files: paths, images, quotes: [] })
  }

  /* ── 載入 ── */

  const nameOf = (id) => (id === DAILY ? 'Axon' : state?.channels.find((row) => row.id === id)?.name || 'Axon')
  function paintBar() {
    const model = state?.models.find((row) => row.value === state.settings.model)
    bar.set({ title: nameOf(current), note: model ? model.id.split('/').pop() : '', actions: [button({ icon: 'sliders', title: 'Axon 設定', className: 'icon-btn', run: () => side.settings() })] })
  }
  async function load() {
    const next = await desk('axon:state')
    state = next
    busy.clear()
    next.busy.forEach((id) => busy.add(id))
    paintBar()
    side.render()
  }
  async function connect() {
    try {
      await load()
      if (current !== DAILY && !state.channels.some((row) => row.id === current)) current = DAILY
      await openThread(current)
    } catch (error) { console.warn(error) }
  }
  on('native:state', ({ state: next }) => { if (next === 'ready') void connect() })
  on('remote:changed', ({ what }) => { if (['axon', 'providers'].includes(what) && link.state === 'ready') void load().catch(() => {}) })
  paintBar()
  drawEmpty()

  return {
    open: (id) => void openThread(id),
    share({ files, text }) { if (files.length) composer.attach(files); if (text) composer.putBack(text) },
    show() { native('watching', current) },
    hide() { native('watching', '') }
  }
}
