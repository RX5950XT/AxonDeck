'use strict'

/**
 * 檔案操作：不管怎麼複製、搬移、改名、刪除、還原，使用者的資料一份都不能少、也不能被蓋掉。
 * 全部在暫存資料夾裡用真的檔案跑；垃圾桶那幾條要 POSIX 路徑，只在 macOS／Linux 跑。
 * 用法：node scripts/test-files.js
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { pathToFileURL } = require('node:url')
const { fc, property, run } = require('./lib/property')
const { tempDir } = require('./lib/test-temp')

const posixOnly = process.platform === 'win32' ? '要 POSIX 路徑' : ''
// 先指到暫存，載入後才不會碰到真的垃圾桶
process.env.XDG_DATA_HOME = tempDir('xdg-')

const rawFs = require('../src/main/raw-fs')
const { removeTreeSync } = require('../src/main/safe-rm')
const paths = require('../src/main/explorer/paths')
const files = require('../src/main/explorer/fs')
const operations = require('../src/main/explorer/operations')
const workspace = require('../src/main/workspace/files')
const clipboard = require('../src/main/explorer/clipboard-formats')
const textEncoding = require('../src/main/text-encoding')
const zip = require('../src/main/explorer/zip')
const archiver = require('../src/main/explorer/archive-linux')
const recycleLinux = require('../src/main/explorer/recycle-linux')
const recycleDarwin = require('../src/main/explorer/recycle-darwin')

const DIR = fc.constantFrom('a', 'b', '資料 夾')
const FILE = fc.constantFrom('x.txt', 'x (2).txt', 'n', 'a', '.hid', "q'%41#.tar.gz")
/** 一棵樹：{ dir: [層], name, text }；同一個位置先到先贏 */
const TREE = fc.array(fc.record({ dir: fc.array(DIR, { maxLength: 3 }), name: FILE, text: fc.string({ maxLength: 8 }) }), { maxLength: 8 })

function grow(base, tree) {
  for (const { dir, name, text } of tree) {
    const parent = path.join(base, ...dir)
    try {
      fs.mkdirSync(parent, { recursive: true })
      fs.writeFileSync(path.join(parent, name), text, { flag: 'wx' })
    } catch { /* 前面已經有同名的東西 */ }
  }
}

/** 整棵樹的樣子：相對路徑 → 內容（資料夾是 null） */
function shape(base, rel = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
    const at = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) { out[at] = null; shape(base, at, out) } else out[at] = fs.readFileSync(path.join(base, at), 'utf8')
  }
  return out
}
const texts = (tree) => Object.values(tree).filter((t) => t !== null).sort()

/** 每一輪一個新的工作區，裡面有來源 src 與目的地 dst */
function stage(src, dst = []) {
  const base = tempDir('files-')
  for (const [name, tree] of [['src', src], ['dst', dst]]) {
    fs.mkdirSync(path.join(base, name))
    grow(path.join(base, name), tree)
  }
  return { base, src: path.join(base, 'src'), dst: path.join(base, 'dst') }
}
const children = (dir) => fs.readdirSync(dir).map((name) => path.join(dir, name))
const POLICY = fc.constantFrom('rename', 'skip')

property('複製：來源原封不動，目的地原有的一個都沒被改到，完成的每一份內容都一樣', [TREE, TREE, POLICY], async (from, to, collision) => {
  const at = stage(from, to)
  const [src, dst] = [shape(at.src), shape(at.dst)]
  const result = await operations.run({ mode: 'copy', sources: children(at.src), destination: at.dst, collision })
  assert.deepEqual(shape(at.src), src)
  const after = shape(at.dst)
  for (const [rel, text] of Object.entries(dst)) assert.equal(after[rel], text)
  assert.equal(result.failedItems, 0)
  result.paths.forEach((dest, i) => {
    const pair = [dest, result.sources[i]].map((p) => (fs.statSync(p).isDirectory() ? shape(p) : fs.readFileSync(p, 'utf8')))
    assert.deepEqual(pair[0], pair[1])
  })
}, { runs: 60 })

