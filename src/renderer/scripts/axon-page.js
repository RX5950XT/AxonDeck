/**
 * Axon 頁：交代一件事，看它一步一步做完。
 * 做事的程式在 main 那邊（`src/main/axon/`），離開這一頁照樣繼續做；這裡只管畫面。
 */
import '../styles/axon.css'
import { electronAPI, openInFilesPage, openSettingsPage, showToast } from './app.js'
import { askConfirm } from './app-dialog.js'
import { initBookmarks } from './axon-bookmarks.js'
import { viewFile } from './axon-files.js'
import { createImages } from './axon-images.js'
import { initModelPicker } from './axon-model-picker.js'
import { initQuotes } from './axon-quotes.js'
import { initSchedules } from './axon-schedules.js'
import { initAxonSettings } from './axon-settings.js'
import { createSide } from './axon-side.js'
import { initAxonVoice } from './axon-voice-audio.js'
import { askNodes, baseName, buildItem, el, paintBookmarkButton, replaceItem } from './axon-view.js'
import { openImageViewer } from './image-viewer.js'
import { registerRetireGuard } from './page-windows.js'
import { initResizer } from './pane-resize.js'
import { toolIcon } from './ws-tool-icons.js'

const $ = (id) => document.getElementById(id)
const api = electronAPI.axon
const DAILY = 'daily'
const LAST_KEY = 'axonThread'
const NEAR_BOTTOM = 90
const MAX_EDGE = 1600
const JPEG_QUALITY = 0.86
const INPUT_MAX_RATIO = 0.4
const MAX_JUMP_PAGES = 10
const IDEAS = ['查一下今天的科技新聞，挑五則講重點', '看一下我剛剛在用的視窗，跟我說那個錯誤怎麼解', '幫我把下載資料夾裡的檔案列出來，說說哪些可以刪']

let state = null
let current = ''
/** 主區目前顯示：對話 / 排程頁 / 設定頁 @type {'chat' | 'schedules' | 'settings'} */
let viewMode = 'chat'
let before = 0
/** 正在載入對話時先收著的事件 @type {any[] | null} */
let queue = null
let openToken = 0
/** 還沒回答的問題，每段對話可能同時有好幾題（平行的子代理各問各的） @type {any[]} */
let asks = []
let sending = false
/** @type {Map<string, { item: any, node: HTMLElement | null }>} */
const shown = new Map()
const dirty = new Set()
let frame = 0
const busy = new Set()
const asking = new Set()
/** 每段對話打到一半的字、附件與引用追問 @type {Map<string, { text: string, files: any[], quotes: string[] }>} */
const drafts = new Map()
/** @type {Array<{ path: string, url: string, name: string }>} */
let attached = []
/** 還在縮圖、讀路徑的附件 @type {Set<Promise<void>>} */
const preparing = new Set()
let side = null
let settings = null
let schedules = null
let modelPicker = null
let quotes = null
let bookmarks = null
let voice = null

async function call(promise) {
  const result = await promise
  if (!result.ok) throw new Error(result.error?.message || '操作失敗')
  return result.data
}

/** 做一件會改清單的事；失敗就說原因，畫面回到實際的樣子 */
async function change(promise) {
  try {
    applyState(await call(promise))
    return true
  } catch (error) {
    showToast(error.message, 'error')
    return false
  }
}

/* ── 對話內容 ── */

const messages = () => $('axonMessages')
const context = {
  images: createImages((name) => call(api.image(current, name))),
  busy: () => busy.has(current),
  /** 這一則還在寫：在忙，而且後面還沒有別的東西 */
  writing: (key) => busy.has(current) && lastKey() === key,
  onImage: (url) => openImageViewer({ items: [{ path: url, name: '圖片' }], mediaUrl: async () => ({ ok: true, data: { url } }) }),
  onFile: (file, dir) => viewFile(fullPath(file), dir),
  onCopy: async (text, button) => {
    await navigator.clipboard.writeText(text)
    button.textContent = '已複製'
    setTimeout(() => { button.textContent = '複製' }, 1500)
  },
  isBookmarked: (key) => Boolean(bookmarks?.isBookmarked(current, key)),
  onBookmark: (key, text, button) => void toggleBookmark(key, text, button),
  /** 圖上的按鈕：把話放進輸入框，送不送由使用者決定 */
  onAsk: (text) => {
    const input = $('axonInput')
    input.value = [input.value.trimEnd(), text].filter(Boolean).join('\n')
    afterInput()
    input.focus()
  }
}

