'use strict'

/**
 * 工具整併（2026-12-29）以前的紀錄寫的是舊名字。照樣送給模型的話，它會學著叫已經不存在的工具，
 * 所以送出去之前換成現在的寫法；紀錄檔本身不動，畫面也照舊名字顯示。
 */

const stepOf = ({ action, index, combo, dy, dx, op, id, key, ...rest }, unit) => ({
  ...rest,
  op: { rclick: 'right_click' }[op || action] || op || action,
  ...(id || index ? { id: id || index } : {}),
  ...(key || combo ? { key: key || combo } : {}),
  ...(dy ? { down: dy / unit } : {}),
  ...(dx ? { right: dx } : {})
})
const withSteps = (args, unit) => ({ ...args, ...(Array.isArray(args.actions) ? { actions: args.actions.map((step) => stepOf(step, unit)) } : {}) })
const app = (feature) => (args) => ['axondeck', { do: feature, args }]
const sub = (action, rename = (args) => args) => (args) => ['subagent', { action, ...rename(args) }]

/** 舊名字 → [新名字, 新參數] */
const RENAMED = {
  web_search: (args) => ['web', args],
  web_fetch: (args) => ['web', args],
  read_document: (args) => ['read', args],
  look_at_screen: (args) => ['screen', { action: 'look', ...args }],
  find_in_image: (args) => ['screen', { action: 'find', ...args }],
  highlight_screen: (args) => ['screen', { action: 'mark', ...args }],
  remember: (args) => ['memory', { ...args, where: 'user' }],
  channel_note: (args) => ['memory', { ...args, where: 'here' }],
  search_history: ({ query }) => ['memory', { action: 'search', text: query }],
  list_channels: () => ['channels', { action: 'list' }],
  read_channel: (args) => ['channels', { action: 'read', ...args }],
  send_to_channel: (args) => ['channels', { action: 'send', ...args }],
  find_images: (args) => ['image', { action: 'find', ...args }],
  make_image: (args) => ['image', { action: 'make', ...args }],
  show_image: (args) => ['image', { action: 'show', ...args }],
  cua_browser: ({ action, ...args }) => ['computer', { action: `web_${action}`, ...withSteps(args, 100) }],
  cua_desktop: (args) => ['computer', withSteps(args, -1)],
  spawn_subagent: sub('start'),
  message_subagent: sub('send', ({ to, message }) => ({ names: [to], message })),
  wait_subagent: sub('wait', ({ targets, ...args }) => ({ ...args, ...(targets ? { names: targets } : {}) })),
  list_subagents: sub('list'),
  stop_subagent: sub('stop', ({ target }) => ({ names: [target] })),
  ...Object.fromEntries(['settings', 'local_si', 'transcribe', 'tts', 'translate', 'system', 'terminals', 'usage', 'imagegen', 'navigate'].map((name) => [`axondeck_${name}`, app(name)]))
}

const has = (name) => Object.hasOwn(RENAMED, name)

function renamed(message) {
  if (message.role === 'toolResult' && has(message.toolName)) return { ...message, toolName: RENAMED[message.toolName]({})[0] }
  if (message.role !== 'assistant' || !message.content.some((part) => part.type === 'toolCall' && has(part.name))) return message
  return {
    ...message,
    content: message.content.map((part) => {
      if (part.type !== 'toolCall' || !has(part.name)) return part
      const [name, args] = RENAMED[part.name](part.arguments || {})
      return { ...part, name, arguments: args }
    })
  }
}

/** Pi 的 `context` 事件用：沒有舊名字就回 undefined，Pi 照原樣送（快取才不會斷） */
function withNewNames(messages) {
  const next = messages.map(renamed)
  return next.some((message, index) => message !== messages[index]) ? { messages: next } : undefined
}

module.exports = { withNewNames }