property('搬移再復原：中途一份都沒少，復原後跟原本一模一樣', [TREE, TREE, POLICY], async (from, to, collision) => {
  const at = stage(from, to)
  const before = shape(at.base)
  const result = await operations.run({ mode: 'move', sources: children(at.src), destination: at.dst, collision })
  assert.deepEqual(texts(shape(at.base)), texts(before))
  await operations.undo(result.id)
  assert.deepEqual(shape(at.base), before)
}, { runs: 60 })

property('資料夾搬不進自己或自己底下，被擋下時什麼都沒變', [TREE, fc.array(DIR, { maxLength: 2 })], async (tree, tail) => {
  const at = stage(tree)
  const own = path.join(at.src, 'a')
  const inner = path.join(own, ...tail)
  try { fs.mkdirSync(inner, { recursive: true }) } catch { return }
  const before = shape(at.base)
  await assert.rejects(workspace.moveEntry(at.src, 'a', path.relative(at.src, inner)))
  if (tail.length) for (const mode of ['move', 'copy']) assert.equal((await operations.run({ mode, sources: [own], destination: inner })).completedItems, 0)
  assert.deepEqual(shape(at.base), before)
}, { runs: 40 })

property('跨磁碟搬移（改名會失敗的那種）：結果跟同磁碟一樣；目的地有東西就不動它，來源也還在', [TREE, fc.boolean()], async (tree, occupied) => {
  const at = stage(tree, occupied ? [{ dir: [], name: 'x.txt', text: '別人的' }] : [])
  const source = shape(at.src)
  const dest = path.join(at.dst, occupied ? 'x.txt' : 'moved')
  const file = occupied ? path.join(at.src, 'one') : at.src
  if (occupied) fs.writeFileSync(file, '我的')
  const { rename } = rawFs.promises
  rawFs.promises.rename = async () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }) }
  try {
    if (occupied) await assert.rejects(paths.moveTree(file, dest))
    else await paths.moveTree(file, dest)
  } finally {
    rawFs.promises.rename = rename
  }
  if (occupied) assert.deepEqual([fs.readFileSync(dest, 'utf8'), fs.readFileSync(file, 'utf8')], ['別人的', '我的'])
  else assert.deepEqual([shape(dest), fs.existsSync(at.src)], [source, false])
}, { runs: 40 })

property('挑檔名：挑出來的一定還沒人用、還在同一個資料夾、副檔名不變', [TREE, FILE], (tree, name) => {
  const at = stage(tree)
  const dest = files.uniqueDest(at.src, name)
  assert.ok(!fs.existsSync(dest))
  assert.equal(path.dirname(dest), at.src)
  assert.equal(path.extname(dest), path.extname(name))
  if (!fs.existsSync(path.join(at.src, name))) assert.equal(path.basename(dest), name)
}, { runs: 40 })

property('專案檔案樹：新增、改名、搬移撞名時一律拒絕，不會蓋掉任何內容', [TREE, FILE, FILE, fc.array(DIR, { maxLength: 2 })], async (tree, name, other, dir) => {
  const at = stage(tree)
  const before = texts(shape(at.src))
  const attempt = (action) => action().catch((error) => assert.match(error.code, /^[A-Z_]+$/))
  await attempt(() => workspace.createEntry(at.src, dir.join('/'), name, false))
  await attempt(() => workspace.renameEntry(at.src, name, other))
  await attempt(() => workspace.moveEntry(at.src, other, dir.join('/')))
  const after = texts(shape(at.src))
  for (const text of before) {
    assert.ok(after.includes(text))
    after.splice(after.indexOf(text), 1)
  }
  assert.ok(after.every((text) => text === ''))
}, { runs: 60 })

property('存檔：讀出來就是剛剛寫的；別人改過之後拿舊版本來存會被擋', [fc.string(), fc.string()], async (first, second) => {
  const root = tempDir('save-')
  // 開頭的 BOM 是編碼標記不是內容
  const [a, b] = [first, second].map((text) => text.replace(/^\ufeff+/, '').replaceAll('\0', ''))
  const saved = await workspace.writeFile(root, 'f.txt', a)
  assert.equal((await workspace.readFile(root, 'f.txt')).content, a)
  const later = new Date(saved.mtimeMs + 5000)
  fs.utimesSync(path.join(root, 'f.txt'), later, later)
  await assert.rejects(workspace.writeFile(root, 'f.txt', b, saved.mtimeMs), { code: 'STALE' })
  assert.equal(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), a)
}, { runs: 60 })

