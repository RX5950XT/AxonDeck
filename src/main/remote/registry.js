'use strict'

/**
 * 手機用的就是電腦畫面在用的那批 IPC：把 `ipcMain` 包一層，登記的處理函式順便留一份，
 * 手機來的請求照同一條路走，檢查與錯誤訊息都不用寫第二次。能叫哪些由 `policy.js` 決定。
 */

/** @type {Map<string, (event: any, ...args: any[]) => any>} */
const handlers = new Map()
/** 電腦畫面做完一件事也要讓手機知道 @type {(channel: string, args: any[], result: any) => void} */
let onDone = () => {}

/** @param {Electron.IpcMain} ipcMain */
function wrap(ipcMain) {
  const own = {
    handle(channel, handler) {
      handlers.set(channel, handler)
      ipcMain.handle(channel, async (event, ...args) => {
        const result = await handler(event, ...args)
        onDone(channel, args, result)
        return result
      })
    }
  }
  return new Proxy(ipcMain, {
    get(target, key) {
      if (key === 'handle') return own.handle
      const value = target[key]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

/** 手機那端的「視窗」。畫面送來的事件都是 Electron 自己建的，不可能是這個類別 */
class PhoneSender {
  constructor(phone) {
    this.phone = phone
    this.mainFrame = this
  }
}

/** @param {any} event */
const isPhone = (event) => event?.sender instanceof PhoneSender

/** @param {string} channel @param {PhoneSender} sender @param {any[]} args */
async function call(channel, sender, args) {
  const handler = handlers.get(channel)
  if (!handler) throw new Error('NO_HANDLER')
  return handler({ sender, senderFrame: sender }, ...args)
}

const setOnDone = (fn) => { onDone = fn }

module.exports = { wrap, setOnDone, call, isPhone, PhoneSender }
