'use strict'

/**
 * 手的 21 點 → 這隻手在做什麼（指／兩指／拳／張開／打電話），以及拇指離食指多遠（扳機）。
 *
 * thumb＝拇指尖到食指第一節的距離（幾個手掌長）：翹著約 0.5 以上，貼下去約 0.13，指尖朝哪邊都差不多。
 * 不用「食指伸多直」這類門檻：手指正對鏡頭時食指看起來只剩一小截，怎麼調都會認錯。
 * 改用兩層小網路（約兩千個參數，`pose-net.json`），拿真人照片與各種角度的合成手勢訓練，做法見 docs/axon-page.md。
 */

const NET = require('./pose-net.json')

const POSES = ['point', 'two', 'fist', 'open', 'call']
const WRIST = 0
const THUMB_TIP = 4
const INDEX_ROOT = 5
const INDEX_JOINT = 6
const MIDDLE_ROOT = 9
const PINKY_ROOT = 17
const KNUCKLES = [INDEX_ROOT, MIDDLE_ROOT, 13, PINKY_ROOT]
/** 餵給網路的兩點距離；順序跟訓練時一樣，不能動 */
const PAIRS = [[4, 8], [4, 12], [8, 12], [5, 8], [9, 12], [13, 16], [17, 20], [0, 8], [4, 6], [4, 7], [3, 8], [4, 10], [8, 10], [8, 14], [6, 8], [4, 5]]
/** 兩張之間手掌中心移動不超過幾個手掌長，才算同一隻手；每漏看一張，它可能又多跑這麼多 */
const SAME_HAND = 1.2
const STRAY = 0.5

const flat = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)

/** 一點到一段線最近的距離 */
function toSegment(p, a, b) {
  const [dx, dy] = [b.x - a.x, b.y - a.y]
  const k = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1e-9)))
  return flat(p, { x: a.x + k * dx, y: a.y + k * dy })
}

function center(points, ids) {
  const sum = ids.reduce((s, i) => ({ x: s.x + points[i].x, y: s.y + points[i].y }), { x: 0, y: 0 })
  return { x: sum.x / ids.length, y: sum.y / ids.length }
}

/** 手掌多大。手朝前時手腕到指根會縮短，所以幾個方向取最大的 */
const palmSize = (p) => Math.max(
  flat(p[WRIST], p[MIDDLE_ROOT]), 1.3 * flat(p[INDEX_ROOT], p[PINKY_ROOT]), flat(p[WRIST], p[INDEX_ROOT]), flat(p[WRIST], p[PINKY_ROOT]), 1e-6
)

const layer = (input, weights, bias) => bias.map((b, row) => input.reduce((sum, v, i) => sum + v * weights[row * input.length + i], b))

/** @returns {Record<string, number>} 每種手勢的機率 */
function classify(points, size) {
  const middle = center(points, KNUCKLES)
  const raw = [
    ...points.flatMap((p) => [(p.x - middle.x) / size, (p.y - middle.y) / size]),
    ...PAIRS.map(([a, b]) => flat(points[a], points[b]) / size)
  ]
  const input = raw.map((v, i) => (v - NET.mean[i]) / NET.std[i])
  const out = layer(layer(input, NET.w1, NET.b1).map((v) => Math.max(0, v)), NET.w2, NET.b2)
  const top = Math.max(...out)
  const odds = out.map((v) => Math.exp(v - top))
  const total = odds.reduce((sum, v) => sum + v, 0)
  return Object.fromEntries(POSES.map((name, i) => [name, odds[i] / total]))
}

/** @param {number[]} flatPoints x、y、可信度輪流排，共 63 個 */
function readHand(flatPoints) {
  const points = Array.from({ length: 21 }, (_, i) => ({ x: flatPoints[i * 3], y: flatPoints[i * 3 + 1] }))
  const size = palmSize(points)
  return {
    points,
    size,
    pose: classify(points, size),
    thumb: toSegment(points[THUMB_TIP], points[INDEX_ROOT], points[INDEX_JOINT]) / size
  }
}

/**
 * 鏡頭裡可能有兩隻手：一直跟同一隻；那隻沒在做事、另一隻伸出食指時才換過去。
 * @returns {(hands: ReturnType<typeof readHand>[], busy: boolean) => ReturnType<typeof readHand> | null}
 */
function createPicker() {
  let at = null
  let missed = 0
  return (hands, busy) => {
    const far = (h) => flat(center(h.points, KNUCKLES), at) / h.size
    const nearest = at && [...hands].sort((a, b) => far(a) - far(b))[0]
    const same = nearest && far(nearest) < SAME_HAND + STRAY * missed ? nearest : null
    const pointing = hands.find((h) => h.pose.point + h.pose.two > 0.7)
    const picked = busy ? same : pointing || same || hands[0]
    if (picked) at = center(picked.points, KNUCKLES)
    missed = picked ? 0 : missed + 1
    return picked || null
  }
}

module.exports = { readHand, classify, palmSize, createPicker }
