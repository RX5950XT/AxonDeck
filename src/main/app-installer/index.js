'use strict'

const crypto = require('crypto')
const { CATALOG, CATEGORIES, catalogFor, categoryFor, newerVersion, iconSiteFor } = require('./catalog')
const winget = require('./winget')
const direct = require('./direct')
const inventory = require('./inventory')
const appIcons = require('./icons')
const { cleanupRecord } = require('./cleanup')

const MISMATCH = 0x8A15008E, NOT_APPLICABLE = 0x8A15002B, IN_PROGRESS = [0x8A150102, 1618], PARALLEL = 3, STALL_MS = 10 * 60 * 1000
// 成功（含需重新開機才完成）；重試也救不了的：類型不同另走 reinstall、找不到解除安裝程式、使用者取消、沒網路、磁碟滿、政策封鎖、系統不支援
const OK = [0, 3010, 1641, 0x8A150109, 0x8A15010B]
const NO_RETRY = [MISMATCH, 0x800401F5, 0x8A15010C, 0x8A150107, 0x8A150105, 0x8A15010F, 0x8A150113, NOT_APPLICABLE]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createInstaller(options = {}) {
  if (process.platform === 'darwin' && !options.list) {
    return require('./darwin').createDarwinInstaller(options)
  }
  const { cacheDir, notify = () => {}, list = winget.list, run = winget.runPty, install = direct.install, resolveSource = direct.resolveSource,
    records = list === winget.list ? inventory.readInventory : async () => [], iconPaths = appIcons.displayIcons, getFileIcon = appIcons.readIcon,
    runCommand = winget.run, cleanup = cleanupRecord, selfUpgrade = direct.selfUpgrade, runElevated = winget.runElevated } = options
  let installed = [], checkedAt = null, scan = null, followUp = null, jobs = [], sources = {}, scanError = '', batch = null, icons = {}, iconsStamp = 0
  // 同時真正在跑的安裝工具上限；其餘排隊（MSI 同一時間只能裝一個，開太多只會互撞重試）
  let running = 0
  const waiting = []
  const active = (job) => !['done', 'failed'].includes(job.phase)
  const busy = () => !!batch || jobs.some(active)
  const emit = () => notify(snapshot())
  const decorate = (row) => {
    const entry = catalogFor(row)
    const available = row.available || (entry?.direct && newerVersion(sources[entry.direct]?.version || '', row.version) ? sources[entry.direct].version : '')
    const duplicate = installed.filter((candidate) => candidate.id === row.id && candidate.version === row.version).length > 1
    const exact = !!(row.productCode || row.packageFullName) || !duplicate
    const note = row.missingUninstaller ? '解除安裝程式已遺失；可清除失效紀錄，程式檔案不會刪除。'
      : !exact ? '安裝紀錄缺少唯一識別，暫時無法操作。' : ''
    return { name: row.name, id: row.id, version: row.version, source: row.source, architecture: row.architecture, scope: row.scope,
      key: row.key, catalogKey: entry?.key, site: iconSiteFor(row), category: categoryFor(row), available,
      canUninstall: !row.truncated && exact && !row.missingUninstaller,
      canCleanup: !!(row.missingUninstaller && row.registryPath),
      canUpgrade: !!available && !row.truncated && !duplicate && !row.missingUninstaller, note }
  }
  function snapshot() {
    return { categories: CATEGORIES, checkedAt, scanning: !!scan, scanError, busy: busy(), iconsStamp, batch: batch && { ...batch }, jobs: jobs.map((job) => ({ ...job })), installed: installed.map(decorate),
      catalog: CATALOG.map((entry) => ({ key: entry.key, name: entry.name, group: entry.group, category: entry.group, note: entry.note || '',
        canInstall: !!(entry.id || entry.direct), source: entry.direct ? '官方下載' : entry.source === 'msstore' ? 'Microsoft Store' : entry.id ? 'WinGet' : '官方網站',
        site: entry.site || '', latest: sources[entry.direct]?.version || '', sourceError: sources[entry.direct]?.error || '',
        installedKeys: installed.filter((row) => catalogFor(row)?.key === entry.key).map((row) => row.key) })) }
  }
  // withSources=false：工作做完後的重查只看本機清單，官方版本沿用上次查到的（不連網、不會因網路抖動失敗）
  async function refresh({ withSources = true } = {}) {
    if (scan) { await scan; return snapshot() }
    scanError = ''
    const lookup = withSources || !Object.keys(sources).length
    scan = (async () => {
      const [rows, entries, available] = await Promise.all([list(), records(), lookup ? Promise.all([...new Set(CATALOG.map((entry) => entry.direct).filter(Boolean))].map(async (kind) => {
        try { return [kind, await resolveSource(kind)] } catch { return [kind, { error: '官方版本查詢失敗，可重新整理重試。' }] }
      })) : null])
      installed = inventory.mergeInventory(rows, entries).map((row) => ({ ...row, key: crypto.createHash('sha256').update(row.identity).digest('hex').slice(0, 24) }))
      if (available) sources = Object.fromEntries(available)
      checkedAt = Date.now()
      void loadIcons()
    })()
    emit()
    try { await scan } catch (error) { scanError = error.userMessage || '無法取得程式清單，請稍後重新整理。'; throw error }
    finally { scan = null; emit() }
    return snapshot()
  }
  // 圖示另走 icons()，不塞進每次進度通知；路徑與圖示都快取，失敗就留空用字母代替
  const iconCache = new Map()
  async function loadIcons() {
    const current = installed
    let iconFor
    try { iconFor = await iconPaths() } catch { return }
    const next = {}
    for (const row of current) {
      const candidates = iconFor(row)
      for (const file of Array.isArray(candidates) ? candidates : [candidates].filter(Boolean)) {
        if (!iconCache.has(file)) {
          try {
            const image = await getFileIcon(file)
            iconCache.set(file, image && !image.isEmpty() ? image.toDataURL() : '')
          } catch { iconCache.set(file, '') }
        }
        if (iconCache.get(file)) { next[row.key] = iconCache.get(file); break }
      }
    }
    if (current !== installed) return
    icons = next
    iconsStamp += 1
    emit()
  }
  function assertIdle() {
    if (!checkedAt) throw winget.failure('NOT_READY', '請先完成清單查詢。')
  }
  function assertFree(target) {
    const keys = new Set([target.key, target.entry?.key].filter(Boolean))
    if (jobs.some((job) => active(job) && (keys.has(job.key) || keys.has(job.catalogKey)))) throw winget.failure('BUSY', '這個程式正在處理中，請等待完成。')
  }
  function resolveTarget(request) {
    if (!request || typeof request.key !== 'string' || !['install', 'upgrade', 'uninstall', 'cleanup'].includes(request.action)) throw winget.failure('INVALID', '無效的程式操作。')
    assertIdle()
    const entry = CATALOG.find((item) => item.key === request.key)
    if (request.action === 'install') {
      if (!entry || (!entry.id && !entry.direct)) throw winget.failure('NO_SOURCE', '此程式尚無可驗證的自動安裝來源。')
      if (installed.some((row) => catalogFor(row)?.key === entry.key)) throw winget.failure('INSTALLED', '此程式已安裝，請重新整理或使用更新。')
      const target = { entry, key: entry.key, name: entry.name, id: entry.id, source: entry.source || 'winget' }
      assertFree(target)
      return target
    }
    const row = installed.find((item) => item.key === request.key)
    if (!row) throw winget.failure('NOT_FOUND', '程式清單已變更，請重新整理。')
    const state = decorate(row)
    const allowed = { uninstall: state.canUninstall, upgrade: state.canUpgrade, cleanup: state.canCleanup }
    if (!allowed[request.action]) throw winget.failure('UNSUPPORTED', '這筆程式目前無法執行此操作。')
    const target = { ...row, entry: catalogFor(row) }
    assertFree(target)
    return target
  }
  function launch(request, target) {
    const job = { id: crypto.randomUUID(), key: request.key, catalogKey: target.entry?.key || '', name: target.name, action: request.action, phase: 'starting', message: '準備執行…', progress: null, startedAt: Date.now() }
    // 只丟已結束的舊紀錄：同時跑很多筆時，還在跑的不能被擠掉（擠掉就收不到它的進度與結果）
    const finished = jobs.filter((item) => !active(item))
    const drop = new Set(finished.slice(0, Math.max(0, jobs.length + 1 - 20)).map((item) => item.id))
    jobs = [...jobs.filter((item) => !drop.has(item.id)), job]
    const update = (change) => {
      const current = jobs.find((item) => item.id === job.id)
      if (current && Object.keys(change).every((key) => current[key] === change[key])) return
      jobs = jobs.map((item) => item.id === job.id ? { ...item, ...change } : item)
      emit()
    }
    emit()
    return { job: { ...job }, done: execute(request, target, update) }
  }
  function start(request) {
    return launch(request, resolveTarget(request)).job
  }
  // 一次全部送進佇列，由共用的名額控制同時跑幾筆；每筆做完會重新整理，鍵值含版本，尚未更新的那幾筆仍對得上
  function upgradeAll() {
    assertIdle()
    if (batch) throw winget.failure('BUSY', '全部更新正在進行中。')
    const rows = installed.map(decorate).filter((row) => row.canUpgrade && !jobs.some((job) => active(job) && job.key === row.key))
    if (!rows.length) throw winget.failure('NONE', '目前沒有可更新的程式。')
    batch = { total: rows.length, done: 0, failed: 0 }
    for (const { key } of rows) {
      const row = installed.find((item) => item.key === key)
      const { job, done } = launch({ action: 'upgrade', key }, { ...row, entry: catalogFor(row) })
      void done.then(() => {
        const failed = jobs.find((item) => item.id === job.id)?.phase === 'failed'
        batch = { ...batch, done: batch.done + 1, failed: batch.failed + (failed ? 1 : 0) }
        if (batch.done >= batch.total) batch = null
        emit()
      })
    }
    emit()
    return { count: rows.length }
  }
  // 名額直接交給下一個排隊的人（不先減再加），避免同一瞬間被別人插隊超過上限
  function acquire(update) {
    if (running < PARALLEL) { running += 1; return Promise.resolve() }
    update({ phase: 'queued', progress: null, message: `排隊中：同時最多 ${PARALLEL} 個，前面完成後自動開始。` })
    return new Promise((resolve) => waiting.push(resolve))
  }
  function release() {
    const next = waiting.shift()
    if (next) next()
    else running -= 1
  }
  // 安裝程式（尤其 MSI）同時只能跑一個；撞到就等一下再試
  async function wingetRun(action, target, update) {
    if (action === 'uninstall' && target.packageFullName) {
      if (!/^[A-Za-z0-9_.-]+$/.test(target.packageFullName)) throw winget.failure('INVALID', '套件識別資料無效。')
      return runCommand(winget.powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Remove-AppxPackage -Package '${target.packageFullName}'`], { timeout: 0 })
    }
    for (let attempt = 0; ; attempt++) {
      const result = await run(winget.wingetPath(), winget.actionArgs(action, target), { stallMs: action === 'uninstall' ? 0 : STALL_MS,
        onProgress: ({ percent, size }) => update({ phase: 'running', progress: percent,
          message: action === 'uninstall' ? '正在解除安裝…' : size ? `正在下載 ${size}` : percent !== null ? '正在安裝…' : '正在下載／安裝；需要時 Windows 會要求授權。' }) })
      if (result.stalled) throw winget.failure('STALLED', '下載超過 10 分鐘沒有進度，已放棄；可稍後重新整理再試。')
      if (!IN_PROGRESS.includes(result.code) || attempt >= 30) return fallback(action, target, update, result)
      update({ phase: 'waiting', progress: null, message: '另一個程式正在安裝，等待後自動重試…' })
      await sleep(10000)
    }
  }
  // 背景操作失敗時：先用系統管理員權限重試（移除舊版 MSI 常需要），仍失敗就開原廠安裝畫面（程式使用中、不支援靜默模式）
  async function fallback(action, target, update, result) {
    if (OK.includes(result.code) || NO_RETRY.includes(result.code) || IN_PROGRESS.includes(result.code)) return result
    const args = winget.actionArgs(action, target)
    update({ phase: 'running', progress: null, message: '背景操作失敗，改用系統管理員權限重試…' })
    const elevated = await runElevated(args)
    if (OK.includes(elevated.code) || NO_RETRY.includes(elevated.code)) return elevated
    update({ phase: 'running', progress: null, message: '自動操作仍失敗，已開啟原廠安裝畫面，請依畫面完成（必要時先關閉該程式）。' })
    return runElevated(args.map((arg) => arg === '--silent' ? '--interactive' : arg), { interactive: true })
  }
  // 真正呼叫安裝工具的那段；佔一個名額，做完（不含之後的重查）就讓給下一個
  async function perform(request, target, update, selfUpdate) {
    if (request.action === 'cleanup') return cleanup(target, cacheDir)
    await acquire(update)
    try {
      update({ phase: 'running', progress: null, message: '準備執行…' })
      if (target.entry?.direct && request.action !== 'uninstall') return await install(target.entry.direct, cacheDir, update)
      if (selfUpdate) return await selfUpgrade(target, update)
      const result = await wingetRun(request.action, target, update)
      if (result.code === MISMATCH && request.action === 'upgrade') return { ...(await reinstall(target, update)), replaced: true }
      return result
    } finally {
      release()
    }
  }
  async function execute(request, target, update) {
    const selfUpdate = request.action === 'upgrade' && !!direct.SELF_UPDATERS[target.id]
    try {
      const result = await perform(request, target, update, selfUpdate)
      if (result.code === 0x800401F5) throw winget.failure('UNINSTALLER_MISSING', 'Windows 找不到解除安裝程式；請重新整理，確認是否為失效安裝紀錄。')
      if (result.code === NOT_APPLICABLE) throw winget.failure('NOT_APPLICABLE', 'WinGet 找不到適用這份安裝的更新檔；請用程式內建的更新功能。')
      if (!OK.includes(result.code)) throw winget.failure('INSTALL_FAILED', `操作未完成（代碼 0x${result.code.toString(16).toUpperCase()}）。若程式仍在執行，請先關閉後再試。`)
      update({ phase: 'checking', progress: null, message: '操作已結束，正在重新確認安裝狀態…' })
      // 工具已經成功結束：重查失敗不能把這筆說成失敗
      if (!await rescan().then(() => true, () => false)) {
        update({ phase: 'done', progress: null, message: '操作已結束，但清單重新查詢失敗；請稍後按「重新整理」確認。' })
        return
      }
      if (result.replaced) {
        update({ phase: 'done', progress: null, message: result.code ? '已改用新版安裝，需要重新啟動 Windows。' : '已移除舊版並安裝新版。' })
        return
      }
      const remains = installed.some((row) => row.identity === target.identity && row.version === target.version)
      const present = installed.some((row) => catalogFor(row)?.key === target.entry?.key)
      const verified = request.action === 'install' ? present : !remains
      if (request.action === 'cleanup' && verified) {
        update({ phase: 'done', progress: null, message: '失效紀錄已清除，備份已保存；程式檔案未刪除。' })
        return
      }
      if (!verified && result.code === 0 && !selfUpdate) throw winget.failure('NOT_CONFIRMED', '工具已結束，但安裝紀錄尚未變更；目前無法確認操作成功。請稍後重新整理。')
      update({ phase: 'done', progress: null, message: result.code ? '操作完成，需要重新啟動 Windows。' : verified ? '操作完成，清單已更新。' : selfUpdate ? '已用內建更新程式更新完成。' : '安裝工具已結束，系統清單尚未反映變更；請稍後重新整理。' })
    } catch (error) {
      update({ phase: 'failed', progress: null, message: error.userMessage || '操作失敗，請重新整理後重試。' })
    }
  }
  // 好幾筆同時做完時合併成一次重查：正在查的那次可能早於這筆完成，所以排一次「下一輪」給所有人共用
  function rescan() {
    if (!scan) return refresh({ withSources: false })
    if (!followUp) {
      followUp = scan.catch(() => {}).then(() => {
        followUp = null
        return refresh({ withSources: false })
      })
    }
    return followUp
  }
  // 新版換了安裝技術（例如 Inno → MSI）時 WinGet 拒絕直接更新：先移除舊版再裝新版
  async function reinstall(target, update) {
    update({ phase: 'running', progress: null, message: '新版安裝方式不同，先移除舊版…' })
    const removed = await wingetRun('uninstall', target, update)
    if (!OK.includes(removed.code)) throw winget.failure('INSTALL_FAILED', `新版安裝方式不同，需先移除舊版，但移除未完成（代碼 0x${removed.code.toString(16).toUpperCase()}）；舊版仍保留。`)
    const result = await wingetRun('install', target, update).catch((error) => {
      throw winget.failure('INSTALL_FAILED', `舊版已移除，但新版安裝未完成（${error.userMessage || '安裝工具異常'}）；請重新整理後到「常用程式」或用 WinGet 重新安裝。`)
    })
    if (!OK.includes(result.code)) throw winget.failure('INSTALL_FAILED', `舊版已移除，但新版安裝未完成（代碼 0x${result.code.toString(16).toUpperCase()}）；請重新整理後到「常用程式」或用 WinGet 重新安裝。`)
    return result
  }
  return { snapshot, refresh, start, upgradeAll, busy, icons: () => icons }
}

module.exports = { createInstaller }
