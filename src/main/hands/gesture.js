'use strict'

/**
 * 手勢滑鼠的判斷：一張一張的手（`pose.js` 讀好的）進來，吐出滑鼠動作。不碰畫面與鏡頭，node 可以直接跑。
 *
 * 長度一律用「手掌長」當單位，離鏡頭遠近才不會影響手感；
 * 送出去的移動量單位是「螢幕高」，滾輪單位是 Windows 的 120＝一格。
 *
 * 規則照觸控板（docs/axon-page.md）：伸出食指＝移動；拇指按下＝左鍵按住、放開＝放開（所以點擊、連點、拖曳都跟滑鼠一樣）；
 * 食指中指一起伸＝滾動，這時拇指按一下＝右鍵；手張開或握拳＝提起來（游標不動）；打電話手勢＝語音輸入。
 * 拖到一半不輕易放：握拳＝抓著換位置，手跑出鏡頭會等它回來，手碰到鏡頭邊邊游標自己繼續走；張開或拇指放開才放下。
 * 不用捏合：手指正對鏡頭時拇指尖跟食指尖前後疊在一起，看不出有沒有碰到。
 */

/** 食指的四個關節與手掌的五個關節：一起投票決定手移動了多少 */
const FINGER = [5, 6, 7, 8]
const PALM = [0, 5, 9, 13, 17]
/** 某個關節跟大家差超過這麼多（手掌長）＝那一張看錯了，不算它 */
const JUMP = 0.3
/** 每張機率與前一張平滑，兼顧靈敏反應與去抖 */
const TRUST = 0.6
/** 換手勢門檻：5 類機率過半即明確切入，離開時放寬避免邊界抖動 */
const POSE_ON = 0.5
const POSE_OFF = 0.32
/** 開始後要明確變成別的手勢、而且撐一下，才算收起來；按著鍵時更不輕易放 */
const POSE_GONE = 0.7
const GONE_MS = 120
const GONE_PRESSED_MS = 250

/** 拇指扳機：跟這個人平常翹多開比，貼近到這個比例＝按下，離開到這個比例＝放開 */
const PRESS_ON = 0.48
const PRESS_OFF = 0.66
/** 每個人翹得不一樣開，邊用邊學，但不會超出這個範圍（手掌長） */
const WIDE_MIN = 0.45
const WIDE_MAX = 0.8
/** 要先看到拇指離開這麼久，貼下去才算按；拇指本來就貼著的人不會一直被當成按住 */
const READY_MS = 50
/** 按下後手移動超過這麼多（手掌長）才開始拖曳，不然點一下會變成拖一小段 */
const DRAG_START = 0.1
const SCROLL_START = 0.05

const TALK_ON_MS = 250
/** 講到一半手晃一下不能把話切斷，收得慢一點只是多錄一點安靜 */
const TALK_OFF_MS = 400
/** 沒看到手這麼久才算手放下（偶爾漏一張不能把拖曳弄斷） */
const LOST_MS = 180
const LOST_TALKING_MS = 800
/** 拖著東西時手晃出鏡頭：先抓著等它回來 */
const LOST_DRAG_MS = 1500
/** 不見超過這麼久，回來的位置就不能接著算，不然游標會跳 */
const AWAY_MS = 250
/** 拖曳時拇指要離開這麼久才算放開：手動得快，偶爾一張會看錯 */
const DRAG_OFF_MS = 100
/** 抓著換位置：食指伸出來、手慢到這樣（手掌長／秒）撐一下，才接著拖 */
const SETTLED_SPEED = 1
const SETTLED_MS = 60

