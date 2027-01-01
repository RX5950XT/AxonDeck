'use strict'

/**
 * 路徑比對的單一來源：「是不是同一個」「在不在裡面」。
 * Windows 與 macOS（預設的 APFS）不分大小寫，Linux 要分；磁碟根（`D:\`、`/`）本身就以分隔符結尾。
 */

const path = require('path')

const pathOf = (platform) => (platform === 'win32' ? path.win32 : path.posix)

/**
 * @param {string} full
 * @param {NodeJS.Platform} [platform]
 */
function pathKey(full, platform = process.platform) {
  return platform === 'linux' ? String(full) : String(full).toLowerCase()
}

/**
 * `full` 是不是 `root` 自己或它底下的東西
 * @param {string} root
 * @param {string} full
 * @param {NodeJS.Platform} [platform]
 */
function isInside(root, full, platform = process.platform) {
  if (!root || !full) return false
  const api = pathOf(platform)
  const base = pathKey(api.resolve(root), platform)
  const target = pathKey(api.resolve(full), platform)
  return target === base || target.startsWith(base.endsWith(api.sep) ? base : base + api.sep)
}

module.exports = { pathKey, isInside }
