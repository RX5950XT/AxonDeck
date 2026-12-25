'use strict'

const dns = require('node:dns')
const net = require('node:net')
const { Agent } = require('undici')

/**
 * 找真實照片：先問 Firecrawl 的圖片搜尋（最對題）；找不到幾張才拿維基百科條目的主圖、搜尋到的網頁的代表圖（og:image）補。
 * 放在 Wikimedia Commons 的一律再查作者與授權、換成縮圖，並排在前面。不搜 Commons：匿名搜尋三次有兩次被拒。
 * 圖片網址是陌生人給的：每一跳、每次連線都擋內網位址；內容看檔頭，不信對方說的格式。
 */

const MAX_IMAGES = 6
/** 有些下載會失敗，多抓幾張來挑 */
const MAX_TRIES = 10
/** 圖片搜尋給不到這麼多張才動用備援 */
const ENOUGH = 3
const MAX_BYTES = 5 * 1024 * 1024
/** 比這還小的是圖示，不是照片 */
const MIN_BYTES = 3 * 1024
const MAX_HTML = 512 * 1024
const MAX_HOPS = 4
const MIN_SIDE = 200
const GRAB_MS = 8000
const SEARCH_MS = 5500
/** 維基百科的查詢、讀一個網頁的開頭 */
const LOOKUP_MS = 2500
/** 從開始找算起，到這時候手上有圖就先回來；但至少留 MIN_GRAB_MS 給下載 */
const SOFT_MS = 6000
const MIN_GRAB_MS = 1500
const REST_MS = 60 * 1000

/** Commons 只給固定幾種縮圖寬度，960 是其中一種 */
const COMMONS_WIDTH = 960
/** 不放聯絡資料，所以 Wikimedia 每分鐘只給約 10 次查詢；不可以冒充瀏覽器 */
const HEADERS = { 'user-agent': 'image-search/1.0' }
/** 網頁的代表圖常常只是網站標誌 */
const LOGO_RE = /logo|icon|default|placeholder|avatar|og[-_]?im(?:g|age)|(?:^|[/_-])(?:fb|ogp?|share|social)(?:[-_.]|$)/i

/* ── 只連公開網路 ── */

