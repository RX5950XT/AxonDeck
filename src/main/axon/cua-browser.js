'use strict'

/**
 * 背景多開並行瀏覽器槽（Electron 隱藏 BrowserWindow 池）：
 * - 支援多個頻道／任務同時在背景開各自獨立的網頁槽（主代理加六個子代理各一條），完全不碰使用者真滑鼠與前景視窗
 * - 優先讀取 DOM 互動元件編號樹（15ms 級、省 token），需要看版面才截圖
 * - 支援一鍵切換「子母畫面（PiP）」小窗即時偷看背景 AI 在做什麼
 * - 閒置 5 分鐘自動釋放，零常駐記憶體開銷
 */

const { BrowserWindow, screen, session: electronSession } = require('electron')
const { isDarwin, isWindows } = require('../platform')
const appTheme = require('../app-theme')
const { fail } = require('../user-error')
const { tuckAway } = require('./capture')
const { MAX_STEPS, createAimer, isLost, stoppedAt } = require('./target')

/** 主代理加同時最多六個子代理（subagents.mjs） */
const MAX_SESSIONS = 7
const PARTITION = 'persist:axon-cua'
const IDLE_MS = 5 * 60_000
/** 在網頁裡跑一段程式最多等多久 */
const SCRIPT_MS = 8000
const VIEW_W = 1280
const VIEW_H = 800
const PIP_W = 540
const PIP_H = 340
const MAX_ELEMENTS = 160
/** 用字找的時候連捲出去的也看，不送給模型 */
const MAX_AIMED = 800
const MAX_EXTRACT = 8000

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ALLOWED_URL = /^https?:\/\//i

/** 編號記在元素上。用字找的另外記，才不會把模型手上那份清單的編號改掉 */
const LIST_ID = 'data-axon-cua-id'
const AIM_ID = 'data-axon-cua-aim'
/**
 * 在背景頁面裡安全掃描可見互動元件，給每個元件編上連續 id（不修改頁面內容）。
 * `aim`＝用字找要按哪裡：捲出去的也算（標 away）、不能按的不算，另外附上整頁的字
 */
const scanScript = (attr, aim = false) => `(() => {
  for (const old of document.querySelectorAll('[${attr}]')) old.removeAttribute('${attr}');
  const sel = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[contenteditable="true"]';
  const nodes = Array.from(document.querySelectorAll(sel));
  const out = [];
  let idx = 0;
  for (const el of nodes) {
    if (out.length >= ${aim ? MAX_AIMED : MAX_ELEMENTS}) break;
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) continue;
    const away = r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth;
    if (${aim ? 'el.disabled || el.getAttribute("aria-disabled") === "true"' : 'away'}) continue;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
    idx += 1;
    el.setAttribute('${attr}', String(idx));
    const label = (el.labels?.[0]?.innerText || el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text') : '';
    const box = type === 'checkbox' || type === 'radio';
    const ticked = box ? el.checked : { true: true, false: false }[el.getAttribute('aria-checked') || el.getAttribute('aria-selected')];
    const val = !box && (tag === 'input' || tag === 'textarea' || tag === 'select') && type !== 'password' ? String(el.value || '').slice(0, 60) : '';
    out.push({
      id: idx,${aim ? `
      away, name: label, field: tag === 'textarea' || el.isContentEditable || el.getAttribute('role') === 'textbox' || (tag === 'input' && !/^(checkbox|radio|button|submit|reset|image|file|range|color)$/.test(type)),` : ''}
      tag: type ? tag + ':' + type : tag,
      label,
      ...(val ? { value: val } : {}),
      ...(typeof ticked === 'boolean' ? { on: ticked } : {}),
      ...(el === document.activeElement && !box && (tag === 'input' || tag === 'textarea' || el.isContentEditable) ? { focused: true } : {}),
      x: Math.round((r.left + r.width / 2) / window.innerWidth * 1000),
      y: Math.round((r.top + r.height / 2) / window.innerHeight * 1000)
    });
  }
  return {
    url: location.href,
    title: document.title || '',
    scrollY: Math.round(window.scrollY),
    maxScrollY: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
    elements: out${aim ? ",\n    words: (document.body?.innerText || '').slice(0, 20000)" : ''}
  };
})()`
const SCAN_SCRIPT = scanScript(LIST_ID)
const AIM_SCRIPT = scanScript(AIM_ID, true)

