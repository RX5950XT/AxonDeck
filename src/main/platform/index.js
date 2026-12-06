'use strict'

/**
 * 跨平台分流入口（Windows / macOS）。
 * 保持 Windows 行為 100% 不變；macOS 走原生 Darwin 實作，其餘 POSIX 退回 Darwin/POSIX 規則。
 */

const windows = require('./windows')
const darwin = require('./darwin')

const name = process.platform
const isWindows = name === 'win32'
const isDarwin = name === 'darwin'
const isLinux = name === 'linux'

const current = isWindows ? windows : darwin

module.exports = {
  name,
  isWindows,
  isDarwin,
  isLinux,
  current,
  windows,
  darwin,
  /** Win32 sidecar／PowerShell／登錄檔／Credential Manager 等 Windows 原生能力 */
  supportsWinNative: isWindows,
  /** 本機預設「根」路徑（bootstrap 退路） */
  fallbackRoot: () => current.fallbackRoot(),
  /** 是否為本平台可接受的絕對路徑字串（不碰磁碟） */
  looksAbsolute: (raw) => current.looksAbsolute(raw),
  /** 可執行檔副檔名（Windows 為 `.exe`，macOS／POSIX 為空字串） */
  exeExt: isWindows ? '.exe' : '',
  /** 加上平台可執行檔副檔名 */
  exeName: (base) => (isWindows && !base.endsWith('.exe') ? `${base}.exe` : base)
}