property('文字編碼：認出來的編碼存回去，一個位元組都不變', [fc.constantFrom('utf8', 'utf8bom', 'utf16le'), fc.string({ unit: 'grapheme' })], (encoding, raw) => {
  const text = raw.replace(/^\ufeff+/, '').replaceAll('\0', '')
  const bytes = textEncoding.encode(text, encoding)
  const back = textEncoding.decode(bytes)
  assert.deepEqual(back, { content: text, encoding })
  assert.equal(textEncoding.encodingOfBom(bytes), encoding)
})

property('剪貼簿的檔案清單：寫出去再讀回來路徑一樣、剪下還是複製也一樣', [fc.array(fc.array(FILE, { minLength: 1, maxLength: 3 }), { maxLength: 4 }), fc.constantFrom('cut', 'copy')], (list, mode) => {
  const full = list.map((segs) => path.resolve(path.sep, ...segs))
  const text = [mode, ...full.map((p) => pathToFileURL(p).href)].join('\n')
  assert.deepEqual(clipboard.parseGnomeCopiedFiles(text), { mode, paths: full })
})

property('剪貼簿裡是亂七八糟的東西：只會當成沒有檔案，不會丟錯', fc.string(), (text) => {
  for (const full of clipboard.parseGnomeCopiedFiles(text).paths) assert.ok(path.isAbsolute(full))
})

// ===== 垃圾桶（macOS 的 ~/.Trash 與 Linux 的 XDG Trash）=====
const TRASH_NAME = fc.oneof(FILE, fc.string({ minLength: 1, maxLength: 20, unit: 'grapheme' })
  .filter((name) => !/[/\0]/.test(name) && name !== '.' && name !== '..' && Buffer.byteLength(name) < 120 && name === name.normalize('NFC')))
const BINS = {
  Linux: { list: async () => (await recycleLinux.list()).entries.map((e) => ({ key: e.recycleKey, from: e.originalPath })), ...pick(recycleLinux) },
  macOS: (() => {
    const bin = tempDir('mac-trash-')
    return {
      list: async () => (await recycleDarwin.list(bin)).map((e) => ({ key: e.key, from: e.originalPath })),
      trash: (full) => recycleDarwin.trash(full, bin),
      restore: (key) => recycleDarwin.restore(key, bin),
      purge: (key) => recycleDarwin.purge(key, bin),
      empty: () => recycleDarwin.empty(bin)
    }
  })()
}
function pick({ trash, restore, purge, empty }) { return { trash, restore, purge, empty } }

for (const [system, bin] of Object.entries(BINS)) {
  // Linux 那支會先叫系統的 gio；Mac 上裝了 gio 的話，檔案會進 Mac 真正的垃圾桶
  const skip = system === 'Linux' && process.platform !== 'linux' ? '只在 Linux 跑' : posixOnly
  property(`${system} 垃圾桶：丟進去清單看得到，還原後名字位置內容都一樣；原位被占走就改名，不蓋掉`, [TRASH_NAME, TREE, fc.boolean(), fc.boolean()], async (name, tree, asDir, occupied) => {
    const at = stage(tree)
    const full = path.join(at.dst, name)
    if (asDir) fs.renameSync(at.src, full)
    else fs.writeFileSync(full, '內容')
    const before = asDir ? shape(full) : '內容'
    await bin.trash(full)
    assert.ok(!fs.existsSync(full))
    const row = (await bin.list()).find((e) => e.from === full)
    assert.ok(row, '清單裡找不到剛丟的')
    if (occupied) fs.writeFileSync(full, '後來的')
    const { path: dest } = await bin.restore(row.key)
    assert.deepEqual(asDir ? shape(dest) : fs.readFileSync(dest, 'utf8'), before)
    if (occupied) assert.equal(fs.readFileSync(full, 'utf8'), '後來的')
    else assert.equal(dest, full)
    assert.ok(!(await bin.list()).some((e) => e.key === row.key))
  }, { runs: 60, skip })

  property(`${system} 垃圾桶：永久刪除只刪選的那個，清空後一個不剩`, fc.uniqueArray(FILE, { minLength: 1 }), async (names) => {
    const at = stage([])
    for (const name of names) {
      fs.writeFileSync(path.join(at.src, name), name)
      await bin.trash(path.join(at.src, name))
    }
    const listed = await bin.list()
    assert.deepEqual(listed.map((e) => path.basename(e.from)).sort(), [...names].sort())
    await bin.purge(listed[0].key)
    assert.deepEqual((await bin.list()).map((e) => e.key).sort(), listed.slice(1).map((e) => e.key).sort())
    await bin.empty()
    assert.deepEqual(await bin.list(), [])
  }, { runs: 15, skip })
}

