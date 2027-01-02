'use strict'

/**
 * macOS 軟體安裝與管理（Homebrew Cask／Formula ＋ `/Applications/*.app` 盤點）。
 * 與 Windows `app-installer/index.js` 的 `createInstaller` 介面完全相容。
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')
const { CATEGORIES, CATALOG, catalogFor } = require('./darwin-catalog')
const { categoryFor, iconSiteFor } = require('./catalog')
const darwin = require('../platform/darwin')
const { fail } = require('../user-error')

const BREW_UPDATE_MS = 60 * 60_000

function findBrew() {
  for (const p of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    if (fs.existsSync(p)) return p
  }
  return darwin.resolveCommand('brew')
}

function execText(file, args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(file, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PATH: darwin.augmentedPath(process.env.PATH), HOMEBREW_NO_AUTO_UPDATE: '1' }
    }, (err, stdout) => resolve(err && !stdout ? '' : String(stdout || '')))
  })
}

/**
 * 解析 `brew info --json=v2 --installed` 與 `brew outdated --json=v2`（純函式）。
 */
function parseBrewInventory(infoJson, outdatedJson) {
  const outdatedMap = new Map()
  try {
    const out = JSON.parse(String(outdatedJson || '{}'))
    for (const f of Array.isArray(out.formulae) ? out.formulae : []) {
      if (f?.name && f?.current_version) outdatedMap.set(`formula:${f.name}`, String(f.current_version))
    }
    for (const c of Array.isArray(out.casks) ? out.casks : []) {
      if (c?.name && c?.current_version) outdatedMap.set(`cask:${c.name}`, String(c.current_version))
    }
  } catch { /* 略過 */ }

  const rows = []
  try {
    const info = JSON.parse(String(infoJson || '{}'))
    for (const c of Array.isArray(info.casks) ? info.casks : []) {
      const id = String(c.token || '')
      if (!id) continue
      const displayName = (Array.isArray(c.name) && c.name[0]) || id
      const version = String(c.installed || c.version || '')
      rows.push({
        name: displayName,
        id,
        version,
        source: 'Homebrew Cask',
        brewKind: 'cask',
        architecture: process.arch,
        scope: 'user',
        available: outdatedMap.get(`cask:${id}`) || '',
        identity: `brew:cask:${id}`,
        // 顯示名常跟 .app 檔名不同（iTerm2 → iTerm.app），掃資料夾時靠這個去重
        appNames: (Array.isArray(c.artifacts) ? c.artifacts : []).flatMap((a) => (Array.isArray(a?.app) ? a.app : []))
          .filter((app) => typeof app === 'string').map((app) => path.posix.basename(app, '.app')),
        canUninstall: true
      })
    }
    for (const f of Array.isArray(info.formulae) ? info.formulae : []) {
      const id = String(f.name || '')
      if (!id) continue
      const version = String(f.installed?.[0]?.version || f.versions?.stable || '')
      rows.push({
        name: id,
        id,
        version,
        source: 'Homebrew',
        brewKind: 'formula',
        architecture: process.arch,
        scope: 'user',
        available: outdatedMap.get(`formula:${id}`) || '',
        identity: `brew:formula:${id}`,
        canUninstall: true
      })
    }
  } catch { /* 略過 */ }
  return rows
}

/** Info.plist（XML）裡的一個字串欄位 @param {string} xml @param {string} key */
function plistString(xml, key) {
  const hit = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(String(xml || ''))
  return hit ? hit[1].trim() : ''
}

/** brew 失敗的原因：要管理員密碼的（驅動、系統擴充）背景輸入不了，直接給可以貼到終端機的指令 @param {string} stderr @param {string[]} args @param {number|null} code */
function brewFailure(stderr, args, code) {
  if (/sudo|password is required|a terminal is required/i.test(stderr)) return `需要管理員密碼，請在終端機執行：brew ${args.join(' ')}`
  const line = String(stderr || '').split('\n').map((text) => text.trim()).filter((text) => text.startsWith('Error:')).pop()
  return line ? `Homebrew：${line.slice(6).trim().slice(0, 200)}` : `Homebrew 執行失敗（結束碼 ${code}）`
}

