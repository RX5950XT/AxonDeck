'use strict'

/**
 * 免費網路搜尋：同時問幾家官方公開、免金鑰的 MCP 網址，依網址去重合併。
 * 平常問 Exa 和 Parallel；有一家失敗就換 Keenable、再換 Firecrawl。填了 Tavily 金鑰就排進第一批。
 * 被限流的那家照它說的時間休息。全部失敗就明講，不能讓模型憑記憶硬答。
 */

const TIMEOUT_MS = 15000
const REST_MS = 60 * 1000
/** 當天的免費次數用完：一小時後才再試 */
const DAILY_REST_MS = 60 * 60 * 1000
const MAX_RESULTS = 10
const SNIPPET_CHARS = 700
const PAGE_CHARS = 20000
/** 這些網站的圖要登入才拿得到（只回網頁），或是專門賣圖的 */
const NO_IMAGE_SITES = ['facebook.com', 'instagram.com', 'x.com', 'tiktok.com', 'shutterstock.com', 'gettyimages.com', 'istockphoto.com', 'alamy.com', 'dreamstime.com', '123rf.com', 'depositphotos.com', 'stock.adobe.com', 'pixtastock.com']

/** 找圖只有這家：免金鑰的當天次數用完，才換使用者自己申請的金鑰 */
const FIRECRAWL = {
  url: 'https://mcp.firecrawl.dev/v2/mcp',
  search: (q) => ['firecrawl_search', { query: q, objective: q, limit: 8 }],
  images: (q) => ['firecrawl_search', { query: q, objective: q, limit: 10, sources: ['images'], lane: 'instant', excludeDomains: NO_IMAGE_SITES }],
  fetch: (url) => ['firecrawl_scrape', { url, objective: '讀取整頁內容', formats: ['markdown'], onlyMainContent: true }]
}

const SERVICES = {
  exa: {
    url: 'https://mcp.exa.ai/mcp',
    headers: (keys) => (keys.exa ? { 'x-api-key': keys.exa } : {}),
    search: (q) => ['web_search_exa', { query: q, objective: q, numResults: 8 }],
    fetch: (url) => ['web_fetch_exa', { urls: [url], maxCharacters: PAGE_CHARS }]
  },
  parallel: {
    url: 'https://search.parallel.ai/mcp',
    search: (q) => ['web_search', { objective: q, search_queries: [q] }],
    fetch: (url) => ['web_fetch', { urls: [url], full_content: true }]
  },
  keenable: {
    url: 'https://api.keenable.ai/mcp-public',
    search: (q) => ['search_web_pages', { query: q, max_results: 8 }],
    fetch: (url) => ['fetch_page_content', { urls: [url], max_chars: PAGE_CHARS }]
  },
  firecrawl: FIRECRAWL,
  firecrawlOwn: { ...FIRECRAWL, needsKey: 'firecrawl', headers: (keys) => ({ Authorization: `Bearer ${keys.firecrawl}` }) },
  tavily: {
    url: 'https://mcp.tavily.com/mcp/',
    needsKey: 'tavily',
    headers: (keys) => ({ Authorization: `Bearer ${keys.tavily}` }),
    search: (q) => ['tavily_search', { query: q, max_results: 8 }],
    fetch: (url) => ['tavily_extract', { urls: [url] }]
  }
}

/** 回應可能是 JSON，也可能是 SSE（取最後一個 data:） */
function parseBody(text) {
  const data = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).pop()
  return JSON.parse(data || text)
}

/** 各家的搜尋結果長得不一樣：有的給結構化資料，有的是「Title:／URL:」一段一段的字 */
function readResults(result) {
  const text = (result.content || []).map((part) => part.text || '').join('\n')
  let data = result.structuredContent
  if (!data) { try { data = JSON.parse(text) } catch { data = null } }
  const rows = data && (data.results || data.data?.web || data.web || (Array.isArray(data.data) ? data.data : null))
  if (Array.isArray(rows)) {
    return rows.map((row) => ({
      url: row.url,
      title: row.title,
      date: row.publish_date || row.published_date || row.publishedDate || '',
      text: [].concat(row.excerpts || row.content || row.description || row.snippet || row.markdown || '').join(' … ')
    }))
  }
  return text.split(/^Title: /m).slice(1).map((block) => {
    const field = (name) => (block.match(new RegExp(`^${name}: (.*)$`, 'm')) || [])[1]?.trim() || ''
    const date = field('Published')
    return {
      url: field('URL'),
      title: block.split('\n')[0].trim(),
      date: date === 'N/A' ? '' : date,
      text: block.split(/^(?:Highlights|Snippets|Text):/m).slice(1).join('\n')
    }
  })
}

const squeeze = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max)

/** 同一頁常帶不同的追蹤參數與結尾斜線 */
function sameKey(raw) {
  try {
    const url = new URL(raw)
    for (const name of [...url.searchParams.keys()]) if (/^(?:utm_|fbclid|gclid)/i.test(name)) url.searchParams.delete(name)
    return `${url.hostname.replace(/^www\./, '')}${url.pathname.replace(/\/+$/, '')}${url.search}`
  } catch { return '' }
}