/** 拖曳時手離鏡頭四邊不到這麼多（手掌長）就開始自己走，再往外 EDGE_DEEP 走到最快 */
const EDGE = 0.5
const EDGE_DEEP = 0.6
/** 一開始就在邊邊的人，要再往外這麼多才算 */
const EDGE_SLACK = 0.3
/** 最快一秒走幾個螢幕高 */
const EDGE_SPEED = 1.6
/** 換手勢的那段移動不是想移游標，要退回去這麼久 */
const REWIND_MS = 230
/** 按下拇指只會輕輕帶到食指 */
const PRESS_REWIND_MS = 130
/** 放開後手指彈開的這段時間游標不動 */
const SETTLE_MS = 140
/** 兩下點擊的間隔；第二下退回第一下的位置，才算得成連點兩下 */
const DOUBLE_MS = 450

/** 兩者差太多時，手只快一點點游標就衝出去，看起來忽快忽慢 */
const GAIN_SLOW = 0.42
const GAIN_FAST = 1
/** 手掌長／秒：慢於前者用慢速、快於後者用快速，中間平滑過渡 */
const SPEED_SLOW = 0.5
const SPEED_FAST = 4
/** 螢幕越多，手揮得快的時候走越遠；慢慢移的手感不變 */
const SWING_SLOW = 2
const SWING_FAST = 6
const BOOST_MOST = 1.8
const ONE_SCREEN = 16 / 9
const LEASH = 0.004
const WHEEL_PER_PALM = 1100
/** 一次至少送四分之一格，太碎有些程式會當成一整格 */
const WHEEL_STEP = 30
const GLIDE_TAU_MS = 325
const GLIDE_MIN = 0.35

const clamp01 = (v) => Math.min(1, Math.max(0, v))
const flat = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
const median = (list) => {
  const sorted = [...list].sort((a, b) => a - b)
  const half = sorted.length >> 1
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

/** 跟著手走的一個點：幾個關節的移動量平均（抖動會互相抵銷），跟大家差太多的那個不算，看錯跳一下不會帶著跑。 */
function createAnchor(ids) {
  let last = null
  let at = null
  return {
    reset() { last = null },
    next(points, size) {
      if (!last) at = { ...points[ids[0]] }
      else {
        const all = ids.map((i) => ({ x: points[i].x - last[i].x, y: points[i].y - last[i].y }))
        const middle = { x: median(all.map((m) => m.x)), y: median(all.map((m) => m.y)) }
        const near = all.filter((m) => flat(m, middle) < JUMP * size)
        const good = near.length ? near : [middle]
        at = good.reduce((p, m) => ({ x: p.x + m.x / good.length, y: p.y + m.y / good.length }), at)
      }
      last = points
      return at
    }
  }
}

/**
 * One Euro 濾波：手慢時重度平滑（不抖）、手快時幾乎不平滑（不拖）。
 * unit 是手掌長：位置留在畫面座標、只有速度換算，手掌長的量測誤差才不會變成游標飄移。
 * @returns {{ next: (p: {x:number,y:number}, t: number, unit?: number) => {x:number,y:number,speed:number}, reset: () => void }}
 */
function createSmoother({ minCutoff = 1.6, beta = 3, speedCutoff = 2 } = {}) {
  let last = null
  const alpha = (cutoff, dt) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt))
  return {
    reset() { last = null },
    next(p, t, unit = 1) {
      if (!last) last = { x: p.x, y: p.y, raw: p, vx: 0, vy: 0, t }
      const dt = Math.max(0.001, (t - last.t) / 1000)
      const av = alpha(speedCutoff, dt)
      const vx = last.vx + av * ((p.x - last.raw.x) / dt - last.vx)
      const vy = last.vy + av * ((p.y - last.raw.y) / dt - last.vy)
      const speed = Math.hypot(vx, vy) / unit
      const a = alpha(minCutoff + beta * speed, dt)
      last = { x: last.x + a * (p.x - last.x), y: last.y + a * (p.y - last.y), raw: p, vx, vy, t }
      return { x: last.x, y: last.y, speed }
    }
  }
}

const ramp = (v, from, to) => {
  const k = clamp01((v - from) / (to - from))
  return k * k * (3 - 2 * k)
}