/** 模型常用相對路徑，要接上這段對話的資料夾 */
function fullPath(file) {
  if (/^(?:[a-z]:[\\/]|[\\/])/i.test(file)) return file
  if (/^~[\\/]/.test(file)) return state.home + file.slice(1)
  const dir = currentDir()
  return `${dir}${dir.includes('\\') ? '\\' : '/'}${file}`
}

const currentChannel = () => state?.channels.find((row) => row.id === current) || null
const currentDir = () => currentChannel()?.dir || state.mainDir
const atBottom = () => { const box = messages(); return box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM }
/** 人在最底下：內容變高就跟著捲（圖、算式、圖表都會晚一點才畫好）。自己往上捲、點開細節就不跟 */
let pinned = true
let lastTop = 0
const toBottom = () => { pinned = true; messages().scrollTop = messages().scrollHeight }
const grown = new ResizeObserver(() => { if (pinned) toBottom() })

function onScroll() {
  const { scrollTop } = messages()
  if (atBottom()) pinned = true
  else if (scrollTop < lastTop) pinned = false
  lastTop = scrollTop
  if (scrollTop < 200) void loadEarlier()
}

/** 最後一則；排隊中的插話不算 */
const lastKey = () => [...shown].findLast(([, { item }]) => !item.waiting)?.[0]
/** 只有結果、還不知道是什麼工具的先不畫 */
const drawable = (item) => item.type !== 'tool' || item.name

function mergeItems(items) {
  for (const incoming of items) {
    if (incoming.replaces) dropItem(incoming.replaces)
    const row = shown.get(incoming.key)
    if (!row && shown.size) dirty.add(lastKey())
    shown.set(incoming.key, { node: row?.node || null, item: { ...row?.item, ...incoming } })
    dirty.add(incoming.key)
  }
  frame ||= requestAnimationFrame(draw)
}

function dropItem(key) {
  shown.get(key)?.node?.remove()
  shown.delete(key)
  dirty.delete(key)
}

function draw() {
  frame = 0
  if (shown.size) messages().querySelector('.chat-empty')?.remove()
  for (const key of dirty) {
    const row = shown.get(key)
    if (!row || !drawable(row.item)) continue
    if (row.node) row.node = replaceItem(row.node, row.item, context)
    else {
      row.node = buildItem(row.item, context)
      messages().append(row.node)
    }
    grown.observe(row.node)
  }
  dirty.clear()
  renderWorking()
  if (pinned) toBottom()
}

/** 最底下那行「做事中」：模型在想、還沒有任何字的時候也看得出它活著 */
function renderWorking() {
  const old = messages().querySelector('.axon-working')
  const items = [...shown.values()].map((row) => row.item)
  const quiet = busy.has(current) && !asking.has(current) && items.at(-1)?.type !== 'text' && !items.some((item) => item.state === 'running')
  if (!quiet) { old?.remove(); return }
  messages().append(old || el('p', 'axon-working', '想一想'))
}

function renderEmpty() {
  const box = el('div', 'chat-empty')
  const channel = currentChannel()
  box.append(el('p', 'chat-empty-title', channel ? `# ${channel.name}` : '今天要做什麼？'))
  const list = el('div', 'axon-ideas')
  if (!channel) {
    for (const idea of IDEAS) {
      const button = el('button', '', idea)
      button.type = 'button'
      button.addEventListener('click', () => { $('axonInput').value = idea; afterInput(); $('axonInput').focus() })
      list.append(button)
    }
  } else list.append(el('p', '', '這個頻道有獨立的持續對話與資料夾，直接交代事情即可。'))
  box.append(list)
  messages().replaceChildren(box)
}

