'use strict'

/**
 * GitHub Releases 的安裝檔在 APAC 常被 CDN 限速到幾十 KB/s（實測 ~50KB/s → 406MB 要一小時），
 * 同一支檔經公開反向代理可到 ~25MB/s。版本清單 latest.yml／latest-linux.yml 仍只從 GitHub 讀
 * （sha512 是信任根）；這裡只改寫 httpExecutor.download 拿到的安裝檔網址
 * （Windows .exe／Linux .AppImage、.deb、.rpm），下完仍由 electron-updater 對雜湊。
 *
 * 剛發版時代理的快取是空的，要先回 GitHub 抓，那條連線可能整段卡在每秒幾 KB（實測 v1.94.0 發版後 3 分鐘才 1MB）；
 * 開頭 256KB 的測速抓不出來，所以下載中也要盯：太慢就放掉換下一條，最後才讓官方不設限下完。
 */

const fs = require('fs')

const OWNER = 'RX5950XT'
const REPO = 'AxonDeck'
/** 先代理、官方放最後。官方慢但會成功，排前面就永遠輪不到代理。 */
const MIRRORS = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://ghfast.top/'
]
/** 下載中的測速：開始後先給暖身時間，之後每個視窗長不到「最低速度 × 視窗秒數」就換下一條 */
const STALL_GRACE_MS = 15_000
const STALL_WINDOW_MS = 10_000
const STALL_MIN_BPS = 256 * 1024
const TOO_SLOW = 'ERR_DOWNLOAD_TOO_SLOW'
const ASSET_INSTALLER = new RegExp(
  `^https://github\\.com/${OWNER}/${REPO}/releases/download/[^/]+/[^/]+\\.(exe|AppImage|deb|rpm|dmg|zip)$`,
  'i'
)

function hrefOf(url) {
  if (url == null) return ''
  if (typeof url === 'string') return url
  if (typeof url.href === 'string') return url.href
  return String(url)
}

function toUrl(url) {
  return url instanceof URL ? url : new URL(hrefOf(url))
}

/**
 * @param {string | URL} url
 * @returns {URL[]}
 */
function downloadUrls(url) {
  const href = hrefOf(url)
  if (!ASSET_INSTALLER.test(href.split('?')[0])) return [toUrl(href || url)]
  return [...MIRRORS.map((prefix) => new URL(prefix + href)), new URL(href)]
}

/** 每次下載前取最多 256KB 實測兩條鏡像；最多等 3 秒，官方仍保留最後退路。 */
async function rankDownloadUrls(urls, options = {}) {
  if (urls.length < 2) return urls
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const mirrors = urls.slice(0, -1)
  const scores = await Promise.all(mirrors.map(async (url) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) controller.abort()
    const timer = setTimeout(abort, 3000)
    const started = Date.now()
    let bytes = 0
    let response
    try {
      response = await fetchImpl(String(url), {
        headers: { range: 'bytes=0-262143' }, signal: controller.signal
      })
      if (response.ok && response.body) {
        for await (const chunk of response.body) {
          bytes += Math.min(chunk.length, 262144 - bytes)
          if (bytes >= 262144) break
        }
      }
    } catch { /* 測速失敗仍留作後續退路 */ }
    finally {
      clearTimeout(timer)
      controller.abort()
      options.signal?.removeEventListener('abort', abort)
    }
    return { url, speed: bytes / Math.max(1, Date.now() - started) }
  }))
  scores.sort((a, b) => b.speed - a.speed)
  return [...scores.map(row => row.url), urls[urls.length - 1]]
}

function fileSize(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/**
 * 下載一條網址；有 cancellationToken 時順便盯速度（看寫出的檔案長多快），太慢就只取消這一條。
 * 用父權杖的類別建子權杖：使用者取消整個更新時這條也會跟著停，這條被放掉不會動到父權杖。
 */
async function downloadOnce(orig, url, destination, options, watch) {
  const parent = options?.cancellationToken
  if (!watch || !parent || typeof parent.constructor !== 'function') return orig(url, destination, options)
  const token = new parent.constructor(parent)
  const grace = watch.stallGraceMs ?? STALL_GRACE_MS
  const windowMs = watch.stallWindowMs ?? STALL_WINDOW_MS
  const minBytes = (watch.stallMinBps ?? STALL_MIN_BPS) * windowMs / 1000
  const started = Date.now()
  let last = 0
  let tooSlow = false
  const timer = setInterval(() => {
    const size = fileSize(destination)
    if (Date.now() - started >= grace && size - last < minBytes) {
      tooSlow = true
      token.cancel()
    }
    last = size
  }, windowMs)
  try {
    return await orig(url, destination, { ...options, cancellationToken: token })
  } catch (err) {
    if (tooSlow && !parent.cancelled) throw Object.assign(new Error('下載太慢，換下一條'), { code: TOO_SLOW })
    throw err
  } finally {
    clearInterval(timer)
    token.dispose?.()
  }
}

/**
 * 包住 electron-updater 的 download：前一跳失敗就刪半截檔再試下一個。
 * 順序：依測速排好的代理 → 官方（都盯速度）→ 被判太慢的代理再一次（快取多半已熱）→ 官方不設限下完。
 */
function downloadWithFallback(executor, deps = {}) {
  if (!executor || typeof executor.download !== 'function') return executor
  const orig = executor.download.bind(executor)
  executor.download = async (url, destination, options) => {
    const urls = await rankDownloadUrls(downloadUrls(url), deps)
    if (urls.length < 2) return orig(urls[0], destination, options)
    const official = urls[urls.length - 1]
    const slow = []
    let lastErr
    const attempt = async (next, watch) => {
      try {
        return { file: await downloadOnce(orig, next, destination, options, watch ? deps : null) }
      } catch (err) {
        // 被放掉的那條要等它把檔案關掉，才不會跟下一條搶寫同一個檔
        if (err?.code === TOO_SLOW) await new Promise((resolve) => setTimeout(resolve, deps.stallSettleMs ?? 1000))
        try { fs.unlinkSync(destination) } catch { /* 還沒寫出檔 */ }
        if (options?.cancellationToken?.cancelled) throw err
        if (err?.code === TOO_SLOW && next !== official) slow.push(next)
        lastErr = err
        return null
      }
    }
    for (const next of urls) {
      const done = await attempt(next, true)
      if (done) return done.file
    }
    // 複製一份再跑：第二輪又被判太慢也只會再塞回 slow，不會讓這個迴圈永遠跑不完
    for (const next of slow.slice()) {
      const done = await attempt(next, true)
      if (done) return done.file
    }
    const done = await attempt(official, false)
    if (done) return done.file
    throw lastErr
  }
  return executor
}

module.exports = {
  OWNER,
  REPO,
  MIRRORS,
  ASSET_INSTALLER,
  TOO_SLOW,
  downloadUrls,
  rankDownloadUrls,
  downloadWithFallback
}
