'use strict'

/**
 * 找檔案：檔名索引、資料夾搜尋、專案搜尋。規則只有一條：跟「老老實實逐一比對」的結果一樣。
 * 用法：node scripts/test-search.js
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { fc, property, run } = require('./lib/property')
const { tempDir } = require('./lib/test-temp')
const { removeTreeSync } = require('../src/main/safe-rm')
const index = require('../src/main/explorer/linux-index')
const { compileMatcher, searchLocal, SKIP_DESCEND } = require('../src/main/explorer/linux-search')
const { rankHits } = require('../src/main/explorer/rank')
const { sanitizeSearchFilters } = require('../src/main/explorer/search-filter')
const workspaceSearch = require('../src/main/workspace/search')

const slash = (p) => p.replaceAll('\\', '/')
const NAME = fc.constantFrom('readme.md', 'README.txt', 'Café', '報告 (2).pdf', 'a+b[1].js', 'photo.PNG', 'İx', 'x', 'node_modules', '.config')
const TREE = fc.array(fc.record({ dir: fc.array(NAME, { maxLength: 3 }), name: NAME }), { maxLength: 12 })
const QUERY = fc.constantFrom('readme', 'README', 'a', '報告', '(2)', '+b[', '*.md', 'r*e.???', '?', '*', '.', 'é', 'x', '沒這個')

function grow(root, tree) {
  for (const { dir, name } of tree) {
    try {
      fs.mkdirSync(path.join(root, ...dir), { recursive: true })
      fs.writeFileSync(path.join(root, ...dir, name), '', { flag: 'wx' })
    } catch { /* 這個位置已經有別的東西 */ }
  }
}

/** 對照組：自己走一遍。跳過的資料夾名字要看得到、裡面不看 */
function walk(dir, descend = index.shouldDescend, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = `${dir}/${entry.name}`
    out.push({ name: entry.name, path: full, dir: entry.isDirectory() })
    if (entry.isDirectory() && descend(entry.name)) walk(full, descend, out)
  }
  return out
}
const key = (hits) => hits.map((h) => `${h.dir ? 'd' : 'f'} ${slash(h.path)}`).sort()

/** 對照組的比對規則：沒有萬用字元就是「包含」，有的話一個字一個字對 */
function wild(pattern, name) {
  const [p, n] = [pattern.toLowerCase(), name.toLowerCase()]
  if (!/[*?]/.test(p)) return n.includes(p)
  const at = (i, j) => {
    if (i === p.length) return j === n.length
    if (p[i] === '*') return at(i + 1, j) || (j < n.length && at(i, j + 1))
    return j < n.length && (p[i] === '?' || p[i] === n[j]) && at(i + 1, j + 1)
  }
  return at(0, 0)
}

property('檔名比對：* 是任意長度、? 是一個字、其他字照字面、不分大小寫', [
  fc.array(fc.constantFrom('a', 'B', '.', '+', '(', '[', '$', '\\d', '*', '?', '中'), { minLength: 1, maxLength: 5 }).map((p) => p.join('')),
  fc.array(fc.constantFrom('a', 'A', 'b', '.', '+', '(', '[', '$', '\\d', '中', 'd'), { minLength: 1, maxLength: 6 }).map((p) => p.join(''))
], (pattern, name) => {
  // 路徑分隔符的樣式走「包含」，不在這條規則裡
  if (pattern.includes('\\') && /[*?]/.test(pattern)) return
  assert.equal(compileMatcher(pattern)(name), wild(pattern, name))
}, { runs: 2000 })

property('索引：查到的跟逐一比對一樣；存檔再讀回來、改動後更新，答案還是一樣', [TREE, TREE, QUERY, fc.nat(20)], async (before, after, query, pick) => {
  const root = slash(tempDir('index-'))
  grow(root, before)
  const idx = index.createFileIndex()
  const ask = (target) => key(target.query(compileMatcher(query), { needle: /[*?]/.test(query) ? '' : query, limit: 1e6 }))
  const expected = () => key(walk(root).filter((e) => wild(query, e.name)))
  await idx.build([root])
  assert.deepEqual(ask(idx), expected())

  const file = path.join(tempDir('saved-'), 'i.gz')
  await idx.save(file)
  const loaded = index.createFileIndex()
  assert.ok(await loaded.load(file))
  assert.deepEqual(ask(loaded), expected())

  // 刪一些、加一些。資料夾時間在同一毫秒內看不出變動，所以通知「這個資料夾變了」
  const all = walk(root)
  if (all.length) removeTreeSync(all[pick % all.length].path)
  grow(root, after)
  const touched = async (dir) => {
    await loaded.touch(dir)
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && index.shouldDescend(e.name)) await touched(`${dir}/${e.name}`)
  }
  await touched(root)
  assert.deepEqual(ask(loaded), expected())
}, { runs: 60 })