function resetMessages() {
  shown.clear()
  dirty.clear()
  before = 0
  context.images.clear()
  quotes?.hidePopup()
  messages().replaceChildren()
}

async function openThread(id) {
  if (!await setView('chat')) return
  stashDraft()
  const token = ++openToken
  current = id
  queue = []
  localStorage.setItem(LAST_KEY, id)
  resetMessages()
  renderAsk()
  restoreDraft()
  renderAll()
  void api.viewing(id)
  try {
    const page = await call(api.open(id))
    if (token !== openToken) return
    before = page.before
    if (page.busy) busy.add(id)
    else busy.delete(id)
    if (page.items.length) mergeItems(page.items)
    else renderEmpty()
    asks = [...asks.filter((ask) => ask.threadId !== id), ...page.asks.map((ask) => ({ ...ask, threadId: id }))]
    renderAsk()
    const missed = queue
    queue = null
    missed.forEach(onEvent)
    draw()
    toBottom()
  } catch (error) {
    if (token !== openToken) return
    queue = null
    showToast(error.message, 'error')
    if (id !== DAILY) void openThread(DAILY)
  }
  renderAll()
}

let loadingEarlier = false
async function loadEarlier() {
  if (!before || loadingEarlier) return false
  loadingEarlier = true
  const token = openToken
  try {
    const page = await call(api.open(current, before))
    if (token !== openToken) return false
    before = page.before
    const box = messages()
    const { scrollHeight: height, scrollTop: top } = box
    const later = [...shown]
    shown.clear()
    const nodes = page.items.filter((item) => drawable(item) && !later.some(([key]) => key === item.key)).map((item) => {
      const node = buildItem(item, context)
      shown.set(item.key, { item, node })
      return node
    })
    for (const [key, row] of later) shown.set(key, row)
    box.prepend(...nodes)
    box.scrollTop = top + box.scrollHeight - height
    return true
  } catch (error) {
    showToast(error.message, 'error')
    return false
  } finally {
    loadingEarlier = false
  }
}

/* ── 收藏 ── */

function syncBookmarkButtons() {
  for (const btn of messages().querySelectorAll('[data-bookmark-key]')) {
    paintBookmarkButton(btn, bookmarks.isBookmarked(current, btn.dataset.bookmarkKey))
  }
}

function renderBookmarks() {
  if (!bookmarks || !state) return
  bookmarks.render(state.bookmarks || [], current, (threadId) => {
    if (threadId === DAILY) return { label: '主對話', exists: true }
    const ch = state.channels.find((row) => row.id === threadId)
    return ch ? { label: `# ${ch.name}`, exists: true } : { label: '已刪除的頻道', exists: false }
  })
  syncBookmarkButtons()
}

async function toggleBookmark(itemKey, text, button) {
  try {
    const res = await call(api.toggleBookmark({ threadId: current, itemKey, text }))
    state.bookmarks = res.bookmarks
    renderBookmarks()
    if (button) paintBookmarkButton(button, res.bookmarked)
    showToast(res.bookmarked ? '已加入收藏' : '已取消收藏')
  } catch (error) {
    showToast(error.message, 'error')
  }
}

async function removeBookmark(id) {
  try {
    const res = await call(api.removeBookmark(id))
    state.bookmarks = res.bookmarks
    renderBookmarks()
  } catch (error) {
    showToast(error.message, 'error')
  }
}

async function jumpToBookmark(row) {
  if (!await setView('chat')) return
  if (row.threadId !== current) {
    await openThread(row.threadId)
  }
  let target = shown.get(row.itemKey)?.node || messages().querySelector(`[data-key="${CSS.escape(row.itemKey)}"]`)
  let tries = 0
  while (!target && before && tries < MAX_JUMP_PAGES) {
    tries += 1
    if (!await loadEarlier()) break
    target = shown.get(row.itemKey)?.node || messages().querySelector(`[data-key="${CSS.escape(row.itemKey)}"]`)
  }
  if (!target) {
    showToast('這則回應已整理進較早紀錄，可以直接在右側欄查看或複製')
    return
  }
  pinned = false
  target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  target.classList.remove('is-flash')
  void target.offsetWidth
  target.classList.add('is-flash')
  setTimeout(() => target.classList.remove('is-flash'), 1600)
}