/** 掃描 `/Applications/*.app` 與 `~/Applications/*.app` 補齊非 Homebrew 安裝的 App。 */
async function scanMacApps(existingNames) {
  const dirs = ['/Applications', path.join(os.homedir(), 'Applications')]
  const rows = []
  for (const dir of dirs) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (!ent.name.endsWith('.app')) continue
      const appName = ent.name.slice(0, -4)
      if (existingNames.has(appName.toLowerCase())) continue
      const appPath = path.join(dir, ent.name)
      const plistPath = path.join(appPath, 'Contents', 'Info.plist')
      let version = ''
      let bundleId = appName
      try {
        // 不轉 JSON：Info.plist 裡有日期或二進位資料時 plutil 會直接失敗
        const xml = await execText('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', plistPath], 3000)
        version = plistString(xml, 'CFBundleShortVersionString') || plistString(xml, 'CFBundleVersion')
        bundleId = plistString(xml, 'CFBundleIdentifier') || appName
      } catch { /* 無 Info.plist */ }
      existingNames.add(appName.toLowerCase())
      rows.push({
        name: appName,
        id: bundleId,
        version,
        source: 'Applications',
        brewKind: '',
        architecture: process.arch,
        scope: dir.startsWith('/Applications') ? 'machine' : 'user',
        available: '',
        appPath,
        identity: `app:${bundleId}:${appPath}`,
        canUninstall: false
      })
    }
  }
  return rows
}

