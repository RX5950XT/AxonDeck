'use strict'

/**
 * `axondeck-probe.exe`（native/axondeck-probe，Rust）：取代系統監控的 `probe.ps1`
 * 與使用時長的 `observer.ps1` 兩支常駐 PowerShell（實測 180MB＋70MB → 各幾 MB）。
 * 協定與輸出格式跟 ps1 一模一樣，所以找不到執行檔（沒跑 `npm run build:probe`）就退回
 * PowerShell，功能不變、只是比較重。
 *
 * 打包後在 `resources/probe/`（`extraResources`），開發時在專案的 `resources/probe/`。
 */

const fs = require('fs')
const path = require('path')
const { powershellExe } = require('./powershell')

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
 * 要 spawn 的指令：有原生檔就用它，否則 PowerShell 跑對應的 ps1。
 * @param {'sysmon' | 'observer'} mode
 * @param {string} scriptPath 退路用的 .ps1（已換成 app.asar.unpacked 的路徑）
 * @param {{ exe?: string }} [deps]
 * @returns {{ file: string, args: string[], native: boolean }}
 */
function probeCommand(mode, scriptPath, deps = {}) {
  const exe = deps.exe ?? resolveProbeExe()
  if (exe) return { file: exe, args: [mode], native: true, unsupported: false }
  // Linux／macOS：沒有 probe 二進位時不要退回 powershell.exe（會 ENOENT 重啟迴圈）
  if (process.platform !== 'win32') {
    return { file: '', args: [], native: false, unsupported: true }
  }
  return {
    file: powershellExe(),
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    native: false,
    unsupported: false
  }
}

module.exports = { resolveProbeExe, probeCommand }