/* ── 問你 ── */

const firstAsk = () => asks.find((ask) => ask.threadId === current)

/** 一次只放一題，答完換下一題；同一題不重畫，免得按到一半按鈕被換掉 */
function renderAsk() {
  const box = $('axonAsk')
  const ask = firstAsk()
  box.hidden = !ask
  if (box.dataset.askId !== (ask?.id || '')) {
    box.dataset.askId = ask?.id || ''
    box.replaceChildren(...(ask ? askNodes(ask, (value) => void reply(value)) : []))
  }
  $('axonInput').placeholder = ask?.kind === 'question' ? '打字回答，或按上面的選項' : '交代一件事…（可拖檔案、貼圖片、反白文字追問）'
  if (!ask) return
  const left = asks.filter((row) => row.threadId === current).length - 1
  const more = box.querySelector('.axon-ask-more')
  more.hidden = !left
  more.textContent = `後面還有 ${left} 題`
}

async function reply(value) {
  const { id } = firstAsk()
  asks = asks.filter((ask) => ask.id !== id)
  renderAsk()
  try { await call(api.answer(id, value)) } catch (error) { showToast(error.message, 'error') }
}

/* ── 事件 ── */

function onEvent(event) {
  if (event.type === 'reveal') { void openThread(event.id); return }
  if (event.type === 'memory') { settings.onMemory(event.text); return }
  if (event.type === 'wake') { state.wake = event.wake; settings.onWake?.(event.wake); return }
  if (event.type === 'gaze') { state.gaze = event.gaze; settings.onGaze?.(event.gaze); return }
  if (event.type === 'schedules') { state.schedules = event.rows; schedules.render(event.rows); return }
  if (event.type === 'ask') {
    asking.add(event.id)
    asks = [...asks.filter((ask) => ask.id !== event.ask.id), { ...event.ask, threadId: event.id }]
  }
  if (event.type === 'answered') {
    asks = asks.filter((ask) => ask.id !== event.askId)
    if (!asks.some((ask) => ask.threadId === event.id)) asking.delete(event.id)
  }
  const started = event.type === 'items' && !event.voice && !busy.has(event.id)
  if (started) busy.add(event.id)
  if (event.type === 'settled') {
    busy.delete(event.id)
    asking.delete(event.id)
    asks = asks.filter((ask) => ask.threadId !== event.id)
  }
  if (event.id === current) {
    if (queue) { queue.push(event); return }
    if (event.type === 'items') mergeItems(event.items)
    if (event.type === 'dropped') dropItem(event.key)
    if (event.type === 'settled') onSettled()
    renderAsk()
    renderWorking()
  }
  if (event.type === 'settled') giveBack(event.id, event.unsent)
  if (started || event.type !== 'items') renderSide()
  renderSend()
}

/** 停在一半的圖要收尾 */
function onSettled() {
  const last = [...shown.values()].findLast((row) => row.item.type === 'text')
  if (last) mergeItems([{ key: last.item.key }])
}

/** 按了停止時還排著隊的話：連引用、圖和檔案一起放回輸入框 */
function giveBack(id, unsent) {
  if (id === current) unsent.forEach(({ key }) => dropItem(key))
  // 懸浮視窗送的由它自己收回去
  const mine = unsent.filter((row) => !row.toOverlay)
  if (!mine.length) return
  putBack(id, {
    text: mine.map((row) => row.text).filter((part) => part.trim()).join('\n'),
    quotes: mine.flatMap((row) => row.quotes || []),
    files: mine.flatMap((row) => [
      ...row.files.map((file) => ({ path: file, url: '', name: baseName(file) })),
      ...row.images.map((url) => ({ path: '', url, name: '圖片' }))
    ])
  })
}

