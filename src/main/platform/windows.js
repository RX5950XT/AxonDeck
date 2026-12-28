'use strict'

/**
 * Windows 平台小工具（Explorer 路徑／磁碟／回收筒的細節仍在 explorer/*）。
 */

function fallbackRoot() {
  const drive = String(process.env.SystemDrive || 'C:').replace(/\\+$/, '')
  return /^[A-Za-z]:$/.test(drive) ? `${drive}\\` : 'C:\\'
}

function looksAbsolute(raw) {
  if (typeof raw !== 'string' || !raw) return false
  if (raw.startsWith('\\\\')) return true
  return /^[A-Za-z]:[\\/]/.test(raw)
}

/**
 * 拿掉 PowerShell 7 專用的模組路徑。從 pwsh 終端機啟動時會繼承到，
 * 內建的 Windows PowerShell 5.1 會去載 7 的模組，`Expand-Archive` 之類的指令就壞掉（還回報成功）。
 * pwsh 7 自己啟動時會重新補上，不受影響。
 * @param {string} value
 */
function legacyModulePath(value) {
  return value.split(';').filter((dir) => !/\\(powershell|microsoft\.powershell_[^\\]*)\\/i.test(`${dir}\\`)).join(';')
}

module.exports = {
  id: 'windows',
  fallbackRoot,
  looksAbsolute,
  legacyModulePath
}
