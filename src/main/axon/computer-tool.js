'use strict'

/**
 * 操控電腦的那一個工具：背景網頁（web_*）、隱藏桌面（desktop_*）、已開著的視窗（bg_*）、使用者眼前的畫面（fg_*）。
 * 給模型看的步驟寫法四種都一樣（op、id、key、down），各引擎自己的寫法在這裡換。
 */

const { isDarwin, isLinux, isWindows } = require('../platform')
const { HAS_HIDDEN_DESKTOP, HIDDEN_DESKTOP, HIDDEN_DESKTOP_TIP } = require('./scope')
const { MAX_STEPS } = require('./target')
const { text, params, string } = require('./tool-kit')

const WEB = ['open', 'act', 'observe', 'extract', 'list', 'close'].map((name) => `web_${name}`)
const HIDDEN = HAS_HIDDEN_DESKTOP ? ['desktop_launch', 'desktop_act', 'desktop_observe', 'desktop_windows', 'desktop_list', 'desktop_create', 'desktop_close'] : []
const OPS = ['click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'set_value', 'invoke', 'key', 'move', 'focus', 'goto', 'back', 'wait']

/** 沒有「按哪裡」的動作，給了 target 也不看 */
const AIMED = new Set(['click', 'double_click', 'right_click', 'middle_click', 'scroll', 'type', 'set_value', 'invoke', 'move', 'wait'])

const CHAIN = '來回一次要好幾秒，所以一次送越多步越好，不要一頁送一次：看得到的用 id，還沒看到的頁用 target 寫畫面上會有的字。使用者講過要選什麼、填什麼，就照他講的一路寫到底，不用先看到那一頁，例如 [點 id 3, 點 target「下一步」, 點 target「素食」, 點 target「下一步」, 點 target「2 人」]。target 會等那個東西出現才做；猜錯不會亂按，只會停在那一步（stopped）並回傳當時的畫面，接著做就好，前面做完的不要重做。要看了才能決定的（比價、挑選），以及付款、刪除這類收不回來的，才停下來先看。'

const DESCRIPTION = `操控電腦。只在使用者要你操作、玩遊戲，或用檔案、指令、web、axondeck 都做不到時才用。直接用，不用先 screen look。由上往下挑第一個做得到的：
- web_open／web_act／web_observe／web_extract／web_list／web_close：隱藏的背景瀏覽器，不碰使用者的滑鼠，最多 7 個分頁（session_id 不同就是不同分頁）。填表、點按、讀動態網頁用它。平常只回元件清單，要看版面才 with_image=true；做完 web_close
${HAS_HIDDEN_DESKTOP ? `- desktop_launch → desktop_act → desktop_close：${HIDDEN_DESKTOP}，把程式開在使用者看不見的地方，最多 4 張。desktop_launch 會自己建桌面、等視窗出來並回畫面${HIDDEN_DESKTOP_TIP && `；${HIDDEN_DESKTOP_TIP}`}\n` : ''}- list_windows → bg_observe → bg_act：操作已經開著的視窗，不搶滑鼠。優先 invoke、set_value；編輯區是 document 或 edit
- fg_act／fg_observe／fg_stop：真的動使用者的滑鼠鍵盤，要他明確要求才用${isLinux ? '；Wayland 桌面不能用' : ''}。開網站直接給 url（他平常的瀏覽器，已登入）。使用者一碰滑鼠鍵盤就停手，回報 USER_ABORTED
每次 act 做完都會等畫面穩定，回傳新的畫面與編號：直接接著下一個 act，中間不要再 observe，也不要用 wait 等載入。
${CHAIN}`

const STEP = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: OPS, description: 'invoke＝按下元件、set_value＝換掉欄位內容、focus＝把標題含 title 的視窗叫到前面（fg）、goto 與 back 是網頁的' },
    id: { type: 'integer', minimum: 1, description: '最近一次清單的元件編號（fg 要一起給 image）' },
    target: string('用字指定，代替 id：按鈕或連結上的字、欄位的名稱，照畫面寫。還沒出現的也能先寫；wait 給它就是等它出現'),
    nth: { type: 'integer', minimum: 1, description: '同樣的 target 有好幾個時，第幾個' },
    x: { type: 'number', description: '沒有編號才用：整張畫面當成 0..1000 的橫座標' },
    y: { type: 'number', description: '縱座標，0..1000' },
    x1: { type: 'number', description: 'drag 起點' }, y1: { type: 'number' }, x2: { type: 'number', description: 'drag 終點' }, y2: { type: 'number' },
    down: { type: 'number', description: 'scroll 往下幾格，往上填負的' },
    right: { type: 'number', description: 'scroll 往右幾格（fg）' },
    text: string('type、set_value 的字'),
    clear: { type: 'boolean', description: 'type 前先清空' }, submit: { type: 'boolean', description: 'type 完按 Enter' },
    key: string(`按鍵或組合鍵：${isDarwin ? 'Enter、Cmd+C、Cmd+Tab（macOS 多半是 Cmd，不是 Ctrl）' : 'Enter、Ctrl+C、Alt+Tab、F5'}`),
    title: string('focus 用：視窗標題的一部分'), url: string('goto 用'), label: string('這一步在做什麼'),
    ms: { type: 'integer', minimum: 20, maximum: 5000, description: 'wait 用' }
  },
  required: ['op'],
  additionalProperties: false
}