/** 放回那個頻道的輸入框，接在已經寫的東西前面，不蓋掉 */
function putBack(id, back) {
  const here = id === current
  const now = here ? { text: $('axonInput').value, files: attached, quotes: quotes.get() } : drafts.get(id) || { text: '', files: [], quotes: [] }
  const text = [back.text, now.text].filter((part) => part.trim()).join('\n')
  const files = [...back.files, ...now.files]
  const quoteList = [...back.quotes, ...now.quotes]
  if (here) setComposer(text, files, quoteList)
  else drafts.set(id, { text, files, quotes: quoteList })
}

/* ── 輸入框 ── */

const hasContent = () => Boolean($('axonInput').value.trim() || attached.length || quotes?.hasQuotes())

function renderSend() {
  const button = $('axonSend')
  const running = busy.has(current)
  const stop = running && !hasContent()
  button.textContent = stop ? '停止' : running ? '插話' : '送出'
  button.classList.toggle('btn-primary', !stop)
  button.classList.toggle('btn-secondary', stop)
  button.disabled = sending || (!stop && (!hasContent() || !state?.models.length))
}

function afterInput() {
  const input = $('axonInput')
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight, Math.round(window.innerHeight * INPUT_MAX_RATIO))}px`
  renderSend()
}

function stashDraft() {
  if (!current) return
  const text = $('axonInput').value
  const savedQuotes = quotes ? quotes.get() : []
  if (text.trim() || attached.length || savedQuotes.length) drafts.set(current, { text, files: attached, quotes: savedQuotes })
  else drafts.delete(current)
}

function restoreDraft() {
  const saved = drafts.get(current)
  drafts.delete(current)
  setComposer(saved?.text || '', saved?.files || [], saved?.quotes || [])
}

function setComposer(text, files, quoteList = []) {
  $('axonInput').value = text
  attached = files
  quotes?.set(quoteList)
  renderAttached()
  afterInput()
}

function renderAttached() {
  const box = $('axonAttachments')
  box.hidden = !attached.length
  box.replaceChildren(...attached.map((file) => {
    const chip = el('span', file.url ? 'chat-attachment' : 'axon-chip')
    if (file.url) {
      const img = el('img')
      img.src = file.url
      img.alt = file.name
      chip.append(img)
    } else chip.append(el('span', '', file.name))
    const remove = el('button', file.url ? 'chat-attachment-remove' : 'axon-chip-remove', '×')
    remove.type = 'button'
    remove.setAttribute('aria-label', `拿掉 ${file.name}`)
    remove.addEventListener('click', () => { attached = attached.filter((row) => row !== file); renderAttached(); renderSend() })
    chip.append(remove)
    return chip
  }))
}

/** 圖片縮到長邊 1600 再給模型；不是圖片（或打不開）就只給路徑 */
async function shrink(file) {
  if (!/^image\/(?:png|jpeg|webp|gif|bmp)$/.test(file.type)) return ''
  const bitmap = await createImageBitmap(file).catch(() => null)
  if (!bitmap) return ''
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bitmap.width * scale))
  canvas.height = Math.max(1, Math.round(bitmap.height * scale))
  const pen = canvas.getContext('2d')
  pen.fillStyle = '#ffffff'
  pen.fillRect(0, 0, canvas.width, canvas.height)
  pen.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  return canvas.toDataURL('image/jpeg', JPEG_QUALITY)
}

function attach(files) {
  const job = addFiles(files).finally(() => preparing.delete(job))
  preparing.add(job)
  return job
}

async function addFiles(files) {
  const id = current
  const rows = await Promise.all([...files].map(async (file) => ({ path: electronAPI.getPathForFile(file), url: await shrink(file), name: file.name || '貼上的圖片' })))
  const usable = rows.filter((row) => row.path || row.url)
  if (usable.length < rows.length) showToast('有些檔案讀不到，先存到電腦裡再拖進來', 'error')
  // 處理到一半換了頻道：放回原本那個頻道的草稿
  if (id !== current) { putBack(id, { text: '', files: usable, quotes: [] }); return }
  attached = [...attached, ...usable.filter((row) => !row.path || !attached.some((old) => old.path === row.path))]
  renderAttached()
  renderSend()
}

async function submit() {
  if (sending || !state?.models.length) return
  if (preparing.size) {
    // 圖還在縮：等它好了一起送，不要只送出文字
    const id = current
    sending = true
    renderSend()
    await Promise.allSettled([...preparing])
    sending = false
    renderSend()
    if (id !== current) return
  }
  if (!hasContent()) return
  const text = $('axonInput').value.trim()
  const files = attached
  const quoteList = quotes.get()
  if (firstAsk()?.kind === 'question' && text && !files.length && !quoteList.length) { setComposer('', [], []); void reply(text); return }
  const targetId = current || DAILY
  sending = true
  setComposer('', [], [])
  try {
    await call(api.send({
      id: targetId,
      text,
      quotes: quoteList,
      files: files.map((file) => file.path).filter(Boolean),
      images: files.map((file) => file.url).filter(Boolean)
    }))
    toBottom()
  } catch (error) {
    showToast(error.message, 'error')
    putBack(targetId, { text, files, quotes: quoteList })
    if (targetId === current) await openThread(current)
  } finally {
    sending = false
    renderSend()
  }
}

/* ── 頻道與分類管理（側邊欄就地命名＋拖曳分類） ── */

async function createChannel(name, categoryId = '') {
  try {
    const { channelId, ...next } = await call(api.createChannel({ name, categoryId }))
    applyState(next)
    if (channelId) await openThread(channelId)
  } catch (error) {
    showToast(error.message, 'error')
  }
}

async function createCategory(name) {
  await change(api.createCategory(name))
}

function scheduleNote(threadIds) {
  const count = state.schedules.filter((row) => threadIds.includes(row.threadId)).length
  return count ? `裡面排好的 ${count} 個排程也會取消。` : ''
}

async function removeChannel(channel) {
  if (!await askConfirm(`刪除頻道「# ${channel.name}」？`, { desc: `對話紀錄會刪掉，資料夾（${channel.dir}）和裡面的檔案不會動。${scheduleNote([channel.id])}`, confirmText: '刪除', danger: true })) return
  drafts.delete(channel.id)
  if (await change(api.removeChannel(channel.id)) && current === channel.id) void openThread(DAILY)
}