property('垃圾桶的鍵被竄改（想跳到外面）：一律擋下，不碰任何檔案', fc.oneof(fc.string(), fc.constantFrom('..', '.', '../x', 'a/../../x', 'x\0')), async (raw) => {
  const at = stage([{ dir: [], name: 'x.txt', text: '別動' }])
  for (const key of [raw, `xdg|${raw}`, `darwin-trash|${raw}`]) {
    await recycleLinux.restore(key).then(() => assert.fail('不該成功'), (error) => assert.match(error.code || '', /^[A-Z_]+$/))
    await recycleDarwin.restore(key, path.join(at.src, 'x.txt')).then(() => assert.fail('不該成功'), (error) => assert.match(error.code || '', /^[A-Z_]+$/))
  }
  assert.deepEqual(shape(at.src), { 'x.txt': '別動' })
})

// ===== 遞迴刪除：絕不穿過連結 =====
const ENTRY = fc.record({ dir: fc.array(DIR, { maxLength: 3 }), name: fc.constantFrom('f1', 'f2', 'j1', 'j2'), kind: fc.constantFrom('file', 'readonly', 'junction') })
property('刪掉任意一棵樹：自己整個不見，連結對面的真資料一個都不少', [fc.array(ENTRY, { maxLength: 12 }), TREE, fc.constantFrom('sync', 'explorer', 'workspace')], async (entries, treasure, how) => {
  const at = stage([], treasure)
  const victim = path.join(at.src, 'victim')
  fs.mkdirSync(victim)
  for (const { dir, name, kind } of entries) {
    const parent = path.join(victim, ...dir)
    const target = path.join(parent, name)
    try {
      fs.mkdirSync(parent, { recursive: true })
      if (kind === 'junction') fs.symlinkSync(at.dst, target, 'junction')
      else {
        fs.writeFileSync(target, 'x', { flag: 'wx' })
        if (kind === 'readonly') fs.chmodSync(target, 0o444)
      }
    } catch { /* 前面的項目已經占了這個位置 */ }
  }
  const before = shape(at.dst)
  if (how === 'sync') removeTreeSync(victim)
  else if (how === 'explorer') await files.removeEntry(victim, { permanent: true })
  else await workspace.removeEntry(at.src, 'victim')
  assert.ok(!fs.existsSync(victim))
  assert.deepEqual(shape(at.dst), before)
}, { runs: 60 })

property('專案裡的路徑關卡：放行 ⇔ 真的在專案裡，而且沒穿過連結', (() => {
  const PART = fc.constantFrom('..', '.', 'a', 'b', 'link', 'Link', 'proj', 'proj-evil', '')
  return [fc.constantFrom('', 'root', 'evil', 'outside', 'disk'), fc.array(PART, { maxLength: 6 }), fc.constantFrom('/', path.sep)]
})(), (() => {
  const base = tempDir('gate-')
  const root = path.join(base, 'proj')
  const outside = path.join(base, 'outside')
  for (const dir of [path.join(root, 'a', 'b'), `${root}-evil`, outside]) fs.mkdirSync(dir, { recursive: true })
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
  const foldCase = fs.existsSync(path.join(root, 'LINK'))
  const heads = { '': '', root, evil: `${root}-evil`, outside, disk: path.parse(root).root }
  return (head, parts, sep) => {
    const rel = (head ? [heads[head], ...parts] : parts).join(sep)
    const full = path.resolve(root, rel)
    const steps = path.relative(root, full).split(path.sep).map((p) => (foldCase ? p.toLowerCase() : p))
    if (steps[0] === '..' || steps[0] === 'link' || path.isAbsolute(path.relative(root, full))) {
      assert.throws(() => workspace.resolveIn(root, rel), { code: 'BAD_PATH' })
    } else assert.equal(workspace.resolveIn(root, rel), full)
  }
})(), { runs: 500 })