/* ── 步驟換成各引擎的寫法 ── */

const WEB_OPS = { invoke: 'click', set_value: 'type' }
const tidy = ({ target, nth, ...step }) => (target && AIMED.has(step.op) ? { ...step, target, nth, id: undefined } : step)
const web = ({ op, down, key, ...rest }) => ({
  ...rest, op: WEB_OPS[op] || op,
  ...(op === 'scroll' ? { dy: Math.round((down ?? 5) * 100) } : {}),
  ...(op === 'set_value' ? { clear: true } : {}),
  ...(key ? { key } : {})
})
const FG_OPS = { invoke: 'click', set_value: 'type' }
const foreground = ({ op, down, right, key, ...rest }) => ({
  ...rest, op: FG_OPS[op] || op,
  ...(op === 'scroll' ? { dy: -Math.round(down ?? (right ? 0 : 3)), dx: Math.round(right || 0) } : {}),
  ...(op === 'set_value' ? { clear: true } : {}),
  ...(key ? { combo: key } : {})
})
const BG_OPS = { right_click: 'rclick' }
const background = ({ op, key, ...rest }) => ({ ...rest, op: BG_OPS[op] || op, ...(key ? { combo: key } : {}) })

/* ── 畫面換成給模型看的字 ── */

const rowsOf = (items = []) => items.map(({ id, kind, name }) => `${id} ${kind} ${name || '（無名稱）'}`).join('\n')

function foregroundText({ screen, totalScreens, items, settled, front }) {
  const notes = [
    settled === false ? '畫面還在載入或變動，需要的東西還沒出現就再 fg_observe 一次。' : '',
    front ? `最前面的視窗是「${front.title}」${front.screen && front.screen !== screen ? `，在螢幕${front.screen}，不在這張圖裡` : ''}。` : ''
  ].join('')
  const rows = rowsOf(items)
  return `螢幕${screen}（共 ${totalScreens} 塊），圖名 %圖名%。${notes}${rows ? `\n按得到的東西（下一次 fg_act 給這個 image 與 id 就能點，不用再看一次）：\n${rows}` : '沒有按鈕清單，用 0..1000 相對座標點。'}`
}

function windowText({ desktop, hwnd, title, items, note }) {
  const hidden = Boolean(desktop)
  const act = hidden ? 'desktop_act' : 'bg_act'
  const none = `（${note || `沒有${isWindows ? ' UIA ' : '可編號的'}元件`}，可用 ${act} 的 click 搭配相對座標${hidden ? '' : '或改用 fg_act'}）`
  return `${hidden ? `隱藏桌面「${desktop}」視窗` : '背景視窗'}「${title}」(hwnd=${hwnd})，圖名 %圖名%。\n互動元件（用 ${act} 的 invoke／set_value 填 id 操作）：\n${rowsOf(items) || none}`
}

/** 前景動作用編號時，換成那張截圖上的位置 */
async function aim(args, actions, readShot) {
  // 沒有圖就不知道編號是哪裡，原生端會直接點在滑鼠現在的位置
  const lost = !args.image && actions.find((act) => act.id && !(Number.isFinite(act.x) && Number.isFinite(act.y)))
  if (lost) throw new Error(`動作用了編號 ${lost.id}，要一起給 image（那份清單的圖名），或改給 x、y。這一串都還沒做。`)
  if (!args.image || !readShot) return { ...args, actions }
  const { about } = await readShot(args.image).catch(() => { throw new Error(`找不到截圖 ${args.image}`) })
  if (!about?.rect) throw new Error(`${args.image} 缺少螢幕座標，請先 fg_observe。`)
  const items = Array.isArray(about.items) ? about.items : []
  return {
    ...args, rect: about.rect,
    actions: actions.map((act) => {
      if (!act.id) return act
      const box = items[Number(act.id) - 1]?.box
      if (!Array.isArray(box) || box.length !== 4) throw new Error(`截圖 ${args.image} 找不到編號 ${act.id}`)
      return { ...act, x: Math.round((box[0] + box[2]) / 2), y: Math.round((box[1] + box[3]) / 2) }
    })
  }
}

