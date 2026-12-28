'use strict'

const fs = require('fs')
const path = require('path')

/** 告訴使用者哪份設定檔壞掉、壞掉的那份留在哪 @param {string} backup `<檔名>.corrupt-時間` */
function notifyCorrupt(backup) {
  const name = path.basename(backup)
  console.error('[store] 設定檔損壞，已另存備份：', name)
  void require('./themed-prompt').showMessage(null, {
    title: '設定檔壞掉了',
    message: `設定檔 ${name.replace(/\.corrupt-\d+$/, '')} 壞掉了，已經改用一份新的`,
    detail: `壞掉的那份留在：\n${backup}`
  })
}

/**
 * 開一份 electron-store。檔案壞掉（斷電寫到一半、手改改壞）時先把壞的那份留成 `.corrupt-時間`，
 * 再用空的重開並告訴使用者——不處理的話建構子每次都丟 SyntaxError，用到它的功能就全部打不開。
 * @param {{ name?: string }} [options] 沒給 name 就是主設定檔 config.json
 * @returns {Promise<import('electron-store').default>}
 */
async function openStore(options = {}) {
  const Store = (await import('electron-store')).default
  try {
    return new Store(options)
  } catch (error) {
    if (error?.name !== 'SyntaxError') throw error
    const { app } = require('electron')
    const file = path.join(app.getPath('userData'), `${options.name || 'config'}.json`)
    const backup = `${file}.corrupt-${Date.now()}`
    // 備份不成就不往下走：重開會用空內容蓋掉它，那是使用者唯一的一份
    fs.renameSync(file, backup)
    notifyCorrupt(backup)
    return new Store(options)
  }
}

/**
 * 一個獨立 electron-store 檔（`<userData>/<name>.json`）的懶載入與序列化存取。
 * electron-store 是 ESM，只能動態 import；讀改寫要排隊，否則兩個並發的 get→set 會互相蓋掉。
 * @param {string} name
 */
function createSerialStore(name) {
  /** @type {Promise<import('electron-store').default> | null} */
  let ready = null
  let chain = Promise.resolve()

  /** @returns {Promise<import('electron-store').default>} */
  function getStore() {
    ready ||= openStore({ name }).catch((error) => {
      ready = null // 失敗不快取，下次用到再試
      throw error
    })
    return ready
  }

  /**
   * @template T
   * @param {() => Promise<T>|T} fn
   * @returns {Promise<T>}
   */
  function withStore(fn) {
    const run = chain.then(fn, fn)
    chain = run.then(() => {}, () => {})
    return run
  }

  return { getStore, withStore }
}

module.exports = { createSerialStore, openStore, notifyCorrupt }
