'use strict'

const { isStep } = require('./pace')

/**
 * 操作電腦、手機時每一步都附截圖，舊的早就不是現在的樣子，帶著只會越做越慢。送出去前只留最近幾張；紀錄檔與畫面不動。
 * 一批一批拿掉：每一步都拿掉一張的話，前面的內容每次都不同，供應商的快取就一直用不到。
 */

const KEEP = 4
const BATCH = 4
const GONE = Object.freeze({ type: 'text', text: '（這張舊畫面已經拿掉）' })

const hasImage = (message) => message.content.some((part) => part.type === 'image')

/** @param {any[]} messages @returns {any[]} 沒有要拿掉的就回原本那一份 */
function dropOldShots(messages) {
  const steps = new Set(messages.flatMap((message) => (message.role !== 'assistant' ? [] : message.content
    .filter((part) => part.type === 'toolCall' && isStep(part.name, part.arguments)).map((part) => part.id))))
  const shots = messages.filter((message) => message.role === 'toolResult' && steps.has(message.toolCallId) && hasImage(message))
  const count = Math.floor(Math.max(0, shots.length - KEEP) / BATCH) * BATCH
  if (!count) return messages
  const old = new Set(shots.slice(0, count))
  return messages.map((message) => (old.has(message) ? { ...message, content: message.content.map((part) => (part.type === 'image' ? GONE : part)) } : message))
}

module.exports = { dropOldShots }