const subnets = (type, list) => {
  const block = new net.BlockList()
  for (const row of list) block.addSubnet(row.split('/')[0], Number(row.split('/')[1]), type)
  return block
}
const PRIVATE_V4 = subnets('ipv4', ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'])
/** IPv6 反過來只放行公開網段，本機、link-local、IPv4-mapped、NAT64 自然都不在裡面 */
const PUBLIC_V6 = subnets('ipv6', ['2000::/3'])
/** 公開網段裡能把 IPv4 包進去、或保留給文件用的 */
const PRIVATE_V6 = subnets('ipv6', ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'])

function isPublic(ip) {
  if (net.isIPv4(ip)) return !PRIVATE_V4.check(ip)
  // 帶 % 的是指定網卡的位址，一定不是公開的
  return net.isIPv6(ip) && !ip.includes('%') && PUBLIC_V6.check(ip, 'ipv6') && !PRIVATE_V6.check(ip, 'ipv6')
}

/** 連線當下才查名字並檢查：檢查過的位址就是接下來要連的，中間換不掉 */
function publicLookup(host, options, done) {
  dns.lookup(host, { ...options, all: true }, (error, list = []) => {
    const open = list.filter(({ address }) => isPublic(address))
    if (!open.length) done(error || new Error('PRIVATE_ADDRESS'))
    else if (options.all) done(null, open)
    else done(null, open[0].address, open[0].family)
  })
}

/** 直接寫 IP 的網址不會經過查名字那一關，在這裡擋 */
function checkUrl(raw, base) {
  const url = new URL(raw, base)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!/^https?:$/.test(url.protocol) || url.port || url.username || (net.isIP(host) && !isPublic(host))) throw new Error('BLOCKED_URL')
  return url
}

/* ── 小工具 ── */

/** 看檔頭認格式，只收這三種 */
function sniff(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return ''
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' }
const decode = (text) => text.replace(/&(?:#(\d{1,6})|(\w+));/g, (all, code, name) => (code ? String.fromCodePoint(Number(code)) : ENTITIES[name] ?? all))
/** 網頁片段 → 純文字；Commons 會藏一份重複的作者名，先拿掉 */
const HIDDEN = /<(\w+)[^>]*display:\s*none[^>]*>[^<]*<\/\1>/gi
const plain = (html, max) => decode(String(html || '').replace(HIDDEN, '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, max)
const siteOf = (url) => new URL(url).hostname.replace(/^www\./, '')
const until = (signal, ms) => AbortSignal.any([signal, AbortSignal.timeout(ms)])

/** 條目名稱跟要找的東西沾不沾得上邊：用兩個字兩個字比對，搜尋常拿不相干的條目湊數 */
function related(query, title) {
  const squash = (text) => text.toLowerCase().replace(/[\s\p{P}]+/gu, '')
  const [want, name] = [squash(query), squash(title)]
  const pairs = [...new Set(Array.from(want).map((_, i, all) => all.slice(i, i + 2).join('')).filter((pair) => pair.length > 1))]
  return want.includes(name) || pairs.filter((pair) => name.includes(pair)).length >= pairs.length * 0.4
}

/** 圖片網址是不是 Commons 上的檔案；是就回檔名 */
function commonsFile(raw) {
  try {
    const { hostname, pathname } = new URL(raw)
    if (!hostname.endsWith('.wikimedia.org')) return ''
    const [, name] = pathname.match(/^\/wikipedia\/commons\/(?:thumb\/)?\w\/\w\w\/([^/]+)/) || []
    return name ? decodeURIComponent(name).replace(/_/g, ' ') : ''
  } catch { return '' }
}

/** 網頁自己指定的代表圖 */
function pageImage(html) {
  const tags = html.match(/<meta\b[^<>]{1,2000}>/gi) || []
  const tag = tags.find((text) => /(?:property|name)\s*=\s*["']?(?:og:image|twitter:image)(?::url|:secure_url|:src)?["'\s]/i.test(text)) || ''
  const [, double, single] = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || []
  return decode(double || single || '')
}

/** 要排在最前面的六張：失敗的由後面遞補，等這幾張都好了就回來；時間到了手上有圖也先回來 */
function collect(jobs, softMs) {
  return new Promise((resolve) => {
    /** @type {Array<object | null | undefined>} 還沒好是 undefined、失敗是 null */
    const got = jobs.map(() => undefined)
    let late = false
    const check = () => {
      const ready = got.filter(Boolean).slice(0, MAX_IMAGES)
      const best = got.filter((image) => image !== null).slice(0, MAX_IMAGES)
      if (!best.every(Boolean) && !(late && ready.length)) return
      clearTimeout(timer)
      resolve(ready)
    }
    const timer = setTimeout(() => { late = true; check() }, softMs)
    jobs.forEach((job, i) => job.catch(() => null).then((image) => { got[i] = image; check() }))
    check()
  })
}

/** @param {{ webSearch: ReturnType<typeof import('./web-search').createWebSearch>, fetchImpl?: typeof fetch }} deps */
function createImageSearch({ webSearch, fetchImpl = fetch }) {
  const dispatcher = new Agent({ connect: { lookup: publicLookup } })
  let wikiRest = 0

  /** 自己跟轉址，每一跳都重新檢查 */
  async function open(raw, signal, accept) {
    let url = checkUrl(raw)
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      const res = await fetchImpl(url, { dispatcher, signal, redirect: 'manual', headers: { ...HEADERS, accept } })
      const next = res.status >= 300 && res.status < 400 && res.headers.get('location')
      if (res.ok) return res
      await res.body?.cancel()
      if (!next) throw new Error(`HTTP_${res.status}`)
      url = checkUrl(next, url)
    }
    throw new Error('TOO_MANY_HOPS')
  }

  async function grab({ image, ...row }, signal) {
    const res = await open(image, until(signal, GRAB_MS), 'image/webp,image/png,image/jpeg')
    const parts = []
    let size = 0
    let mime = ''
    for await (const part of res.body) {
      parts.push(part)
      size += part.length
      if (size > MAX_BYTES) throw new Error('TOO_BIG')
      if (!mime && size >= 12) {
        mime = sniff(Buffer.concat(parts))
        if (!mime) throw new Error('NOT_IMAGE')
      }
    }
    if (!mime || size < MIN_BYTES) throw new Error('NOT_IMAGE')
    return { ...row, mime, bytes: Buffer.concat(parts) }
  }

  /** 維基百科、Commons 共用同一份每分鐘的額度；超過就照它說的時間休息 */
  async function askWiki(host, params, signal) {
    if (wikiRest > Date.now()) return []
    const query = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params })
    const res = await fetchImpl(`https://${host}/w/api.php?${query}`, { signal: until(signal, LOOKUP_MS), headers: HEADERS })
    if (res.status === 429) wikiRest = Date.now() + (Number(res.headers.get('retry-after')) * 1000 || REST_MS)
    if (!res.ok) throw new Error(`HTTP_${res.status}`)
    const data = await res.json()
    if (data.error) throw new Error(data.error.code)
    return data.query?.pages || []
  }

  /** 檔名 → 縮圖、作者、授權（一次查完） */
  async function commonsFiles(names, signal) {
    if (!names.length) return new Map()
    const pages = await askWiki('commons.wikimedia.org', {
      titles: names.map((name) => `File:${name}`).join('|'), prop: 'imageinfo', iiprop: 'url|extmetadata',
      iiextmetadatafilter: 'Artist|LicenseShortName', iiurlwidth: String(COMMONS_WIDTH)
    }, signal)
    return new Map(pages.filter((page) => page.imageinfo).map(({ title, imageinfo: [info] }) => [title.replace(/^File:/, ''), {
      image: info.thumburl || info.url,
      page: info.descriptionurl,
      credit: plain(info.extmetadata?.Artist?.value, 80),
      license: plain(info.extmetadata?.LicenseShortName?.value, 40)
    }]))
  }

  /** 一般網站的圖不知道作者與授權，只留出處；Commons 的補齊，查不到也至少連到寫著授權的那一頁 */
  async function describe(rows, signal) {
    const names = [...new Set(rows.map((row) => commonsFile(row.imageUrl)).filter(Boolean))]
    const files = await commonsFiles(names, signal).catch(() => new Map())
    return rows.map((row) => {
      const name = commonsFile(row.imageUrl)
      const base = { image: row.imageUrl, title: plain(row.title, 120), page: row.url, site: siteOf(row.url), credit: '', license: '' }
      if (!name) return base
      const page = `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(name.replace(/ /g, '_'))}`
      return { ...base, page, title: name.replace(/\.\w+$/, ''), site: 'Wikimedia Commons', ...files.get(name) }
    })
  }

  async function fromImages(query, signal) {
    const rows = await webSearch.searchImages(query, until(signal, SEARCH_MS))
    return describe(rows.filter((row) => /^https?:/i.test(row.url) && !(Math.min(row.imageWidth, row.imageHeight) < MIN_SIDE)), signal)
  }

  /** 條目的主圖；這個欄位只會給自由授權的 */
  async function fromWiki(query, signal) {
    const host = /[\u3400-\u9fff]/.test(query) ? 'zh.wikipedia.org' : 'en.wikipedia.org'
    const pages = await askWiki(host, { generator: 'search', gsrsearch: query, gsrlimit: '3', prop: 'pageimages|info', piprop: 'original', inprop: 'url|varianttitles' }, signal)
    const rows = pages.sort((a, b) => a.index - b.index).filter((page) => page.original && related(query, page.varianttitles?.['zh-tw'] || page.title))
    return describe(rows.map((page) => ({ imageUrl: page.original.source, title: page.title, url: page.fullurl })), signal)
  }

  /** 讀網頁開頭找它的代表圖 */
  async function fromPages(query, signal) {
    const pages = await webSearch.search(query, until(signal, SEARCH_MS))
    const found = await Promise.allSettled(pages.map(async ({ url, title }) => {
      const res = await open(url, until(signal, LOOKUP_MS), 'text/html')
      let html = ''
      for await (const part of res.body) {
        html += Buffer.from(part).toString('latin1')
        if (html.length > MAX_HTML || /<\/head>/i.test(html)) break
      }
      const image = new URL(pageImage(Buffer.from(html, 'latin1').toString()), url)
      if (LOGO_RE.test(image.pathname) || image.href === url) throw new Error('NO_IMAGE')
      return { imageUrl: image.href, title, url }
    }))
    return describe(found.filter((row) => row.status === 'fulfilled').map((row) => row.value), signal)
  }

  async function candidates(query, signal) {
    const rows = await fromImages(query, signal).catch(() => [])
    if (rows.length < ENOUGH && !signal.aborted) {
      const lists = await Promise.allSettled([fromWiki(query, signal), fromPages(query, signal)])
      rows.push(...lists.flatMap((list) => list.value || []))
    }
    const unique = [...new Map(rows.map((row) => [row.image, row])).values()]
    return unique.sort((a, b) => Boolean(b.license) - Boolean(a.license)).slice(0, MAX_TRIES)
  }

  /**
   * 最多 6 張，找不到就回空的。`license` 空白代表授權不明（一般網站的圖），顯示時要附 `page` 出處。
   * @param {string} query @param {AbortSignal} [signal]
   * @returns {Promise<Array<{ title: string, page: string, site: string, credit: string, license: string, mime: string, bytes: Buffer }>>}
   */
  async function find(query, signal) {
    const start = Date.now()
    const done = new AbortController()
    const all = signal ? AbortSignal.any([signal, done.signal]) : done.signal
    const rows = await candidates(query, all)
    const images = await collect(rows.map((row) => grab(row, all)), Math.max(MIN_GRAB_MS, SOFT_MS - (Date.now() - start)))
    done.abort()
    return images
  }

  return { find }
}

module.exports = { createImageSearch }