/** 幾家的結果輪流排，前面的才不會全是同一家 */
function merge(lists) {
  const seen = new Set()
  const out = []
  for (let i = 0; i < Math.max(0, ...lists.map((list) => list.length)); i += 1) {
    for (const row of lists.map((list) => list[i]).filter(Boolean)) {
      const key = sameKey(row.url)
      const title = squeeze(row.title, 160)
      // 公家網站同一篇常有好幾個網址，同網站同標題也算同一頁
      const twin = `${key.split('/')[0]} ${title}`
      if (!key || seen.has(key) || (title && seen.has(twin)) || !/^https?:/i.test(row.url)) continue
      seen.add(key).add(twin)
      out.push({ url: row.url, title: title || row.url, date: squeeze(row.date, 30), text: squeeze(row.text, SNIPPET_CHARS) })
    }
  }
  return out.slice(0, MAX_RESULTS)
}

/** @param {{ keys?: () => { exa?: string, tavily?: string, firecrawl?: string }, fetchImpl?: typeof fetch, now?: () => number }} [deps] */
function createWebSearch({ keys = () => ({}), fetchImpl = fetch, now = Date.now } = {}) {
  /** 每家的連線代號，以及被限流要休息到什麼時候 */
  const sessions = new Map()
  const resting = new Map()

  async function post(name, body, signal) {
    const service = SERVICES[name]
    const session = sessions.get(name)
    const res = await fetchImpl(service.url, {
      method: 'POST',
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(session ? { 'mcp-session-id': session } : {}),
        ...service.headers?.(keys())
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...body })
    })
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after')) * 1000
      resting.set(name, now() + (wait > 0 ? wait : REST_MS))
    }
    if (!res.ok) throw new Error(`HTTP_${res.status}`)
    const id = res.headers.get('mcp-session-id')
    if (id) sessions.set(name, id)
    return body.id ? parseBody(await res.text()) : null
  }

  async function call(name, [tool, args], signal) {
    if (!sessions.has(name)) {
      await post(name, { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'client', version: '1' } } }, signal)
      await post(name, { method: 'notifications/initialized', params: {} }, signal)
      if (!sessions.has(name)) sessions.set(name, '')
    }
    try {
      const reply = await post(name, { id: 2, method: 'tools/call', params: { name: tool, arguments: args } }, signal)
      const result = reply.result
      if (!result || result.isError) {
        const why = JSON.stringify(reply.error || result?.content || '')
        if (/daily limit/i.test(why)) resting.set(name, now() + DAILY_REST_MS)
        else if (/rate.?limit|too many|quota|429/i.test(why)) resting.set(name, now() + REST_MS)
        throw new Error('TOOL_ERROR')
      }
      return result
    } catch (error) {
      sessions.delete(name)
      throw error
    }
  }

  const ready = (names) => names.filter((name) => (!SERVICES[name].needsKey || keys()[SERVICES[name].needsKey]) && !(resting.get(name) > now()))

  async function search(query, signal) {
    const ask = async (name) => {
      const rows = readResults(await call(name, SERVICES[name].search(query), signal))
      if (!rows.length) throw new Error('EMPTY')
      return rows
    }
    const settle = async (names) => (await Promise.allSettled(names.map(ask))).filter((r) => r.status === 'fulfilled').map((r) => r.value)
    const first = ready(['tavily', 'exa', 'parallel']).slice(0, 2)
    const lists = await settle(first)
    for (const name of ready(['keenable', 'firecrawl', 'firecrawlOwn'])) {
      if (lists.length >= 2 || signal?.aborted) break
      lists.push(...await settle([name]))
    }
    return merge(lists)
  }

  async function fetchPage(url, signal) {
    for (const name of ready(['exa', 'parallel', 'keenable', 'firecrawl', 'firecrawlOwn', 'tavily'])) {
      if (signal?.aborted) break
      try {
        const result = await call(name, SERVICES[name].fetch(url), signal)
        const text = (result.content || []).map((part) => part.text || '').join('\n').trim()
        if (text.length > 200) return text.slice(0, PAGE_CHARS)
      } catch { /* 換下一家；全部失敗由呼叫端明講 */ }
    }
    return ''
  }

  /**
   * 找圖：這幾家只有 Firecrawl 有圖片來源。被限流時回空的，其他失敗照樣丟出去。
   * @returns {Promise<Array<{ title: string, url: string, imageUrl: string, imageWidth?: number, imageHeight?: number }>>}
   */
  async function searchImages(query, signal) {
    let failed = null
    for (const name of ready(['firecrawl', 'firecrawlOwn'])) {
      if (signal?.aborted) break
      try {
        const result = await call(name, FIRECRAWL.images(query), signal)
        const data = result.structuredContent || JSON.parse((result.content || []).map((part) => part.text || '').join('\n'))
        return data.data?.images || []
      } catch (error) { failed = error }
    }
    if (failed) throw failed
    return []
  }

  return { search, searchImages, fetchPage }
}

module.exports = { createWebSearch, readResults, merge }