/**
 * @param {{ rpc: (method: string, args: object, signal?: AbortSignal) => Promise<any>, showShot: (words: string, shot: any) => Promise<any>,
 *   readShot?: (image: string) => Promise<{ about: any }>, only?: 'web' }} deps `only: 'web'`＝子代理只能用背景瀏覽器
 */
function createComputerTool({ rpc, showShot, readShot, only }) {
  async function onWeb({ action, actions = [], ...args }, signal) {
    const res = await rpc('cuaBrowser', { ...args, action: action.slice(4), actions: actions.map(tidy).map(web) }, signal)
    if (!res || typeof res !== 'object') return text(String(res ?? ''))
    const { imageData, ...meta } = res
    const words = { type: 'text', text: JSON.stringify(meta) }
    return { content: imageData ? [words, { type: 'image', data: imageData, mimeType: 'image/jpeg' }] : [words], details: {} }
  }
  async function onDesktop(args, signal) {
    const { action, actions = [] } = args
    const payload = action === 'fg_act' ? await aim(args, actions.map(tidy).map(foreground), readShot) : { ...args, actions: actions.map(tidy).map(background) }
    const res = await rpc('cuaDesktop', payload, signal)
    if (action === 'fg_observe') return showShot(foregroundText(res), res)
    const { afterShot, after, ...done } = res || {}
    if (afterShot) return showShot(`${JSON.stringify(done)}\n做完之後的畫面：${foregroundText(afterShot)}`, afterShot)
    if (after) return showShot(`${JSON.stringify(done)}\n做完之後：${windowText(after)}`, after)
    if (['bg_observe', 'desktop_observe'].includes(action)) return showShot(windowText(res), res)
    return text(typeof res === 'string' ? res : JSON.stringify(res))
  }
  const actions = { type: 'array', maxItems: MAX_STEPS, items: STEP, description: '各種 act 要做的步驟。一次寫好幾頁，還沒看到的用 target' }
  const shared = {
    session_id: string('web_*：分頁代號，不給就用自己的那一個'),
    url: string('web_open，或 fg_act 要開的網址（fg_act 給了 url 就不要同時給 actions）'),
    with_image: { type: 'boolean', description: '要不要附截圖：web_* 預設不附，其他預設附' }
  }
  return {
    name: 'computer',
    label: '操控電腦',
    description: only === 'web' ? `隱藏的背景瀏覽器，不碰使用者的滑鼠。填表、點按、讀動態網頁用它；每次 web_act 做完會回傳新的元件清單，要看版面才 with_image=true。${CHAIN}` : DESCRIPTION,
    parameters: params({
      action: { type: 'string', enum: only === 'web' ? WEB : [...WEB, ...HIDDEN, 'list_windows', 'bg_observe', 'bg_act', 'fg_observe', 'fg_act', 'fg_stop'] },
      actions,
      ...shared,
      ...(only === 'web' ? {} : {
        ...(HAS_HIDDEN_DESKTOP ? {
          desktop: string('desktop_*：桌面代號，例如 desk1'),
          command: string(`desktop_launch 要開的程式，例如 ${isWindows ? 'notepad.exe' : 'gnome-text-editor'}`),
          args: string('desktop_launch 的啟動參數')
        } : {}),
        hwnd: { type: 'integer', description: '視窗代號，list_windows 或上一次的畫面有寫' },
        image: string('fg_act 用編號時要給：那份清單的圖名'),
        screen: string('fg_*：螢幕1、左邊螢幕、主螢幕；不給就是使用者正在看的'),
        summary: string('fg_act：這一步在做什麼，會顯示在使用者的螢幕上'),
        keep_open: { type: 'boolean', description: 'fg_act：接著還要做就 true，最後一步 false' },
        with_elements: { type: 'boolean', description: 'fg_observe：要不要按鈕清單，預設要' },
        observe_after: { type: 'boolean', description: '做完要不要回傳新畫面，預設要' }
      })
    }, ['action']),
    execute: (_id, args, signal) => (args.action.startsWith('web_') ? onWeb(args, signal) : onDesktop(args, signal))
  }
}

module.exports = { createComputerTool }