const MODIFIERS = { ctrl: 'control', control: 'control', shift: 'shift', alt: 'alt', option: 'alt', cmd: 'meta', command: 'meta', meta: 'meta' }
/** 「Ctrl+A」「ArrowDown」換成 Electron 認得的寫法 */
function keyOfCombo(raw) {
  const parts = String(raw).split('+').map((part) => part.trim()).filter(Boolean)
  const key = parts.pop() || 'Enter'
  return { keyCode: key.replace(/^Arrow/i, ''), modifiers: parts.map((part) => MODIFIERS[part.toLowerCase()]).filter(Boolean) }
}

/** 網頁靜下來了沒：字數、元件數不再變，也沒有轉圈圈 */
const PULSE_SCRIPT = `(() => {
  const spinning = [...document.querySelectorAll('[role="progressbar"]')].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4 && Math.max(r.width, r.height) <= 120 && Math.max(r.width, r.height) <= 2 * Math.min(r.width, r.height) && r.bottom > 0 && r.top < innerHeight;
  });
  const text = (document.body?.innerText || '').length;
  return { busy: document.readyState === 'loading' || spinning, empty: !document.querySelector('a[href],button,input') && text < 200, mark: [location.href, document.getElementsByTagName('*').length, text].join('|') };
})()`

const EXTRACT_SCRIPT = `(() => ({
  url: location.href,
  title: document.title || '',
  text: (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${MAX_EXTRACT})
}))()`

/** 子代理的名稱是「對話:子代理」，不能把字換掉或截太短，不然不同的會變成同一個 */
const keyOf = (raw) => String(raw || '').trim().slice(0, 120) || 'default'

