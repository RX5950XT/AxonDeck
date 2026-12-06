'use strict'

/**
 * Windows 平台工具（路徑規則與根目錄）。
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

module.exports = {
  id: 'windows',
  fallbackRoot,
  looksAbsolute
}
