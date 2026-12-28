'use strict'

/**
 * 平台分流入口（Windows／macOS／Linux）：Explorer／監控／熱鍵等透過這裡選各平台實作。
 * 不刪 Windows 行為；macOS、Linux 缺能力時由各模組 stub／降級。
 */

const windows = require('./windows')
const darwin = require('./darwin')
const linux = require('./linux')

const name = process.platform
const isWindows = name === 'win32'
const isDarwin = name === 'darwin'
const isLinux = name === 'linux'

const current = isWindows ? windows : isDarwin ? darwin : linux

module.exports = {
  name,
  isWindows,
  isDarwin,
  isLinux,
  current,
  windows,
  darwin,
  linux,
  /** Win32 sidecar／PowerShell／登錄檔／Credential Manager 等 Windows 原生能力 */
  supportsWinNative: isWindows,
  /** 本機預設「根」路徑（bootstrap 退路） */
  fallbackRoot: () => current.fallbackRoot(),
  /** 是否為本平台可接受的絕對路徑字串（不碰磁碟） */
  looksAbsolute: (raw) => current.looksAbsolute(raw),
  /** 還能用的記憶體（位元組） */
  freeMemoryBytes: () => (isDarwin ? darwin.freeMemoryBytes() : require('node:os').freemem()),
  /** 可執行檔副檔名（Windows 為 `.exe`，macOS／Linux 為空字串） */
  exeExt: isWindows ? '.exe' : '',
  /** 加上平台可執行檔副檔名 */
  exeName: (base) => (isWindows && !base.endsWith('.exe') ? `${base}.exe` : base)
}