async function removeCategory(category) {
  const count = state.channels.filter((row) => row.categoryId === category.id).length
  const desc = count ? `底下的 ${count} 個頻道不會被刪掉，會移到未分類。` : '這個分類裡面目前沒有頻道。'
  if (!await askConfirm(`刪除分類「${category.name}」？`, { desc, confirmText: '刪除', danger: true })) return
  await change(api.removeCategory(category.id))
}

/* ── 整頁 ── */

async function setView(next) {
  if (next === viewMode) return true
  if (viewMode === 'settings' && settings && !await settings.flush()) return false
  if (next === 'settings' && state && settings) {
    const ok = await settings.load(state)
    if (!ok) return false
  }
  viewMode = next
  $('axonChatView').hidden = next !== 'chat'
  $('axonSchedulesView').hidden = next !== 'schedules'
  $('axonSettingsView').hidden = next !== 'settings'
  const syncBtn = (id, on) => {
    const btn = $(id)
    btn.classList.toggle('is-current', on)
    if (on) btn.setAttribute('aria-current', 'page')
    else btn.removeAttribute('aria-current')
  }
  syncBtn('axonScheduleBtn', next === 'schedules')
  syncBtn('axonSettingsBtn', next === 'settings')
  if (next !== 'chat') {
    modelPicker?.close()
    quotes?.hidePopup()
    void api.viewing('')
  } else if (current) {
    void api.viewing(current)
  }
  renderSide()
  return true
}

function renderSide() {
  if (!side || !state) return
  side.render({ current: viewMode === 'chat' ? current : '', mainDir: state.mainDir, categories: state.categories, channels: state.channels, busy, asking })
}

function renderAll() {
  renderSide()
  renderBookmarks()
  renderSend()
}

