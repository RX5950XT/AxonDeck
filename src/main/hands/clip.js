'use strict'

/**
 * 「錄我的手」：照順序請使用者比每個手勢，引擎把畫面與認到的結果存下來，認錯時才有真的資料可以修。
 * 只留最近一次、只存在這台電腦，使用者可以隨時刪掉。
 */

const fs = require('fs')
const path = require('path')
const { removeTreeSync } = require('../safe-rm')

const STEP_MS = 4000
/** 名稱會寫進 steps.json 當標準答案；away 用來抓臉、脖子被當成手 */
const STEPS = [
  ['point', '食指指著螢幕，拇指翹起來，慢慢畫圈'],
  ['press', '手停住，拇指按下、放開，重複幾次'],
  ['two', '食指中指一起伸，上下移動'],
  ['open', '手張開，左右晃一晃'],
  ['fist', '握拳，左右晃一晃'],
  ['call', '打電話手勢，拇指小指伸出來'],
  ['away', '手放下，看著螢幕就好']
]

/** @param {{ dir: string, send: (dir?: string) => void, onStep: () => void }} options send＝叫引擎開始（給資料夾）或停 */
function createClip({ dir, send, onStep }) {
  let step = -1
  let timer = null

  function next() {
    step += 1
    if (step < STEPS.length) timer = setTimeout(next, STEP_MS)
    else finish()
    onStep()
  }

  function finish() {
    clearTimeout(timer)
    step = -1
    send()
  }

  return {
    length: STEP_MS * STEPS.length,
    get saved() { return fs.existsSync(path.join(dir, 'steps.json')) },
    /** 現在請他比什麼；沒在錄是 null */
    get now() { return step < 0 ? null : { text: STEPS[step][1], step: step + 1, steps: STEPS.length } },
    start() {
      removeTreeSync(dir)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'steps.json'), JSON.stringify(STEPS.map(([name], i) => ({ name, from: i * STEP_MS, to: (i + 1) * STEP_MS }))))
      send(dir)
      next()
    },
    cancel() { if (step >= 0) finish() },
    forget() { removeTreeSync(dir) }
  }
}

module.exports = { createClip }