/** @param {{ onChange?: (active: boolean) => void }} [deps] `active`＝有人正在用，不是關掉或切小窗 */
function createCuaBrowserPool({ onChange } = {}) {
  /** @type {Map<string, { id: string, win: BrowserWindow, label: string, status: string, lastUsed: number, timer: any }>} */
  const pool = new Map()
  let pipOpen = false
  let guarded = false

  function notify(active = false) {
    onChange?.(active)
  }

  /** 沒有人看著的視窗：網站要鏡頭、麥克風、位置一律不給，下載一律不收（不然會憑空跳出另存新檔） */
  function guard() {
    if (guarded) return
    guarded = true
    const own = electronSession.fromPartition(PARTITION)
    own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    own.setPermissionCheckHandler(() => false)
    own.on('will-download', (event, item, contents) => {
      event.preventDefault()
      const from = [...pool.values()].find((s) => !s.win.isDestroyed() && s.win.webContents === contents)
      if (from) from.notice = `網站要下載「${item.getFilename()}」，背景瀏覽器不收下載；要這個檔案就用指令下載：${item.getURL().slice(0, 500)}`
    })
  }

  function pipBounds(slotIndex) {
    const d = screen.getPrimaryDisplay()
    const area = d.workArea || d.bounds
    const gap = 12
    // 由下往上疊，一排放滿就往左開下一排
    const rows = Math.max(1, Math.floor((area.height - 64) / (PIP_H + 8)))
    const x = Math.round(area.x + area.width - (PIP_W + gap) * (Math.floor(slotIndex / rows) + 1))
    const y = Math.round(area.y + area.height - PIP_H - gap - (slotIndex % rows) * (PIP_H + 8))
    return { x: Math.max(area.x, x), y: Math.max(area.y + 64, y), width: PIP_W, height: PIP_H }
  }

  function applyPipLayout() {
    let idx = 0
    for (const s of pool.values()) {
      if (s.win.isDestroyed()) continue
      if (pipOpen) {
        s.win.setBounds(pipBounds(idx++))
        s.win.setAlwaysOnTop(true, 'floating')
        s.win.showInactive()
      } else {
        s.win.hide()
        s.win.setBounds({ x: -3200, y: -3200, width: VIEW_W, height: VIEW_H })
      }
    }
    notify()
  }

  function touch(session, statusText) {
    session.lastUsed = Date.now()
    if (statusText) session.status = statusText
    clearTimeout(session.timer)
    session.timer = setTimeout(() => close(session.id), IDLE_MS)
    notify(true)
  }

  function open(rawId = 'default', label = '') {
    const id = keyOf(rawId)
    const existing = pool.get(id)
    if (existing && !existing.win.isDestroyed()) {
      touch(existing)
      return existing
    }
    if (pool.size >= MAX_SESSIONS) {
      throw fail('POOL_FULL', `背景瀏覽器最多同時開 ${MAX_SESSIONS} 個工作槽，請先關閉不需要的 session。`)
    }
    guard()
    const win = new BrowserWindow({
      x: -3200,
      y: -3200,
      width: VIEW_W,
      height: VIEW_H,
      show: false,
      frame: true,
      title: `Axon 背景瀏覽器 · ${label || id}`,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        partition: PARTITION,
        // 看不見的視窗跳 alert 會卡住整頁，也會有不知哪來的對話框蓋在使用者畫面上
        disableDialogs: true,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false
      }
    })
    if (!isDarwin) win.setMenu(null)
    appTheme.follow(win)
    if (isWindows || isDarwin) win.setContentProtection(true)
    win.webContents.setAudioMuted(true)
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (ALLOWED_URL.test(url)) win.loadURL(url).catch(() => {})
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
      if (!ALLOWED_URL.test(url) && url !== 'about:blank') event.preventDefault()
    })
    // 「確定要離開嗎」沒有人能回答，直接離開
    win.webContents.on('will-prevent-unload', (event) => event.preventDefault())
    const session = { id, win, label: label || id, status: '待命中', notice: '', lastUsed: Date.now(), timer: null }
    win.on('closed', () => {
      clearTimeout(session.timer)
      pool.delete(id)
      notify()
    })
    pool.set(id, session)
    if (pipOpen) applyPipLayout()
    touch(session, '已建立背景瀏覽器')
    return session
  }

  /** 已經開著的那一個；被使用者停掉或放太久關掉的，不要默默開一個空白的當作還在 */
  function opened(rawId) {
    const session = pool.get(keyOf(rawId))
    if (!session || session.win.isDestroyed()) throw fail('NO_SESSION', '這個背景瀏覽器沒有開著（沒開過、太久沒用自動關了，或使用者按了停止）。要用就先 open 並帶網址。')
    return session
  }

  async function goto(session, rawUrl) {
    const url = String(rawUrl || '').trim()
    if (!ALLOWED_URL.test(url)) throw fail('BAD_URL', '網址必須以 http:// 或 https:// 開頭')
    session.notice = ''
    touch(session, `前往 ${url.replace(/^https?:\/\//i, '').slice(0, 40)}`)
    // 不等圖片、廣告全部載完（那要好幾秒），內容出來、不再變就能用；連不上時 loadURL 會先失敗
    const wc = session.win.webContents
    let onNavigate
    const shown = new Promise((resolve) => {
      // 上一頁晚到的 dom-ready 不算，換過去之後的才算
      onNavigate = () => wc.once('dom-ready', () => resolve(null))
      wc.once('did-navigate', onNavigate)
    })
    // -3 是被後來的轉址或下載取代，不是連不上
    const loaded = session.win.loadURL(url).then(() => null, (error) => (error?.errno === -3 ? null : error))
    const error = await Promise.race([loaded, shown, pause(12_000)])
    if (!session.win.isDestroyed()) wc.removeListener('did-navigate', onNavigate)
    // 網址本身是檔案：擋掉下載也會算「打不開」，下載的通知晚幾毫秒才到，由 notice 去說
    if (error) await pause(100)
    if (error && !session.notice) throw fail('LOAD_FAILED', `打不開這個網頁（${error.code || '連線失敗'}）`)
    await waitCalm(session, { minMs: 250, maxMs: 5000 })
  }

  /** 等網頁靜下來，最多 `maxMs`；換頁途中問不到就當作還在忙 */
  async function waitCalm(session, { minMs, maxMs }) {
    const started = Date.now()
    let mark = ''
    let since = started
    while (Date.now() - started < maxMs) {
      if (session.win.isDestroyed()) return
      const wc = session.win.webContents
      const pulse = wc.isWaitingForResponse() ? null : await Promise.race([wc.mainFrame.executeJavaScript(PULSE_SCRIPT).catch(() => null), pause(500)])
      const now = Date.now()
      if (!pulse || pulse.busy || pulse.mark !== mark) {
        mark = pulse?.mark || ''
        since = now
      } else if (now - started >= minMs && now - since >= (pulse.empty ? 2000 : 250)) return
      await pause(70)
    }
  }

  /** 按了送出、伺服器還沒回應時，畫面還是舊的那頁：等它換過去；等不到就講明白，免得以為沒按到又按一次 */
  async function settleNavigation(session) {
    const until = Date.now() + SCRIPT_MS
    while (!session.win.isDestroyed() && session.win.webContents.isWaitingForResponse()) {
      if (Date.now() >= until) throw fail('PAGE_BUSY', '還在等網站回應，畫面還沒換過去。剛才的動作已經送出，不要重按，先 wait 幾秒再 observe。')
      await pause(100)
    }
    if (session.win.isDestroyed()) throw fail('CLOSED', '背景瀏覽器已被關閉')
  }

  /**
   * 在網頁裡跑一段程式。`webContents.executeJavaScript` 會等整頁載完才跑，碰到一張卡住的圖就一直等；
   * 走 `mainFrame` 馬上就能跑，並且一定有時限。
   */
  async function inPage(session, script) {
    await settleNavigation(session)
    let timer
    const late = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(fail('PAGE_BUSY', '這個網頁一直沒有回應，等一下再看，或換一個網址。')), SCRIPT_MS)
    })
    try {
      return await Promise.race([session.win.webContents.mainFrame.executeJavaScript(script), late])
    } finally {
      clearTimeout(timer)
    }
  }

  async function locateId(session, id, attr = LIST_ID) {
    const safeId = Number(id)
    if (!Number.isInteger(safeId) || safeId < 1) throw fail('BAD_ID', `無效的元件編號：${id}`)
    const pos = await inPage(session, `(() => {
      const el = document.querySelector('[${attr}="${safeId}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), tag: el.tagName.toLowerCase() };
    })()`)
    if (!pos) throw fail('NO_ELEMENT', `找不到元件 #${safeId}，畫面換過了`)
    return pos
  }

  /** 0..1000 的相對位置換成網頁裡的像素 */
  function spotOf(session, { x, y }) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw fail('NO_TARGET', 'click 要給 id，或 x、y')
    const [width, height] = session.win.getContentSize()
    return { cx: Math.round(x / 1000 * width), cy: Math.round(y / 1000 * height) }
  }

  async function sendClick(wc, x, y) {
    wc.sendInputEvent({ type: 'mouseMove', x, y })
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    await new Promise((r) => setTimeout(r, 25))
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
  }

  async function runOne(session, act) {
    const wc = session.win.webContents
    const op = String(act?.op || '')
    if (op === 'goto') return goto(session, act.url)
    if (op === 'click') {
      const pt = act.id ? await locateId(session, act.id, act.attr) : spotOf(session, act)
      touch(session, act.target ? `點擊「${act.target.slice(0, 18)}」` : act.id ? `點擊元件 #${act.id}` : `點擊 (${pt.cx}, ${pt.cy})`)
      await sendClick(wc, pt.cx, pt.cy)
      await new Promise((r) => setTimeout(r, 70))
      return
    }
    if (op === 'type') {
      if (act.id) {
        const pt = await locateId(session, act.id, act.attr)
        await sendClick(wc, pt.cx, pt.cy)
        await new Promise((r) => setTimeout(r, 20))
      }
      if (act.clear) {
        wc.selectAll()
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
      }
      const text = String(act.text || '')
      touch(session, `輸入「${text.slice(0, 18)}」`)
      if (text) await wc.insertText(text)
      if (act.submit) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
        await new Promise((r) => setTimeout(r, 120))
      }
      return
    }
    if (op === 'key') {
      const { keyCode, modifiers } = keyOfCombo(act.key || 'Enter')
      touch(session, `按下 ${act.key || 'Enter'}`)
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      await new Promise((r) => setTimeout(r, 15))
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
      await new Promise((r) => setTimeout(r, 45))
      return
    }
    if (op === 'scroll') {
      const dy = Math.round(Number(act.dy) || 500)
      touch(session, dy > 0 ? '向下捲動頁面' : '向上捲動頁面')
      await inPage(session, `window.scrollBy(0, ${dy})`)
      await new Promise((r) => setTimeout(r, 60))
      return
    }
    if (op === 'back') {
      if (wc.navigationHistory?.canGoBack?.()) wc.navigationHistory.goBack()
      await new Promise((r) => setTimeout(r, 100))
      return
    }
    if (op === 'wait') {
      await new Promise((r) => setTimeout(r, Math.max(50, Math.min(5000, Number(act.ms) || 400))))
      return
    }
    throw fail('BAD_ACTION', `不支援的背景瀏覽器動作：${op}`)
  }

  async function observe(id = 'default', { withImage = false } = {}) {
    const session = opened(id)
    touch(session, '讀取網頁元件')
    const dom = await inPage(session, SCAN_SCRIPT)
    let imageData = ''
    if (withImage) {
      const img = await session.win.webContents.capturePage()
      if (!img.isEmpty()) {
        const resized = img.getSize().width > 1024 ? img.resize({ width: 1024, quality: 'good' }) : img
        imageData = resized.toJPEG(72).toString('base64')
      }
    }
    const { notice } = session
    session.notice = ''
    return { sessionId: session.id, ...dom, ...(notice ? { notice } : {}), ...(imageData ? { imageData } : {}) }
  }

  async function extract(id = 'default') {
    const session = opened(id)
    touch(session, '擷取網頁文字')
    const data = await inPage(session, EXTRACT_SCRIPT)
    return { sessionId: session.id, ...data }
  }

  async function act(id = 'default', actions = [], { withImage = false } = {}) {
    const list = Array.isArray(actions) ? actions.slice(0, MAX_STEPS) : []
    const session = list[0]?.op === 'goto' ? open(id) : opened(id)
    const stopped = await runSteps(session, list)
    const seen = await observe(session.id, { withImage })
    return stopped ? { stopped, ...seen } : seen
  }

  /** @returns {Promise<string>} 停在半路的原因；全部做完是空的 */
  async function runSteps(session, list) {
    const aim = createAimer({
      look: async () => {
        const { elements, words, url } = await inPage(session, AIM_SCRIPT)
        return { items: elements, words, url }
      }
    })
    // 按下去可能換頁或載入新內容；開網址那步自己等過了
    let moving = false
    const calm = async () => { if (moving) await waitCalm(session, { minMs: 200, maxMs: 3000 }); moving = false }
    for (const [at, step] of list.entries()) {
      if (session.win.isDestroyed()) throw fail('CLOSED', '背景瀏覽器已被關閉')
      try {
        if (step.target) await calm()
        const item = step.target ? (await aim(step)).item : null
        if (step.target && step.op === 'wait') continue
        await runOne(session, item ? { ...step, id: item.id, attr: AIM_ID } : step)
      } catch (error) {
        if (!isLost(error)) throw error
        await calm()
        return stoppedAt(at + 1, error)
      }
      moving = !['goto', 'wait'].includes(step.op)
    }
    await calm()
    return ''
  }

  function close(rawId) {
    const id = keyOf(rawId)
    const s = pool.get(id)
    if (!s) return false
    clearTimeout(s.timer)
    pool.delete(id)
    if (!s.win.isDestroyed()) {
      try { s.win.destroy() } catch { /* ignore */ }
    }
    notify()
    return true
  }

  /** 關掉這個對話（或這個子代理）名下的：名稱就是 `prefix`，或以 `prefix:` 開頭 */
  function closeOwned(prefix) {
    const owner = keyOf(prefix)
    return [...pool.keys()].filter((id) => id === owner || id.startsWith(`${owner}:`)).filter(close).length
  }

  function closeAll() {
    for (const id of [...pool.keys()]) close(id)
    pipOpen = false
    notify()
  }

  function togglePip() {
    pipOpen = !pipOpen
    applyPipLayout()
    return pipOpen
  }

  /** 子母畫面開著時，拍畫面前先收起來 */
  function hideForCapture() {
    return [...pool.values()].map((s) => tuckAway(s.win)).filter(Boolean)
  }

  function list() {
    return [...pool.values()].map((s) => ({
      id: s.id,
      label: s.label,
      status: s.status,
      url: s.win.isDestroyed() ? '' : s.win.webContents.getURL()
    }))
  }

  return { open, observe, extract, act, close, closeOwned, closeAll, togglePip, hideForCapture, isPipOpen: () => pipOpen, list, count: () => pool.size }
}

module.exports = { createCuaBrowserPool }