function renderModels() {
  modelPicker.render({ models: state.models, model: state.settings.model, thinking: state.settings.thinking })
  $('axonBanner').hidden = state.models.length > 0
  if (viewMode === 'settings') settings?.syncState(state)
}

function applyState(next) {
  state = next
  busy.clear()
  asking.clear()
  next.busy.forEach((id) => busy.add(id))
  next.asking.forEach((id) => asking.add(id))
  settings.showPlatformNotes(next.wayland)
  renderModels()
  voice?.syncState(next)
  renderAll()
  schedules.render(next.schedules, (id) => next.channels.find((row) => row.id === id)?.name || '主對話')
}

function bindComposer() {
  const input = $('axonInput')
  const main = $('axonMain')
  input.addEventListener('input', afterInput)
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    void submit()
  })
  input.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files || [])]
    if (!files.length) return
    event.preventDefault()
    void attach(files)
  })
  main.addEventListener('dragover', (event) => {
    if (![...(event.dataTransfer?.types || [])].includes('Files')) return
    event.preventDefault()
    $('axonComposer').classList.add('is-dragover')
  })
  main.addEventListener('dragleave', (event) => { if (!main.contains(/** @type {Node} */ (event.relatedTarget))) $('axonComposer').classList.remove('is-dragover') })
  main.addEventListener('drop', (event) => {
    $('axonComposer').classList.remove('is-dragover')
    if (!event.dataTransfer?.files.length) return
    event.preventDefault()
    void attach(event.dataTransfer.files)
  })
  $('axonAttach').addEventListener('click', () => $('axonFile').click())
  $('axonFile').addEventListener('change', () => { void attach($('axonFile').files); $('axonFile').value = '' })
  $('axonSend').addEventListener('click', () => {
    if (busy.has(current) && !hasContent()) void call(api.stop(current)).catch((error) => showToast(error.message, 'error'))
    else void submit()
  })
}

