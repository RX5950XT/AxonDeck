'use strict'

/**
 * `axondeck-probe`（native/axondeck-probe，Rust）：系統監控、使用時長、語音輸入說話偵測、搜尋、用量掃描等原生小程式。
 * 找不到執行檔（沒跑 `npm run build:probe`）時對應功能降級。
 *
 * 打包後在 `resources/probe/`（`extraResources`），開發時在專案的 `resources/probe/`。
 */

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const EXE_NAME = process.platform === 'win32' ? 'axondeck-probe.exe' : 'axondeck-probe'

/**
 * @param {{ resourcesPath?: string, projectRoot?: string, name?: string, folder?: string }} [deps]
 *   `name` 換成同一個 crate 的另一支（`axondeck-term`＝終端機宿主）
 * @returns {string} 找不到回空字串
 */
function resolveProbeExe(deps = {}) {
  const resourcesPath = deps.resourcesPath ?? process.resourcesPath ?? ''
  const projectRoot = deps.projectRoot ?? path.join(__dirname, '..', '..')
  let name = deps.name || EXE_NAME
  if (process.platform !== 'win32' && name.endsWith('.exe')) name = name.slice(0, -4)
  const folder = deps.folder || 'probe'
  const candidates = [
    resourcesPath ? path.join(resourcesPath, folder, name) : '',
    path.join(projectRoot, 'resources', folder, name)
  ].filter(Boolean)
  return candidates.find((candidate) => {
    try {
      fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  }) || ''
}

/**
 * 常駐取樣程式要 spawn 的指令。sysmon／observer 只有 Windows 版（Linux 也附 probe，
 * 但這兩個模式走 linux-probe／自己的 observer）；沒建置也回 unsupported。
 * @param {'sysmon' | 'observer'} mode
 * @param {{ exe?: string }} [deps]
 * @returns {{ file: string, args: string[], unsupported: boolean }}
 */
function probeCommand(mode, deps = {}) {
  const exe = process.platform === 'win32' ? deps.exe ?? resolveProbeExe() : ''
  return exe ? { file: exe, args: [mode], unsupported: false } : { file: '', args: [], unsupported: true }
}

/**
 * 跑一次子命令：stdin 一份 JSON、stdout 一份 JSON。結束碼非 0 或輸出不是 JSON 都丟 Error
 * （訊息帶 stderr 尾巴，只給 log 用，不要直接給使用者看）。
 * @param {string} exe
 * @param {string[]} args
 * @param {unknown} input
 * @returns {Promise<any>}
 */
function runProbeJson(exe, args, input) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exe, args, { windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    const out = []
    let err = ''
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-500) })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`${args[0]} exit ${code} ${err}`))
      try {
        resolve(JSON.parse(Buffer.concat(out).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    // 子程序先掛掉時這裡會 EPIPE；原因由上面的 close（exit code ＋ stderr）回報
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}

module.exports = { resolveProbeExe, probeCommand, runProbeJson }