/** reach＝所有螢幕合起來有幾個螢幕高那麼寬 */
const gainAt = (speed, reach) => {
  const boost = Math.min(BOOST_MOST, Math.max(1, Math.sqrt(reach / ONE_SCREEN)))
  return (GAIN_SLOW + (GAIN_FAST - GAIN_SLOW) * ramp(speed, SPEED_SLOW, SPEED_FAST)) * (1 + (boost - 1) * ramp(speed, SWING_SLOW, SWING_FAST))
}

/** 位置 → 位移：濾波、死區、依快慢放大。anchor 換人（指尖 ↔ 手掌）時要 reset，才不會跳 */
function createTracker() {
  const smoother = createSmoother()
  let held = null
  return {
    reset() { smoother.reset(); held = null },
    /** @returns {{ x: number, y: number, speed: number }} 手掌長為單位的位移 */
    step(p, t, unit) {
      const now = smoother.next(p, t, unit)
      held ||= { x: now.x, y: now.y }
      const dx = now.x - held.x
      const dy = now.y - held.y
      const far = Math.hypot(dx, dy) / unit
      const k = far > LEASH ? (far - LEASH) / far : 0
      held = { x: held.x + dx * k, y: held.y + dy * k }
      return { x: dx * k / unit, y: dy * k / unit, speed: now.speed }
    }
  }
}

/** 不知道畫面多大：手永遠碰不到邊 */
const NOWHERE = { left: Infinity, right: Infinity, top: Infinity, bottom: Infinity }

/** 手離鏡頭四邊還有幾個手掌長（畫面高是 1） */
function roomAround(points, width, size) {
  const [xs, ys] = [points.map((p) => p.x), points.map((p) => p.y)]
  return { left: Math.min(...xs) / size, right: (width - Math.max(...xs)) / size, top: Math.min(...ys) / size, bottom: (1 - Math.max(...ys)) / size }
}

/** 拇指扳機：餵拇指離食指多遠，回傳現在按著沒有 */
function createTrigger() {
  let wide = WIDE_MIN
  let near = null
  let readyAt = 0
  let openAt = 0
  let down = false
  return {
    get down() { return down },
    /** 按著，但拇指好像離開了，還在等確定 */
    get opening() { return down && openAt > 0 },
    /** 手離開畫面：重新等拇指離開，但記得這個人翹多開 */
    reset() { near = null; readyAt = openAt = 0; down = false },
    /** 換好位置接著拖：當作還按著，拇指在哪重新看 */
    resume() { near = null; readyAt = openAt = 0; down = true },
    /** hold＝拇指要離開多久才算放開 */
    next(distance, t, hold = 0) {
      near = near === null ? distance : near + 0.6 * (distance - near)
      if (!down) wide = Math.min(WIDE_MAX, Math.max(WIDE_MIN, wide + (near > wide ? 0.2 : 0.01) * (near - wide)))
      const open = near > PRESS_OFF * wide
      openAt = open ? openAt || t : 0
      if (open) {
        if (!down || t - openAt >= hold) { down = false; readyAt ||= t }
      } else if (!down && near < PRESS_ON * wide && readyAt) {
        down = t - readyAt >= READY_MS
        readyAt = 0
      }
      return down
    }
  }
}

/**
 * @param {{ speed?: number, reach?: number }} [options] speed＝游標快慢倍數；reach＝所有螢幕合起來有幾個螢幕高那麼寬
 */
