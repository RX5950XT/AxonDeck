/**
 * Axon 對話的每一條怎麼畫：你說的話、它的回答、它做的每一步。
 * 只負責把項目變成 DOM；狀態與事件在 axon-page.js。
 */
import { IMAGE_NAME, photoFigure } from './axon-images.js'
import { fileCards } from './axon-files.js'
import { createVisual, splitVisuals, withoutVisuals } from './axon-visual.js'
import { renderMarkdown } from './markdown.js'
import { toolIcon } from './ws-tool-icons.js'

const STATE_ICONS = { running: 'state-running', ok: 'state-done', error: 'state-fail', stopped: 'state-exited' }
const STATE_TEXT = { running: '進行中', ok: '完成', error: '沒成功', stopped: '停下來了' }
const FILE_TOOLS = new Set(['read', 'write', 'edit'])
/** 這幾種的圖會放進回答，這一步裡點開才看 */
const QUIET_IMAGES = new Set(['image', 'find_images', 'make_image'])

/** @param {string} tag @param {string} [className] @param {string} [text] */
export function el(tag, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export const baseName = (file) => String(file || '').split(/[\\/]/).filter(Boolean).pop() || ''
const firstLine = (text) => String(text || '').trim().split('\n')[0].slice(0, 200)
const hostOf = (url) => { try { return new URL(url).hostname } catch { return url } }

const MEMORY_LABELS = { forget: '忘掉', replace: '改記成' }
const SCHEDULE_LABELS = { add: '排程', list: '看排程', change: '改排程', pause: '暫停排程', resume: '繼續排程', run: '現在跑排程', cancel: '取消排程' }

/** 操控電腦與 App 的動作代號 → 畫面上的說法 */
const ACTION_LABELS = {
  open: '打開網頁', act: '操作', observe: '查看', extract: '讀內容', list: '看清單', close: '關閉',
  desktop_create: '準備桌面', desktop_launch: '啟動程式', desktop_windows: '找視窗', desktop_observe: '查看', desktop_act: '操作', desktop_list: '看清單', desktop_close: '關閉',
  list_windows: '找視窗', bg_observe: '查看', bg_act: '操作',
  status: '看狀態', start: '啟動', stop: '停止', load: '載入模型', unload: '卸載模型', jobs: '看進度', cancel: '取消'
}
const PHONE_LABELS = {
  status: '看狀態', notifications: '看通知', notify: '跳通知', say: '唸出來', ring: '讓它響', clipboard_get: '讀剪貼簿', clipboard_set: '放進剪貼簿',
  list_apps: '找 App', open_app: '開 App', open_url: '開網址', alarm: '設鬧鐘', timer: '設倒數', torch: '手電筒', volume: '調音量', media: '控制播放',
  brightness: '調亮度', ringer: '響鈴或靜音', usage: '看使用時間', steps: '看步數', bluetooth: '看藍牙裝置', files: '找檔案', get_file: '拿檔案到電腦', photo: '拍照', contacts: '查聯絡人', contact_add: '新增聯絡人',
  calendar: '看行程', calendar_add: '加行程', calendar_delete: '刪行程', sms: '看簡訊', sms_send: '傳簡訊', calls: '看通話紀錄', call: '打電話', notice_reply: '回通知', notice_dismiss: '清通知',
  location: '看位置', send_file: '傳檔案', observe: '看畫面', act: '操作畫面', stop: '收工'
}
const actionLabel = (action, fallback) => ACTION_LABELS[action || fallback] || '操作'

/** 整併過的工具：用 `action`（或 `do`）換回下面那張表的哪一條 */
const MERGED = {
  web: ({ url }) => (url ? 'web_fetch' : 'web_search'),
  screen: ({ action }) => ({ find: 'find_in_image', mark: 'highlight_screen' }[action] || 'look_at_screen'),
  memory: ({ action, where }) => (action === 'search' ? 'search_history' : where === 'here' ? 'channel_note' : 'remember'),
  channels: ({ action }) => ({ read: 'read_channel', send: 'send_to_channel' }[action] || 'list_channels'),
  image: ({ action }) => ({ make: 'make_image', show: 'show_image' }[action] || 'find_images'),
  axondeck: (input) => `axondeck_${input.do}`,
  computer: ({ action }) => (String(action).startsWith('web_') ? 'cua_browser' : 'cua_desktop'),
  subagent: ({ action }) => ({ start: 'spawn_subagent', send: 'message_subagent', wait: 'wait_subagent', stop: 'stop_subagent' }[action] || 'list_subagents')
}
const nameList = (names, all) => { const list = [names].flat().filter((name) => name && name !== 'all'); return list.length ? list.join('、') : all }

/** 每種工具用一句白話說在做什麼；整併前的舊名字留著，以前的對話才看得懂 */
const LABELS = {
  read: ({ path }) => ['看檔案', baseName(path)],
  write: ({ path }) => ['寫檔案', baseName(path)],
  edit: ({ path }) => ['改檔案', baseName(path)],
  powershell: ({ command }) => ['執行指令', firstLine(command)],
  bash: ({ command }) => ['執行指令', firstLine(command)],
  web_search: ({ query }) => ['搜尋網路', query],
  web_fetch: ({ url }) => ['讀網頁', hostOf(url)],
  ask_user: ({ question }) => ['問你', question],
  find_images: ({ query }) => ['找照片', query],
  // 拿電腦裡的圖去改＝把那張圖送給生圖公司，要看得到是哪一張
  make_image: ({ prompt, from }) => [[from].flat().some(Boolean) ? `拿 ${[from].flat().map(baseName).join('、')} 改圖` : '畫一張圖', firstLine(prompt)],
  show_image: ({ path }) => ['放圖片', baseName(path)],
  find_in_image: ({ things }) => ['在圖上找位置', [things].flat().filter(Boolean).join('、')],
  look_at_screen: ({ window }) => ['看畫面', window || '整塊螢幕'],
  highlight_screen: ({ marks }) => ['在螢幕上框出來', (marks || []).map((m) => m.text).filter(Boolean).join('、') || `${(marks || []).length || 1} 個位置`],
  remember: ({ action, text }) => [MEMORY_LABELS[action] || '記住', text],
  channel_note: ({ action, text }) => [MEMORY_LABELS[action] ? `頻道筆記：${MEMORY_LABELS[action]}` : '記下頻道筆記', text],
  list_channels: () => ['查看所有頻道狀態', ''],
  read_channel: ({ channel, query }) => ['讀取對話／頻道', query ? `${channel}（${query}）` : channel],
  read_main: ({ query }) => ['讀取主對話內容', query || '近期對話與狀態'],
  send_to_channel: ({ channel, message }) => {
    const label = /^(?:daily|main|主對話)$/i.test(String(channel || '').trim()) ? '主對話' : `# ${channel}`
    return [`傳訊息到 ${label}`, firstLine(message)]
  },
  schedule: ({ action, text }) => [SCHEDULE_LABELS[action] || '排程', text],
  read_document: ({ path, pages }) => ['讀文件', `${baseName(path)}${pages ? `，第 ${pages} 頁` : ''}`],
  show_file: ({ paths }) => ['交付檔案', [paths].flat().filter(Boolean).map(baseName).join('、')],
  search_history: ({ query, text }) => ['找以前的對話', query || text],
  axondeck_settings: ({ action, key }) => [action === 'set' ? '修改 App 設定' : '讀取 App 設定', key || '全部'],
  axondeck_local_si: ({ action, model_id: modelId }) => [`Local SI：${actionLabel(action, 'status')}`, modelId || ''],
  axondeck_transcribe: ({ file_path: filePath }) => ['音訊轉文字', baseName(filePath)],
  axondeck_tts: ({ text }) => ['語音朗讀', firstLine(text)],
  axondeck_translate: ({ pdf_path: pdfPath, text }) => [pdfPath ? 'PDF 翻譯' : '翻譯', pdfPath ? baseName(pdfPath) : firstLine(text)],
  axondeck_system: ({ scope }) => ['查看系統狀態', { processes: '程式排行', screentime: '使用時長' }[scope] || '硬體與溫度'],
  axondeck_terminals: ({ action, text }) => [{ read: '讀 AI 對話', send: '傳話給 AI 終端機', start: '開新的 AI 對話' }[action] || '看有哪些 AI 終端機', firstLine(text)],
  axondeck_usage: ({ scope }) => ['查看額度與花費', scope === 'spend' ? '花費' : '額度'],
  axondeck_imagegen: ({ action, type, prompt }) => [action === 'generate' ? (type === 'video' ? '本機生成影片' : '本機生成圖片') : `本機生圖：${actionLabel(action, 'status')}`, firstLine(prompt)],
  axondeck_navigate: ({ page, url, folder }) => ['操作 App 畫面', page || url || baseName(folder)],
  phone_control: ({ action, app, url, text, title }) => [`手機：${PHONE_LABELS[action] || '操作'}`, app || (url ? hostOf(url) : '') || title || firstLine(text)],
  cua_browser: ({ action, session_id: sid, url }) => [`背景瀏覽器：${actionLabel(String(action || 'observe').replace('web_', ''))}`, url ? hostOf(url) : (sid || '')],
  cua_desktop: ({ action, summary, command, desktop, screen }) => {
    if (action === 'fg_observe') return ['前景擷取畫面', screen || '目前螢幕']
    if (action === 'fg_act') return ['前景操控電腦', summary || '執行桌面操作']
    if (action === 'fg_stop') return ['結束前景操控', '']
    if (String(action || '').startsWith('desktop_')) return [`隱藏桌面：${actionLabel(action)}`, command || desktop || '']
    return [`背景操控視窗：${actionLabel(action)}`, summary || '']
  },
  spawn_subagent: ({ name, role }) => ['開啟子代理', [name, role].filter(Boolean).join(' · ')],
  message_subagent: ({ to, names, message }) => [`傳訊息給子代理 ${nameList(names || to, '全部')}`, firstLine(message)],
  wait_subagent: ({ targets, names }) => ['等待子代理完成', nameList(names || targets, '全部子代理')],
  list_subagents: () => ['查看子代理狀態', ''],
  stop_subagent: ({ target, names }) => ['停止子代理', nameList(names || target, '全部')],
  use_mcp: ({ server }) => ['打開擴充工具', server],
  tool_search: () => ['找工具', '']
}

function labelOf({ name, input = {} }) {
  const row = Object.hasOwn(MERGED, name) ? MERGED[name](input) : name
  if (Object.hasOwn(LABELS, row)) return LABELS[row](row.startsWith('axondeck_') && name === 'axondeck' ? { ...input, ...input.args } : input)
  return ['用擴充工具', String(name).replace(/^mcp__/, '').replace(/_\d+__/, ' → ')]
}

/* ── 各種項目 ── */

/** 「問你」那一塊的內容：同意某一步，或回答一個問題 */
export function askNodes(ask, onReply) {
  const approve = ask.kind === 'approve'
  const row = el('div', 'axon-ask-actions')
  const choices = approve ? [['不要', false], ['允許這一次', true]] : ask.options.map((option) => [option, option])
  choices.forEach(([label, value], index) => {
    const button = el('button', `btn btn-sm ${(approve ? value : index === 0) ? 'btn-primary' : 'btn-secondary'}`, label)
    button.type = 'button'
    // 連點的第二下不算：下一題的按鈕會出現在同一個位置，不能沒看到就同意
    button.addEventListener('click', (event) => { if (event.detail < 2) onReply(value) })
    row.append(button)
  })
  return [
    el('p', 'axon-ask-title', approve ? `這一步${ask.title}，可以嗎？` : ask.title),
    ...(ask.detail ? [el('pre', '', ask.detail)] : []),
    row,
    el('p', 'axon-ask-more')
  ]
}

function images(list, onImage) {
  const box = el('div', 'chat-msg-images')
  for (const url of list) {
    const img = el('img')
    img.src = url
    img.alt = '圖片'
    img.tabIndex = 0
    img.addEventListener('click', () => onImage(url))
    img.addEventListener('keydown', (event) => { if (event.key === 'Enter') onImage(url) })
    box.append(img)
  }
  return box
}

function userNode(item, ctx) {
  const node = el('div', `chat-msg chat-msg-user${item.relayed ? ' axon-relayed' : ''}`)
  const body = el('div', 'chat-msg-body')
  if (item.relayed) body.append(el('div', 'axon-relayed-mark', '交給背景助手'))
  if (item.images?.length) body.append(images(item.images, ctx.onImage))
  if (item.from) body.append(el('div', 'axon-schedule-mark', `來自${item.from}`))
  if (item.schedule) body.append(el('div', 'axon-schedule-mark', `排程 · ${item.schedule}`))
  if (item.quotes?.length) {
    const quoteBox = el('div', 'axon-msg-quotes')
    item.quotes.forEach((quote, index) => {
      const card = el('blockquote', 'axon-msg-quote')
      if (item.quotes.length > 1) card.append(el('span', 'axon-msg-quote-tag', `引用 ${index + 1}`))
      card.append(el('p', '', quote))
      quoteBox.append(card)
    })
    body.append(quoteBox)
  }
  if (item.text) body.append(el('div', '', item.text))
  if (item.files?.length) {
    const list = el('div', 'axon-chips')
    for (const file of item.files) list.append(fileButton(file, ctx))
    body.append(list)
  }
  node.append(body)
  if (item.queued && ctx.busy()) node.append(el('span', 'axon-waiting', '排隊中，做完手上這一步就會看到'))
  return node
}

function fileButton(file, ctx) {
  const button = el('button', 'axon-chip', baseName(file))
  button.type = 'button'
  button.title = file
  button.addEventListener('click', () => ctx.onFile(file))
  return button
}

/** 一則回答目前畫了哪幾段 @type {WeakMap<HTMLElement, { text: string, parts: any[] }>} */
const answers = new WeakMap()

export function paintBookmarkButton(button, saved) {
  button.classList.toggle('is-saved', saved)
  button.setAttribute('aria-pressed', String(saved))
  button.replaceChildren()
  const icon = toolIcon(saved ? 'bookmark-filled' : 'bookmark')
  if (icon) button.append(icon)
  button.append(el('span', '', saved ? '已收藏' : '收藏'))
}

function textNode(item, ctx) {
  const node = el('div', 'chat-msg chat-msg-assistant')
  const actions = el('div', 'chat-msg-actions')
  const copy = el('button', 'chat-msg-action', '複製')
  copy.type = 'button'
  copy.addEventListener('click', () => ctx.onCopy(withoutVisuals(answers.get(node).text), copy))
  const bookmark = el('button', 'chat-msg-action axon-bookmark-action')
  bookmark.type = 'button'
  bookmark.dataset.bookmarkKey = item.key
  paintBookmarkButton(bookmark, Boolean(ctx.isBookmarked?.(item.key)))
  bookmark.addEventListener('click', () => ctx.onBookmark?.(item.key, withoutVisuals(answers.get(node).text), bookmark))
  actions.append(copy, bookmark)
  node.append(el('div', 'chat-msg-body'), actions)
  answers.set(node, { text: '', parts: [] })
  updateText(node, item, ctx)
  return node
}

/** 依序：碼塊與行內碼（不動）、\[ \]、\( \)、開頭就是上下標或指令的 $…$、不是算式的 $（`\$5`、「成本($)」） */
const TEX = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)|(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\\\(([^\n`]+?)\\\)|(?<![\\$])\$(?=[_^\\])([^$\n]+)\$(?!\$)|\\\$|(?<=[(（])\$(?=[)）])/g
/** 看不見也不會斷行的字：markdown 為了保護 US$5，緊貼英數字的 $ 不算算式，H$_2$O 就靠它隔開 */
const JOINER = '\u2060'
/** 看不見、又算空白的字：$ 旁邊是空白就不會被當成算式的頭尾 */
const PLAIN_DOLLAR = '\uFEFF$\uFEFF'
/** 模型寫算式的幾種寫法都換成 markdown 認得的 $ */
const withDollars = (text) => text.replace(TEX, (whole, code, block, inline, small) => {
  if (code) return whole
  // 一行寫得完的留在原地，才不會把清單與表格切斷
  if (block) return block.trim().includes('\n') ? `\n$$\n${block.trim()}\n$$\n` : block.trim() ? `$$${block.trim()}$$` : whole
  return inline || small ? `${JOINER}$${(inline || small).trim()}$${JOINER}` : PLAIN_DOLLAR
})
/** 連著幾張照片中間空了行也算同一排，不然一張張直直疊下去 */
const GAP_BETWEEN_PHOTOS = /(!\[[^\]\n]*\]\(p\d+\.\w+\))[^\S\n]*\n\s*\n(?=!\[[^\]\n]*\]\(p\d+\.\w+\))/g
/** 圖片寫到一半先不要露出原始寫法 */
const HALF_IMAGE = /!\[[^\]\n]*(?:\](?:\([^)\n]*)?)?$/

function proseView(ctx) {
  const node = el('div', 'axon-prose')
  let shown = ''
  /** 畫好的照片：逐字重畫時原樣放回去，才不會閃 @type {Map<string, Node>} */
  let photos = new Map()
  return { node, update(text, done) {
    const ready = done ? text : text.replace(HALF_IMAGE, '')
    if (ready === shown) return
    shown = ready
    const used = new Map()
    const image = (label, url) => {
      if (!IMAGE_NAME.test(url)) return outsideImage(label, url, ctx)
      let key = `${url} ${label}`
      while (used.has(key)) key += '+'
      used.set(key, photos.get(key) || photoFigure(label, url, ctx))
      return used.get(key)
    }
    const drawn = renderMarkdown(withDollars(ready).replace(GAP_BETWEEN_PHOTOS, '$1\n'), 0, '', { openLink: ctx.onFile, math: true, tags: true, image })
    drawn.querySelectorAll('.md-p').forEach(rowOfPhotos)
    node.replaceChildren(drawn)
    photos = used
  } }
}

/** 一段裡只有好幾張照片：並排 */
function rowOfPhotos(paragraph) {
  const others = [...paragraph.childNodes].filter((child) => child.nodeName !== 'BR' && child.textContent.trim() && !child.classList?.contains('axon-photo'))
  if (others.length || paragraph.querySelectorAll('.axon-photo').length < 2) return
  paragraph.classList.add('axon-photos')
  paragraph.querySelectorAll('br').forEach((br) => br.remove())
}

/** 模型寫的圖片網址不載，只給連結讓使用者自己點；電腦裡的檔案點了直接看（別台電腦的 `\\\\主機` 不行） */
function outsideImage(label, url, ctx) {
  if (/^(?:[a-z]:[\\/]|(?![\\/]{2})[^:]+$)/i.test(url)) return fileButton(url, ctx)
  if (!/^https?:\/\//i.test(url)) return document.createTextNode(label)
  const link = el('a', 'md-link', label || hostOf(url))
  link.href = url
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  return link
}

/** 逐字更新：只動有變的那一段，畫好的圖留在原地 */
function updateText(node, { key, text }, ctx) {
  const writing = ctx.writing(key)
  const { parts } = answers.get(node)
  const next = splitVisuals(text, writing).map((row, index) => {
    const old = parts[index]?.lang === row.lang ? parts[index] : null
    if (!old) parts.splice(index).forEach((part) => part.view.node.remove())
    const view = old?.view || (row.lang ? createVisual(row.lang, ctx) : proseView(ctx))
    if (!old) node.firstElementChild.append(view.node)
    // 寫到一半被停掉的圖，就照寫到的地方畫
    view.update(row.text, row.lang ? row.closed || !writing : !writing)
    return { lang: row.lang, view }
  })
  parts.slice(next.length).forEach((part) => part.view.node.remove())
  answers.set(node, { text, parts: next })
}

/** 一步一列；點開才看得到完整的指令與結果 */
function stepRow({ state, label, subject, className = '' }, fill) {
  const details = el('details', `axon-step ${className}`)
  const summary = el('summary')
  const icon = state ? toolIcon(STATE_ICONS[state]) : null
  if (icon) {
    icon.classList.add('axon-step-icon', `is-${state}`)
    icon.removeAttribute('aria-hidden')
    icon.setAttribute('role', 'img')
    icon.setAttribute('aria-label', STATE_TEXT[state])
    summary.append(icon)
  } else summary.append(el('span', 'axon-step-dot'))
  summary.append(el('span', 'axon-step-label', label))
  if (subject) summary.append(el('span', 'axon-step-subject', subject))
  details.append(summary)
  // 內容等點開才畫：一段對話可能有上百步
  details.addEventListener('toggle', () => {
    if (details.open && details.childElementCount === 1) details.append(fill())
  })
  return details
}

function block(title, text) {
  const box = el('div', 'axon-step-block')
  box.append(el('span', '', title), el('pre', '', text))
  return box
}

function toolBody(item, ctx) {
  const body = el('div', 'axon-step-body')
  const { input = {}, name } = item
  if (FILE_TOOLS.has(name) && input.path) body.append(fileButton(input.path, ctx))
  if (QUIET_IMAGES.has(name) && item.images?.length) body.append(images(item.images, ctx.onImage))
  if (item.links?.length) {
    const list = el('ul', 'axon-links')
    for (const { title, url } of item.links) {
      const link = el('a', '', title)
      link.href = url
      link.target = '_blank'
      link.rel = 'noreferrer'
      const row = el('li')
      row.append(link, el('span', '', hostOf(url)))
      list.append(row)
    }
    body.append(list)
    return body
  }
  const asked = input.command || input.content || (name === 'edit' ? editText(input) : '') || (FILE_TOOLS.has(name) ? '' : JSON.stringify(input, null, 2))
  if (asked && asked !== '{}') body.append(block('內容', asked))
  if (item.output) body.append(block('結果', item.output))
  if (item.state === 'running' && !item.output) body.append(el('p', 'axon-step-wait', '還在做，等一下就有結果'))
  return body
}

const editText = ({ edits = [] }) => edits.map(({ oldText = '', newText = '' }) => [...oldText.split('\n').map((line) => `- ${line}`), ...newText.split('\n').map((line) => `+ ${line}`)].join('\n')).join('\n\n')

function toolNode(item, ctx) {
  // 交出來的檔案就是結果，直接放卡片，不用再看是哪一步
  if (item.files?.length) return fileCards(item.files, ctx)
  const [label, subject] = labelOf(item)
  const row = stepRow({ state: item.state, label, subject }, () => toolBody(item, ctx))
  if (!item.images?.length || QUIET_IMAGES.has(item.name)) return row
  // 看了什麼畫面要直接看得到，不用點開
  const node = el('div', 'axon-shot')
  node.append(row, images(item.images, ctx.onImage))
  return node
}

function turnNode({ ms, cost }) {
  const seconds = Math.max(1, Math.round(ms / 1000))
  const time = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  const money = cost > 0 ? ` · US$${cost < 0.0001 ? '0.0001 以下' : cost.toFixed(4)}` : ''
  return el('p', 'axon-turn', `${time}${money}`)
}

/** 一行標題，點開才看得到內容 */
function foldedText(label, text) {
  return stepRow({ label, subject: '', className: 'is-think' }, () => {
    const body = el('div', 'axon-step-body')
    body.append(el('p', 'axon-think', text))
    return body
  })
}

const NODES = {
  user: userNode,
  text: textNode,
  tool: toolNode,
  think: (item) => foldedText('想了一下', item.text),
  digest: (item) => foldedText('前面的對話整理成重點了', item.text),
  error: (item) => el('p', 'axon-error', item.text),
  note: (item) => el('p', 'axon-note', item.text),
  turn: turnNode
}

/**
 * @param {{ key: string, type: string }} item
 * @param {{ busy: () => boolean, writing: (key: string) => boolean, onImage: (url: string) => void, onFile: (path: string, dir?: boolean) => void, onCopy: (text: string, button: HTMLElement) => void,
 *   onAsk: (text: string) => void, images: ReturnType<typeof import('./axon-images.js').createImages> }} ctx
 */
export function buildItem(item, ctx) {
  const node = NODES[item.type](item, ctx)
  node.dataset.key = item.key
  return node
}

/** 點開的那一步重畫：當場填好內容，捲到哪、鍵盤在哪都留著，不然每來一批字就閃一下 */
function keepOpen(was, now, swap) {
  const focused = document.activeElement === was.firstElementChild
  const spots = [...was.querySelectorAll('pre')].map((pre) => ({ top: pre.scrollTop, end: pre.scrollTop > 0 && pre.scrollHeight - pre.scrollTop - pre.clientHeight < 8 }))
  now.open = true
  now.dispatchEvent(new Event('toggle'))
  swap()
  now.querySelectorAll('pre').forEach((pre, index) => { pre.scrollTop = spots[index]?.end ? pre.scrollHeight : spots[index]?.top || 0 })
  if (focused) now.firstElementChild.focus({ preventScroll: true })
}

export function replaceItem(old, item, ctx) {
  if (item.type === 'text') { updateText(old, item, ctx); return old }
  const next = buildItem(item, ctx)
  const was = old.matches('details') ? old : old.querySelector('details')
  const now = next.matches('details') ? next : next.querySelector('details')
  const swap = () => old.replaceWith(next)
  if (was?.open && now) keepOpen(was, now, swap)
  else swap()
  return next
}