function init() {
  for (const slot of document.querySelectorAll('#page-axon .axon-side .nav-icon')) {
    const svg = toolIcon(slot.dataset.icon)
    if (svg) slot.replaceChildren(svg)
  }
  side = createSide({
    dailyRow: $('axonDailyRow'),
    dailyOpen: $('axonDaily'),
    dailyFolder: $('axonDailyFolder'),
    headEl: $('axonChannelsHead'),
    box: $('axonChannels'),
    on: {
      open: (id) => {
        if (id !== current) void openThread(id)
        else void setView('chat')
      },
      createChannel: (name, categoryId) => void createChannel(name, categoryId),
      renameChannel: (id, name) => void change(api.updateChannel(id, { name })),
      moveChannel: (id, categoryId, beforeId) => void change(api.updateChannel(id, { categoryId, ...(beforeId !== undefined ? { beforeId } : {}) })),
      removeChannel: (channel) => void removeChannel(channel),
      createCategory: (name) => void createCategory(name),
      renameCategory: (id, name) => void change(api.renameCategory(id, name)),
      removeCategory: (category) => void removeCategory(category),
      openFolder: (id) => void call(api.openFolder(id)).then((dir) => openInFilesPage(dir, 'dir')).catch((error) => showToast(error.message, 'error'))
    }
  })
  quotes = initQuotes({
    messagesEl: messages(),
    boxEl: $('axonQuotes'),
    popupEl: /** @type {HTMLButtonElement} */ ($('axonQuoteBtn')),
    onChange: renderSend,
    onPick: () => $('axonInput').focus()
  })
  bookmarks = initBookmarks({
    panel: $('axonRightSide'),
    resizer: $('axonRightResizer'),
    listEl: $('axonBookmarkList'),
    emptyEl: $('axonBookmarkEmpty'),
    sideBtn: /** @type {HTMLButtonElement} */ ($('axonBookmarksBtn')),
    countEl: $('axonBookmarkCount'),
    closeBtn: /** @type {HTMLButtonElement} */ ($('axonRightClose')),
    filterBtns: document.querySelectorAll('#axonRightSide .axon-right-filter'),
    onRemove: (id) => void removeBookmark(id),
    onJump: (row) => void jumpToBookmark(row),
    onCopy: context.onCopy
  })
  settings = initAxonSettings({ api, call, onSaved: applyState })
  modelPicker = initModelPicker({
    onModel: (model) => void change(api.configure({ model })),
    onThinking: (thinking) => void change(api.configure({ thinking }))
  })
  schedules = initSchedules({
    onOpen: (id) => {
      if (id !== current) void openThread(id)
      else void setView('chat')
    },
    onCancel: (id) => void change(api.cancelSchedule(id)),
    onTryExample: (text) => {
      void setView('chat').then((ok) => {
        if (!ok) return
        $('axonInput').value = text
        afterInput()
        $('axonInput').focus()
      })
    }
  })
  bindComposer()
  initResizer({ handleId: 'axonResizer', panelSelector: '.axon-side', cssVar: '--chat-sidebar-w', storageKey: 'axonSideWidth' })
  $('axonAddChannel').addEventListener('click', () => void side.promptNewChannel(''))
  $('axonAddCategory').addEventListener('click', () => void side.promptNewCategory())
  $('axonScheduleBtn').addEventListener('click', () => void setView(viewMode === 'schedules' ? 'chat' : 'schedules'))
  $('axonSettingsBtn').addEventListener('click', () => void setView(viewMode === 'settings' ? 'chat' : 'settings'))
  $('axonOpenSettings').addEventListener('click', () => openSettingsPage('cloud'))
  messages().addEventListener('scroll', onScroll, { passive: true })
  messages().addEventListener('click', (event) => { if (event.target.closest('summary')) pinned = false })
  grown.observe(messages())
  messages().addEventListener('click', onCodeCopy)
  voice = initAxonVoice({
    api,
    call,
    barEl: $('axonVoiceBar'),
    statusEl: $('axonVoiceStatus'),
    hintEl: $('axonVoiceHint'),
    btnEl: /** @type {HTMLButtonElement} */ ($('axonVoiceBtn')),
    watchTagEl: $('axonVoiceWatchTag'),
    getThreadId: () => current || DAILY,
    getThreadLabel: (id) => (id === DAILY ? '主對話' : `# ${state?.channels.find((row) => row.id === id)?.name || '頻道'}`),
    onBeforeStart: async () => {
      if (viewMode !== 'chat') await setView('chat')
    },
    onNeedModel: () => {
      showToast('請先到設定 → 模型設定加入即時語音模型（例如 google/gemini-4-live）', 'error')
      openSettingsPage('cloud')
    },
    onError: (msg) => showToast(msg, 'error')
  })
  api.onEvent((event) => { if (state) onEvent(event) })
  registerRetireGuard(() => !hasContent() && !drafts.size && !voice?.isActive())
}

/** 程式碼框右上角的複製鈕（markdown.js 畫的） */
async function onCodeCopy(event) {
  const button = event.target.closest?.('.md-copy')
  const code = button?.closest('.md-code')?.querySelector('code')
  if (!code) return
  await navigator.clipboard.writeText(code.textContent)
  button.textContent = '已複製'
  setTimeout(() => { button.textContent = '複製' }, 1500)
}

export async function refreshAxonPage() {
  if (!side) init()
  try {
    const next = await call(api.state())
    applyState(next)
    const last = localStorage.getItem(LAST_KEY) || DAILY
    const nothingOpen = !current
    const target = next.reveal || (nothingOpen && (next.channels.some((row) => row.id === last) ? last : DAILY))
    if (nothingOpen && hasContent()) drafts.set(target, { text: $('axonInput').value, files: attached, quotes: quotes.get() })
    if (target) await openThread(target)
    else if (viewMode === 'chat') void api.viewing(current)
  } catch (error) {
    showToast(error.message, 'error')
  }
}

export function cooldownAxonPage() {
  if (viewMode === 'settings') void settings?.flush()
  modelPicker?.close()
  quotes?.hidePopup()
  void api.viewing('')
}