// ===== 壓縮檔 =====
/** 自己組一個 .zip（標準格式），名字想寫什麼就寫什麼——別人給的壓縮檔就是這樣 */
function zipOf(rows) {
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
  let at = 0
  const central = []
  const body = rows.map(({ name, text, deflate }) => {
    const raw = Buffer.from(text)
    const data = deflate ? zlib.deflateRawSync(raw) : raw
    const label = Buffer.from(name)
    const meta = Buffer.concat([u16(0x800), u16(deflate ? 8 : 0), u32(0), u32(zlib.crc32(raw)), u32(data.length), u32(raw.length), u16(label.length), u16(0)])
    central.push(Buffer.concat([Buffer.from('PK\x01\x02'), u16(20), u16(20), meta, u16(0), u16(0), u16(0), u32(0), u32(at), label]))
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), u16(20), meta, label, data])
    at += local.length
    return local
  })
  const index = Buffer.concat(central)
  return Buffer.concat([...body, index, Buffer.from('PK\x05\x06'), u32(0), u16(rows.length), u16(rows.length), u32(index.length), u32(at), u16(0)])
}
const PACKED = fc.uniqueArray(fc.record({
  name: fc.array(fc.constantFrom('a', 'b', '資料', '..', '.', '', 'C:', 'x.txt'), { minLength: 1, maxLength: 4 }).chain((p) => fc.constantFrom('/', '\\').map((sep) => p.join(sep))),
  text: fc.string(), deflate: fc.boolean()
}), { selector: (r) => r.name, maxLength: 6 })
property('打開別人給的 .zip：正常的檔案解出來內容一樣；想寫到外面的一個都出不去', PACKED, async (rows) => {
  const { base, dst } = stage([])
  const archive = path.join(base, 'in.zip')
  fs.writeFileSync(archive, zipOf(rows))
  const before = Object.keys(shape(base)).filter((k) => !k.startsWith('dst/'))
  await zip.extract(archive, [''], dst, (dir, name) => path.join(dir, name)).catch((error) => assert.ok(error.userMessage || error.code, error.stack))
  assert.deepEqual(Object.keys(shape(base)).filter((k) => !k.startsWith('dst/')), before)
  const safe = rows.map((r) => ({ ...r, parts: r.name.split(/[\\/]/) })).filter((r) => r.parts.every((p) => p && !['..', '.', 'C:'].includes(p)))
  const out = shape(dst)
  const names = rows.map((r) => r.name.split(/[\\/]/).filter(Boolean).join('/'))
  // 同一個名字既是檔案又是資料夾的壓縮檔本來就放不下
  if (names.some((n) => names.some((m) => m === n ? false : m.startsWith(`${n}/`)) || names.indexOf(n) !== names.lastIndexOf(n))) return
  for (const r of safe) assert.equal(out[r.parts.join('/')], r.text)
}, { runs: 150 })

property('壓縮再解開：內容一模一樣，原本的檔案與同名的壓縮檔都不會被蓋掉', [TREE, fc.constantFrom('zip', '7z', 'tar.gz')], async (tree, format) => {
  const tools = archiver.detectTools()
  fc.pre(archiver.compressTool(format, tools) && children(stage(tree).src).length)
  const { base, src } = stage(tree)
  fs.writeFileSync(path.join(base, `src.${format}`), '舊的')
  const before = shape(src)
  const made = await archiver.compress({ sources: [src], format, tools })
  const { path: out } = await archiver.extract({ archive: made.path, mode: 'folder' })
  assert.notEqual(out, src)
  const inner = fs.existsSync(path.join(out, 'src')) ? path.join(out, 'src') : out
  assert.deepEqual([shape(inner), shape(src)], [before, before])
  assert.equal(fs.readFileSync(path.join(base, `src.${format}`), 'utf8'), '舊的')
}, { runs: 25, skip: process.platform === 'linux' ? '' : 'Windows 與 macOS 用系統內建的' })

run()
