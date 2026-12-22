import { electronAPI, showToast, switchPage, setChatPaneMode, openUrlInApp, openInFilesPage } from './app.js'
import { openEditorTab, currentProjectId } from './ws-tabs.js'
import { scanLine, logicalLine } from './term-link-scan.js'

/**
 * 終端機畫面上的連結：網址點了開內建瀏覽器分頁，路徑點了用 App 開。
 *
 * 走 xterm 自己的 `registerLinkProvider`（不裝 addon-web-links：路徑那半本來就得自己寫，
 * 網址那半一條 regex 就夠）。滑到哪一列才掃哪一列，掃出來的路徑候選先問主行程
 * 「這個真的存在嗎」，不存在就不畫底線——不然畫面上每個含斜線的字都會變成假連結。
 *
 * 掃描與折行的處理在 `term-link-scan.js`（純字串，單獨回歸）。
 */

/** hover 結果的快取上限，滿了整批倒掉 */
const MAX_CACHE = 200

/** @type {Map<string, Promise<Set<string>>>} */
const cache = new Map()

/**
 * 問主行程哪些候選字真的存在。
 * ponytail: 結果整批快取，之後才被建出來的檔案要等快取滿了才認得。
 * @param {string} id
 * @param {string[]} texts
 * @returns {Promise<Set<string>>}
 */
function verifyPaths(id, texts) {
  const key = `${id} ${texts.join(' ')}`
  let hit = cache.get(key)
  if (!hit) {
    hit = electronAPI.terminal.resolveLinks(id, texts)
      .then((result) => new Set((result?.ok ? result.data : []).map((row) => row.text)))
      .catch(() => new Set())
    if (cache.size >= MAX_CACHE) cache.clear()
    cache.set(key, hit)
  }
  return hit
}

/**
 * @param {string} projectId
 */
async function projectOf(projectId) {
  if (currentProjectId() === projectId) return { id: projectId, name: '' }
  const listed = await electronAPI.workspace.listProjects()
  const proj = (listed?.ok ? listed.data : []).find((item) => item.id === projectId)
  if (proj) {
    // 走側欄那條路換專案，檔案樹與 Git 才會一起換；動態載入是因為 workspace-page 也會繞回這裡
    const { selectProject } = await import('./workspace-page.js')
    await selectProject(proj.id)
  }
  return proj || { id: projectId, name: '' }
}

/**
 * @param {object} data
 */
async function openTarget(data) {
  if (!data?.action) return
  if (data.action === 'edit' || data.action === 'reveal') {
    switchPage('chat')
    setChatPaneMode('workspace')
    const proj = await projectOf(data.projectId)
    if (data.action === 'edit') await openEditorTab(proj, data.relPath, data.line || 0)
    else {
      document.dispatchEvent(new CustomEvent('ws:active-file', {
        detail: { projectId: data.projectId, rel: data.relPath, dir: true }
      }))
    }
    return
  }
  // 檔案頁是另一個功能頁視窗：要走 openInFilesPage 轉過去，直接呼叫這一頁的 explorer-page 只會切頁、路徑丟掉
  if (data.action === 'explorer' && data.path) await openInFilesPage(data.path, data.kind)
}

/**
 * @param {string} id
 * @param {{ text: string, url: string, line?: number }} hit
 */
function activateHit(id, hit) {
  if (hit.url) { void openUrlInApp(hit.url); return }
  void electronAPI.terminal.revealLink(id, hit.text, hit.line).then((result) => {
    if (!result?.ok) showToast(result?.error?.message || '找不到這個路徑', 'error')
    else void openTarget(result.data)
  })
}

/**
 * CLI 用 OSC 8 送出來的超連結（Claude Code 的網址、檔名都是這種）。
 *
 * **一定要自己給 `linkHandler`**：xterm 預設是先跳 `window.confirm()`（「這個連結可能有危險」
 * 那個系統原生彈窗）再 `window.open()`，而 `window.open` 會被 main 的 setWindowOpenHandler 擋掉
 * ——使用者看到的是「跳出警告，按了確定還是開不起來」。網址直接開內建瀏覽器分頁；
 * `file://` 換成路徑走跟畫面上路徑同一條（先問 main 存不存在）。其他協定一律不開。
 * @param {string} id 工作階段 id
 */
export function oscLinkHandler(id) {
  return {
    allowNonHttpProtocols: true,
    activate(event, uri) {
      event?.preventDefault?.()
      let parsed
      // 畫面上是可點的底線，點了不開也要講一聲，不然像壞掉
      const unsupported = () => showToast('這種連結不支援開啟', 'error')
      try { parsed = new URL(uri) } catch { unsupported(); return }
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void openUrlInApp(parsed.href)
        return
      }
      if (parsed.protocol !== 'file:') { unsupported(); return }
      // file:///C:/foo → C:\foo；UNC（file://server/share）先不收
      if (parsed.host) { unsupported(); return }
      // `%` 沒編好的連結會讓 decodeURIComponent 丟 URIError
      let decoded
      try { decoded = decodeURIComponent(parsed.pathname) } catch { unsupported(); return }
      // macOS：file:///Users/x 的 pathname 本身就是路徑
      const local = /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1).replace(/\//g, '\\') : decoded
      if (local) activateHit(id, { text: local, url: '' })
    }
  }
}

/**
 * 把終端機的連結掛上去。回傳的 disposable 由 `term.dispose()` 一起收。
 * @param {import('@xterm/xterm').Terminal} term
 * @param {string} id 工作階段 id
 */
export function registerTermLinks(term, id) {
  return term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      const info = logicalLine(term.buffer.active, lineNumber)
      const hits = info ? scanLine(info.text) : []
      if (!hits.length) { callback(undefined); return }

      /** @param {Set<string>} exists */
      const finish = (exists) => {
        const links = hits
          .filter((hit) => hit.url || exists.has(hit.text))
          .map((hit) => ({
            range: { start: info.at(hit.start), end: info.endAt(hit.end - 1) },
            text: hit.text,
            activate: (event) => {
              event.preventDefault()
              activateHit(id, hit)
            }
          }))
        callback(links.length ? links : undefined)
      }

      const paths = hits.filter((hit) => !hit.url).map((hit) => hit.text)
      if (!paths.length) { finish(new Set()); return }
      void verifyPaths(id, paths).then(finish)
    }
  })
}
