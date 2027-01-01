'use strict'

/**
 * 路徑規則：在不在裡面、上一層是誰、屬於哪個專案、哪些名字收得下。
 * 三個平台的規則都在這裡驗（平台當參數傳進去），不必真的有那台機器。
 * 用法：node scripts/test-paths.js
 */

const assert = require('node:assert/strict')
const path = require('node:path')
const { fc, property, run } = require('./lib/property')
const { isInside, pathKey } = require('../src/main/path-inside')
const paths = require('../src/main/explorer/paths')
const { matchesSearchFilters } = require('../src/main/explorer/search-filter')
const { locateInProjects } = require('../src/main/terminal/links')
const { projectIdOf } = require('../src/main/script-launch')
const { sanitizePlaces } = require('../src/main/explorer/places')

const PLATFORM = fc.constantFrom('win32', 'darwin', 'linux')
// 故意放互為前綴、只差大小寫的名字：「/a/foo」不可以算在「/a/fo」裡
const SEG = fc.constantFrom('fo', 'foo', 'Foo', 'foo bar', '專案', 'a.b', '-x', '$1')
const SEGS = fc.array(SEG, { maxLength: 4 })
const rootOf = (platform) => (platform === 'win32' ? 'D:\\' : '/')
const join = (platform, segs) => rootOf(platform) + segs.join(platform === 'win32' ? '\\' : '/')
const same = (platform, a, b) => (platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase())
const here = (segs) => join(process.platform, segs)

property('在裡面 ⇔ 一段一段比，前面每一段都一樣（磁碟根也成立）', [PLATFORM, SEGS, SEGS], (platform, root, full) => {
  const expected = root.length <= full.length && root.every((seg, i) => same(platform, seg, full[i]))
  assert.equal(isInside(join(platform, root), join(platform, full), platform), expected)
}, { runs: 1000 })

property('結尾多一條斜線、中間繞一圈 .. 不影響結果', [PLATFORM, SEGS, SEGS], (platform, root, tail) => {
  const sep = platform === 'win32' ? '\\' : '/'
  const base = join(platform, root)
  const full = join(platform, [...root, ...tail])
  assert.ok(isInside(base + (base.endsWith(sep) ? '' : sep), full, platform))
  assert.ok(isInside(base, `${full}${full.endsWith(sep) ? '' : sep}x${sep}..`, platform))
})

property('空路徑不在任何東西裡，也沒有東西在空路徑裡', [PLATFORM, SEGS], (platform, segs) => (
  !isInside('', join(platform, segs), platform) && !isInside(join(platform, segs), '', platform)
))

property('同一個位置 ⇔ 互相在對方裡面', [PLATFORM, SEGS, SEGS], (platform, a, b) => {
  const [x, y] = [join(platform, a), join(platform, b)]
  assert.equal(paths.samePath(x, y, platform), isInside(x, y, platform) && isInside(y, x, platform))
  assert.equal(pathKey(x, platform) === pathKey(y, platform), paths.samePath(x, y, platform))
})

property('一直往上一層走，每次剛好少一段，最後停在根目錄（回空字串）', SEGS, (segs) => {
  let current = here(segs)
  for (let left = segs.length; left > 0; left -= 1) {
    const parent = paths.parentOf(current)
    assert.equal(parent, here(segs.slice(0, left - 1)))
    current = parent
  }
  assert.equal(paths.parentOf(current), '')
})

property('絕對路徑整理兩次跟一次一樣；亂七八糟的字串只會被擋，不會回奇怪的東西', fc.oneof(fc.string(), SEGS.map(here), fc.anything()), (raw) => {
  let full
  try {
    full = paths.resolveAbs(raw)
  } catch (error) {
    assert.equal(error.code, 'BAD_PATH')
    return
  }
  assert.ok(path.isAbsolute(full))
  assert.ok(!full.split(/[\\/]/).includes('..'))
  assert.equal(paths.resolveAbs(full), full)
}, { runs: 1000 })

property('收得下的檔名一定只有一層：接在資料夾後面還是在那個資料夾裡', [fc.oneof(fc.string(), fc.array(fc.constantFrom('..', '/', '\\', 'a', ' ', '.', 'CON'), { maxLength: 5 }).map((p) => p.join(''))), SEGS], (raw, segs) => {
  let name
  try {
    name = paths.checkName(raw)
  } catch (error) {
    assert.equal(error.code, 'BAD_NAME')
    return
  }
  assert.equal(path.dirname(path.join(here(segs), name)), here(segs))
}, { runs: 1000 })

const PROJECTS = fc.uniqueArray(SEGS, { maxLength: 6, selector: (segs) => here(segs).toLowerCase() })
  .map((list) => list.map((segs, i) => ({ id: `p${i}`, path: here(segs), segs })))

property('檔案屬於「裝得下它、而且最深」的那個專案；腳本啟動與終端機連結答案一樣', [PROJECTS, SEGS], (projects, file) => {
  const owners = projects.filter((p) => p.segs.length <= file.length && p.segs.every((seg, i) => same(process.platform, seg, file[i])))
  const deepest = owners.sort((a, b) => b.segs.length - a.segs.length)[0]
  const full = here(file)
  assert.equal(projectIdOf(projects, full), deepest?.id || '')
  const located = locateInProjects(full, projects)
  assert.equal(located?.projectId, deepest?.id)
  // 相對路徑接回專案根目錄要變回原本那個檔
  if (deepest) assert.ok(paths.samePath(path.join(deepest.path, located.relPath), full))
}, { runs: 500 })

property('搜尋限定位置：只留那個資料夾底下的，不限定就全留', [SEGS, SEGS], (location, file) => {
  const hit = { name: 'x', path: here(file), dir: false, size: 1, mtimeMs: 1 }
  assert.equal(matchesSearchFilters(hit, { location: here(location) }), isInside(here(location), here(file)))
  assert.ok(matchesSearchFilters(hit, {}))
})

property('側欄常用位置：不管設定檔裝什麼都整理得出合法清單，再整理一次不變', fc.oneof(fc.anything(), fc.array(fc.record({
  id: fc.oneof(fc.constantFrom('a', 'b', 'bad id'), fc.string()), label: fc.string(), path: fc.oneof(SEGS.map(here), fc.string()), hidden: fc.boolean()
}))), (raw) => {
  const once = sanitizePlaces(raw)
  assert.deepEqual(sanitizePlaces(once), once)
  assert.equal(new Set(once.map((p) => p.id)).size, once.length)
})

run()