function createDarwinInstaller({ notify = () => {} } = {}) {
  let installed = []
  let checkedAt = null
  let scan = null
  let jobs = []
  let scanError = ''
  let batch = null
  let brewUpdatedAt = 0
  const icons = {}
  const iconsStamp = 0

  const active = (job) => !['done', 'failed'].includes(job.phase)
  const busy = () => !!batch || jobs.some(active)
  const emit = () => notify(snapshot())

  function decorate(row) {
    const entry = catalogFor(row)
    return {
      name: row.name,
      id: row.id,
      version: row.version,
      source: row.source,
      architecture: row.architecture,
      scope: row.scope,
      key: row.key,
      catalogKey: entry?.key,
      site: entry?.site || iconSiteFor(row),
      category: entry?.group || categoryFor(row),
      available: row.available || '',
      canUninstall: row.canUninstall === true,
      canCleanup: false,
      canUpgrade: Boolean(row.available && row.brewKind),
      note: row.brewKind ? '' : '非 Homebrew 安裝；請至「應用程式」資料夾移除。'
    }
  }

  function snapshot() {
    const hasBrew = Boolean(findBrew())
    return {
      categories: CATEGORIES,
      checkedAt,
      scanning: !!scan,
      scanError,
      busy: busy(),
      iconsStamp,
      batch: batch && { ...batch },
      jobs: jobs.map((j) => ({ ...j })),
      installed: installed.map(decorate),
      catalog: CATALOG.map((entry) => ({
        key: entry.key,
        name: entry.name,
        group: entry.group,
        category: entry.group,
        note: hasBrew ? (entry.note || '') : '請先安裝 Homebrew（https://brew.sh）',
        canInstall: hasBrew,
        source: entry.kind === 'cask' ? 'Homebrew Cask' : 'Homebrew',
        site: entry.site || '',
        latest: '',
        sourceError: '',
        installedKeys: installed.filter((r) => catalogFor(r)?.key === entry.key).map((r) => r.key)
      }))
    }
  }

  async function refresh() {
    if (scan) { await scan; return snapshot() }
    scanError = ''
    scan = (async () => {
      const brew = findBrew()
      let brewRows = []
      if (brew) {
        // 不先更新 Homebrew 自己的清單，就永遠看不到新版；一小時內更新過就不再等
        if (Date.now() - brewUpdatedAt > BREW_UPDATE_MS) {
          await execText(brew, ['update', '--quiet'], 60_000)
          brewUpdatedAt = Date.now()
        }
        const [infoJson, outdatedJson] = await Promise.all([
          execText(brew, ['info', '--json=v2', '--installed'], 25_000),
          execText(brew, ['outdated', '--json=v2'], 25_000)
        ])
        brewRows = parseBrewInventory(infoJson, outdatedJson)
      }
      const seenNames = new Set(brewRows.flatMap((r) => [r.name, ...(r.appNames || [])]).map((name) => name.toLowerCase()))
      const appRows = await scanMacApps(seenNames)
      installed = [...brewRows, ...appRows].map((row) => ({
        ...row,
        key: crypto.createHash('sha256').update(row.identity).digest('hex').slice(0, 24)
      }))
      checkedAt = Date.now()
    })()
    emit()
    try { await scan } catch (err) {
      scanError = err?.userMessage || '無法取得 macOS 程式清單，請稍後重試。'
      throw err
    } finally {
      scan = null
      emit()
    }
    return snapshot()
  }

  function runBrew(args) {
    const brew = findBrew()
    if (!brew) return Promise.reject(fail('NO_BREW', '尚未安裝 Homebrew，請先至 https://brew.sh 安裝。'))
    return new Promise((resolve, reject) => {
      const child = spawn(brew, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, PATH: darwin.augmentedPath(process.env.PATH), HOMEBREW_NO_AUTO_UPDATE: '1' }
      })
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000) })
      child.on('error', () => reject(fail('BREW_FAILED', '無法執行 Homebrew。')))
      child.on('close', (code) => (code === 0 ? resolve() : reject(fail('BREW_FAILED', brewFailure(stderr, args, code)))))
    })
  }

  function start(request) {
    if (!request || typeof request.key !== 'string' || !['install', 'upgrade', 'uninstall'].includes(request.action)) {
      throw fail('INVALID', '無效的程式操作。')
    }
    if (!checkedAt) throw fail('NOT_READY', '請先完成清單查詢。')
    let args = []
    let name = ''
    let catalogKey = ''
    if (request.action === 'install') {
      const entry = CATALOG.find((e) => e.key === request.key)
      if (!entry) throw fail('NO_SOURCE', '找不到這個推薦程式。')
      args = entry.kind === 'cask' ? ['install', '--cask', entry.brew] : ['install', entry.brew]
      name = entry.name
      catalogKey = entry.key
    } else {
      const row = installed.find((r) => r.key === request.key)
      if (!row || !row.brewKind) throw fail('UNSUPPORTED', '此程式無法由 Homebrew 管理。')
      const verb = request.action === 'upgrade' ? 'upgrade' : 'uninstall'
      args = row.brewKind === 'cask' ? [verb, '--cask', row.id] : [verb, row.id]
      name = row.name
      catalogKey = catalogFor(row)?.key || ''
    }
    const job = { id: crypto.randomUUID(), key: request.key, catalogKey, name, action: request.action, phase: 'running', message: '執行 Homebrew 中…', progress: null, startedAt: Date.now() }
    jobs = [...jobs.slice(-19), job]
    emit()
    void runBrew(args).then(async () => {
      jobs = jobs.map((j) => (j.id === job.id ? { ...j, phase: 'done', message: '完成' } : j))
      emit()
      await refresh().catch(() => {})
    }, (err) => {
      jobs = jobs.map((j) => (j.id === job.id ? { ...j, phase: 'failed', message: err?.userMessage || '操作失敗' } : j))
      emit()
    })
    return { ...job }
  }

  function upgradeAll() {
    if (!checkedAt) throw fail('NOT_READY', '請先完成清單查詢。')
    const targets = installed.filter((r) => r.available && r.brewKind)
    if (!targets.length) throw fail('NONE', '目前沒有可更新的 Homebrew 程式。')
    batch = { total: targets.length, done: 0, failed: 0 }
    emit()
    void runBrew(['upgrade']).then(async () => {
      batch = { total: targets.length, done: targets.length, failed: 0 }
      emit()
      batch = null
      await refresh().catch(() => {})
    }, async (err) => {
      batch = { total: targets.length, done: 0, failed: targets.length }
      emit()
      batch = null
      // 整批失敗也可能更新了一部分，重讀才知道剩哪些
      await refresh().catch(() => {})
      scanError = err?.userMessage || '更新失敗，請稍後重試。'
      emit()
    })
    return { ...batch }
  }

  return {
    snapshot,
    status: () => snapshot(),
    busy,
    refresh,
    start,
    upgradeAll,
    icons: () => ({ ...icons })
  }
}

module.exports = {
  createDarwinInstaller,
  parseBrewInventory,
  plistString,
  brewFailure,
  findBrew
}