function createGestures(options = {}) {
  let config = { speed: 1, reach: ONE_SCREEN, ...options }
  const tracker = createTracker()
  const finger = createAnchor(FINGER)
  const palm = createAnchor(PALM)
  const trigger = createTrigger()
  /** @type {'none'|'lift'|'point'|'press'|'drag'|'scroll'|'right'|'talk'} */
  let state = 'none'
  let seenAt = 0
  let size = 0
  /** @type {Record<string, number> | null} 這幾張平均下來的手勢機率 */
  let pose = null
  let settleUntil = 0
  let goneSince = 0
  let talkSince = 0
  let quietSince = 0
  /** 按下或開始滾動時手的位置 */
  let from = null
  let axis = ''
  let clickedAt = -Infinity
  /** 拖到一半抓著換位置：鍵還按著，游標不動 */
  let paused = false
  let settledSince = 0
  /** 手離鏡頭四邊剩這麼多就開始自己走 */
  let edge = NOWHERE
  /** 上一張 */
  let last = { at: null, t: 0 }
  let moves = []
  let wheelRest = 0
  let wheelLog = []
  let glide = null

  function enter(next) {
    state = next
    goneSince = 0
    paused = false
    tracker.reset()
  }

  function startDrag(f) {
    enter('drag')
    edge = Object.fromEntries(Object.entries(f.room).map(([side, room]) => [side, Math.min(EDGE, room - EDGE_SLACK)]))
  }

  /** 手碰到鏡頭邊邊時游標自己往那邊走多少（螢幕高），手就不用伸出畫面 */
  function push({ room }, t) {
    if (state !== 'drag') return { x: 0, y: 0 }
    const near = (side) => ramp(edge[side] - room[side], 0, EDGE_DEEP)
    const far = EDGE_SPEED * config.speed * Math.min(100, t - last.t) / 1000
    return { x: (near('right') - near('left')) * far, y: (near('bottom') - near('top')) * far }
  }

  function rewind(since) {
    const back = moves.filter((m) => m.t > since).reduce((s, m) => ({ x: s.x + m.x, y: s.y + m.y }), { x: 0, y: 0 })
    moves = []
    return back.x || back.y ? [{ type: 'move', dx: -back.x, dy: -back.y, now: true }] : []
  }

  function wheel(amount) {
    wheelRest += amount
    const whole = Math.trunc(wheelRest / WHEEL_STEP) * WHEEL_STEP
    if (!whole) return []
    wheelRest -= whole
    // 手往上，內容跟著往上（跟手機一樣）；橫向的 Windows 正負相反
    return [axis === 'y' ? { type: 'wheel', dy: whole, dx: 0 } : { type: 'wheel', dy: 0, dx: -whole }]
  }

  function travel(f, t) {
    const step = tracker.step(f.at, t, size)
    const gain = gainAt(step.speed, config.reach) * config.speed
    const extra = push(f, t)
    const move = { dx: step.x * gain + extra.x, dy: step.y * gain + extra.y }
    if (!move.dx && !move.dy) return []
    moves = [...moves.filter((m) => t - m.t < DOUBLE_MS), { x: move.dx, y: move.dy, t }]
    return [{ type: 'move', ...move }]
  }

  function startPoint(t) {
    enter('point')
    // 剛伸出來的手指還在動，等它停
    settleUntil = t + SETTLE_MS
    return []
  }

  function startScroll(f, t) {
    const back = state === 'point' ? rewind(t - REWIND_MS) : []
    enter('scroll')
    from = f.palm
    axis = ''
    glide = null
    wheelRest = 0
    wheelLog = []
    return back
  }

  function startPress(f, t) {
    // 還在滑行時按一下是「停住」，不是點擊（跟手機一樣）
    if (glide) { glide = null; return [] }
    const back = rewind(t - clickedAt < DOUBLE_MS ? clickedAt : t - PRESS_REWIND_MS)
    enter('press')
    from = f.at
    return [...back, { type: 'down' }]
  }

  function release(t) {
    if (state === 'press') { clickedAt = t; moves = [] }
    startPoint(t)
    return [{ type: 'up' }]
  }

  function startGlide(t) {
    const span = wheelLog.length > 1 ? t - wheelLog[0].t : 0
    const speed = span ? wheelLog.reduce((s, w) => s + w.amount, 0) / span : 0
    glide = Math.abs(speed) > GLIDE_MIN ? { speed, t } : null
  }

  /** 手張開或握拳撐一下才算提起來；歪一下、看不清楚都繼續跟 */
  function gone(t) {
    const away = Math.max(pose.open, pose.fist, pose.call) > POSE_GONE
    goneSince = away ? goneSince || t : 0
    return away && t - goneSince >= (state === 'press' || state === 'drag' ? GONE_PRESSED_MS : GONE_MS)
  }

  /** 換手勢提起來：按著的鍵要放開，滾動要滑行 */
  function lift(t) {
    const was = state
    const back = was === 'point' ? rewind(goneSince - REWIND_MS) : []
    if (was === 'scroll') startGlide(t)
    enter('lift')
    return was === 'press' || was === 'drag' ? [{ type: 'up' }] : back
  }

  /** 鍵還按著、游標不動，等手換好位置 */
  function hold() {
    enter('drag')
    paused = true
    settledSince = 0
    last = { at: null, t: 0 }
    finger.reset()
    palm.reset()
  }

  /** 拖到一半握拳：抓著不放，手移回來再伸出食指就接著拖 */
  function grab() {
    const back = rewind(goneSince - REWIND_MS)
    hold()
    return back
  }

  function whilePaused(f, t) {
    if (pose.open > POSE_GONE) {
      goneSince ||= t
      return t - goneSince >= GONE_PRESSED_MS ? lift(t) : []
    }
    goneSince = 0
    const speed = last.at ? flat(f.at, last.at) / size / Math.max(0.001, (t - last.t) / 1000) : Infinity
    settledSince = pose.point > POSE_ON && speed < SETTLED_SPEED ? settledSince || t : 0
    if (settledSince && t - settledSince >= SETTLED_MS) {
      trigger.resume()
      startDrag(f)
    }
    return []
  }

  /** 打電話手勢撐一下才開始錄，收掉一下才結束；沒在管語音時回 null */
  function talk(t) {
    if (state === 'talk') {
      quietSince = pose.call < POSE_OFF ? quietSince || t : 0
      if (!quietSince || t - quietSince < TALK_OFF_MS) return []
      enter('lift')
      return [{ type: 'talk', on: false }]
    }
    talkSince = state === 'lift' && pose.call > POSE_ON ? talkSince || t : 0
    if (!talkSince || t - talkSince < TALK_ON_MS) return null
    talkSince = quietSince = 0
    enter('talk')
    return [{ type: 'talk', on: true }]
  }

  function whilePoint(f, t, pressed) {
    if (pressed) return startPress(f, t)
    if (pose.two > POSE_ON) return startScroll(f, t)
    if (t < settleUntil) { tracker.reset(); return [] }
    return travel(f, t)
  }

  function whilePress(f, t) {
    if (!trigger.down) return release(t)
    if (state === 'press') {
      if (flat(f.at, from) < DRAG_START * size) return []
      startDrag(f)
    }
    // 拇指好像放開了：停在這裡等確定，放下時才不會帶歪；看錯的話下一張會補上
    return trigger.opening ? [] : travel(f, t)
  }

  function whileScroll(f, t, pressed) {
    if (state === 'right') {
      if (!trigger.down) { enter('scroll'); from = f.palm; axis = '' }
      return []
    }
    if (pressed) {
      enter('right')
      return [{ type: 'click', button: 'right' }]
    }
    if (pose.two < POSE_OFF && pose.point > POSE_ON) {
      startGlide(t)
      return startPoint(t)
    }
    if (!axis) {
      const [dx, dy] = [Math.abs(f.palm.x - from.x), Math.abs(f.palm.y - from.y)]
      if (Math.max(dx, dy) < SCROLL_START * size) return []
      axis = dx > dy * 1.5 ? 'x' : 'y'
    }
    const amount = tracker.step(f.palm, t, size)[axis] * WHEEL_PER_PALM * config.speed
    wheelLog = [...wheelLog.filter((w) => t - w.t < 100), { amount, t }]
    return wheel(amount)
  }

  function see(hand, t, width) {
    // 手掌長慢慢跟：每一張都照當下的量會讓位置跟著呼吸一起抖
    size = size ? size + 0.05 * (hand.size - size) : hand.size
    const before = pose || hand.pose
    pose = Object.fromEntries(Object.entries(hand.pose).map(([name, p]) => [name, before[name] + TRUST * (p - before[name])]))
    const f = { palm: palm.next(hand.points, size), at: finger.next(hand.points, size), room: width ? roomAround(hand.points, width, size) : NOWHERE }
    const actions = decide(f, hand, t)
    last = { at: f.at, t }
    return actions
  }

  function decide(f, hand, t) {
    const talking = talk(t)
    if (talking) return talking
    if (state === 'none' || state === 'lift') {
      state = 'lift'
      // 拇指要在手指伸出來之後才開始算
      trigger.reset()
      if (pose.two > POSE_ON) return startScroll(f, t)
      return pose.point > POSE_ON ? startPoint(t) : []
    }
    if (paused) return whilePaused(f, t)
    if (gone(t)) return state === 'drag' && pose.open <= POSE_GONE ? grab() : lift(t)
    const wasDown = trigger.down
    // 握拳時拇指也會掃過食指，那不是按
    const closing = Math.max(pose.fist, hand.pose.fist) > POSE_OFF
    const pressed = trigger.next(hand.thumb, t, state === 'drag' ? DRAG_OFF_MS : 0) && !wasDown && !closing
    if (state === 'point') return whilePoint(f, t, pressed)
    return state === 'press' || state === 'drag' ? whilePress(f, t) : whileScroll(f, t, pressed)
  }

  function stop() {
    const was = state
    enter('none')
    talkSince = quietSince = 0
    moves = []
    pose = null
    finger.reset()
    palm.reset()
    trigger.reset()
    if (was === 'press' || was === 'drag') return [{ type: 'up' }]
    return was === 'talk' ? [{ type: 'talk', on: false }] : []
  }

  return {
    configure(patch) { config = { ...config, ...patch }; tracker.reset() },
    /** 多一個 hold：拖到一半抓著換位置 */
    get state() { return paused ? 'hold' : state },
    /** 現在看成什麼手勢、多確定（頁面上顯示用） */
    get pose() { return pose },
    /**
     * @param {ReturnType<typeof import('./pose').readHand> | null} f 沒看到手給 null
     * @param {number} t 毫秒
     * @param {number} [width] 鏡頭畫面多寬（跟 f 的座標同單位）；沒給就不管手有沒有碰到邊邊
     */
    update(f, t, width) {
      if (state === 'drag' && !paused && t - seenAt > AWAY_MS) hold()
      if (f) {
        // 手消失過一陣子再回來：從現在的位置重新開始，不能跳
        if (state === 'none') { size = 0; tracker.reset() }
        seenAt = t
        return see(f, t, width)
      }
      const patience = { talk: LOST_TALKING_MS, drag: LOST_DRAG_MS }[state] || LOST_MS
      return state !== 'none' && t - seenAt > patience ? stop() : []
    },
    get gliding() { return Boolean(glide) },
    /** 放手後的滑行，滑行中每 16 毫秒叫一次 */
    coast(t) {
      if (!glide) return []
      const dt = t - glide.t
      const amount = glide.speed * dt
      const speed = glide.speed * Math.exp(-dt / GLIDE_TAU_MS)
      glide = Math.abs(speed) < GLIDE_MIN / 4 ? null : { speed, t }
      return wheel(amount)
    },
    /** 真滑鼠接手或使用者喊停：全部放掉 */
    reset() { glide = null; return stop() }
  }
}

module.exports = { createGestures }