property('索引檔壞掉或被截斷：當成沒有索引，不會丟錯也不會讀出怪東西', fc.uint8Array({ maxLength: 60 }), async (bytes) => {
  const file = path.join(tempDir('broken-'), 'i.gz')
  fs.writeFileSync(file, bytes)
  assert.equal(await index.createFileIndex().load(file), null)
}, { runs: 40 })

property('索引裡的檔名跳脫：任何名字寫出去再讀回來都一樣，而且只占一行', fc.string({ unit: fc.constantFrom('\\', 't', 'n', '\t', '\n', '\r', 'a', '中') }), (name) => {
  const text = index.escapeName(name)
  assert.ok(!/[\t\n\r]/.test(text))
  assert.equal(index.unescapeName(text), name)
})

property('資料夾搜尋：不多不少，就是底下名字符合的那些', [TREE, QUERY], async (tree, query) => {
  const root = tempDir('local-')
  grow(root, tree)
  const result = await searchLocal(query, { root })
  // 這裡只跳過常見的大資料夾，隱藏資料夾照樣進去（使用者就站在這個資料夾裡）
  const expected = walk(slash(root), (name) => !SKIP_DESCEND.has(name)).filter((e) => wild(query, e.name))
  assert.deepEqual(key(result.hits), key(expected))
}, { runs: 60 })

property('排序：不多不少、名字完全一樣的排最前面', [fc.array(NAME), NAME], (names, query) => {
  const hits = names.map((name, i) => ({ name, path: `/d${i}/${name}`, dir: false }))
  const ranked = rankHits(query, hits)
  assert.deepEqual(key(ranked), key(hits))
  const exact = ranked.map((h) => h.name.toLowerCase() === query.toLowerCase())
  if (exact.includes(true)) assert.ok(exact[0] || ranked[0].name.toLowerCase().startsWith(query.toLowerCase()))
})

property('搜尋條件是任意東西：一律整理成合法條件，再整理一次不變', fc.oneof(fc.anything(), fc.record({
  type: fc.oneof(fc.constantFrom('image', 'dir', 'files'), fc.string()), minSize: fc.anything(), maxSize: fc.anything(), fromMs: fc.anything(), toMs: fc.anything(), location: fc.string()
})), (raw) => {
  const once = sanitizeSearchFilters(raw)
  assert.deepEqual(sanitizeSearchFilters(once), once)
}, { runs: 500 })

const noProbe = require('../src/main/native-probe').resolveProbeExe() ? '' : '沒有 axondeck-probe'
property('專案裡找檔名：命中的都真的存在而且名字符合，沒跳過的一個都不漏', [TREE, fc.constantFrom('readme', 'README', '報告', 'x', '(2)'), fc.boolean()], async (tree, query, caseSensitive) => {
  const root = tempDir('project-')
  grow(root, tree)
  const fold = (s) => (caseSensitive ? s : s.toLowerCase())
  const { hits } = await workspaceSearch.search(root, query, caseSensitive, 'name')
  for (const hit of hits) {
    assert.ok(fs.existsSync(path.join(root, hit.rel)))
    assert.ok(fold(path.basename(hit.rel)).includes(fold(query)))
  }
  const skipped = (rel) => rel.split('/').slice(0, -1).some((seg) => !index.shouldDescend(seg))
  const expected = walk(slash(root)).filter((e) => !e.dir && fold(e.name).includes(fold(query))).map((e) => e.path.slice(root.length + 1)).filter((rel) => !skipped(rel))
  const got = hits.map((h) => slash(h.rel))
  for (const rel of expected) assert.ok(got.includes(rel), `少了 ${rel}`)
}, { runs: 40, skip: noProbe })

run()
