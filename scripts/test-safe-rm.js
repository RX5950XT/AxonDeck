/**
 * 回歸：遞迴刪除遇到 junction／symlink 時，**不可以刪到連結對面的真資料**。
 * 用法：node scripts/test-safe-rm.js
 *
 * 要看 Node 24 的 `rmSync` 真的會穿過 junction（這支測試存在的原因）：
 *   ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe scripts/test-safe-rm.js
 * 那時「rmSync 對照組」會印出 followed=true。
 */
const fs = require('fs')
const path = require('path')
const { tempDir } = require('./lib/test-temp')
const { removeTreeSync } = require('../src/main/safe-rm')

let passed = 0
let failed = 0
function ok(name, cond, detail = '') {
  if (cond) passed += 1
  else failed += 1
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ` — ${detail}`}`)
}

function fixture() {
  const base = tempDir('safe-rm-')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(outside, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(outside, 'model.gguf'), 'precious')
  fs.writeFileSync(path.join(outside, 'nested', 'deep.bin'), 'precious')
  fs.writeFileSync(path.join(base, 'outside-file.txt'), 'precious')

  const victim = path.join(base, 'victim')
  fs.mkdirSync(path.join(victim, 'a', 'b'), { recursive: true })
  fs.writeFileSync(path.join(victim, 'a', 'plain.txt'), 'bye')
  fs.writeFileSync(path.join(victim, 'a', 'readonly.txt'), 'bye')
  fs.chmodSync(path.join(victim, 'a', 'readonly.txt'), 0o444)
  fs.symlinkSync(outside, path.join(victim, 'models'), 'junction')
  fs.symlinkSync(outside, path.join(victim, 'a', 'b', 'deep-junction'), 'junction')
  let fileLink = false
  try {
    fs.symlinkSync(path.join(base, 'outside-file.txt'), path.join(victim, 'file-link.txt'), 'file')
    fileLink = true
  } catch {
    // 檔案型 symlink 在沒開發人員模式的 Windows 需要權限，建不起來就不測這一種
  }
  const intact = () => fs.existsSync(path.join(outside, 'model.gguf'))
    && fs.existsSync(path.join(outside, 'nested', 'deep.bin'))
    && fs.readFileSync(path.join(base, 'outside-file.txt'), 'utf8') === 'precious'
  return { outside, victim, intact, fileLink }
}

const t = fixture()
removeTreeSync(t.victim)
ok('刪完之後資料夾本身不見了', !fs.existsSync(t.victim))
ok('junction 對面的真資料一個都沒少（含深層的 junction）', t.intact())
ok('唯讀檔也刪得掉（沒有卡在 EPERM）', !fs.existsSync(t.victim))
if (t.fileLink) ok('檔案型 symlink 只拆連結', t.intact())

// 單獨刪一個 junction 本身
const single = fixture()
removeTreeSync(path.join(single.victim, 'models'))
ok('直接刪 junction：連結消失、對面還在', !fs.existsSync(path.join(single.victim, 'models')) && single.intact())

// 不存在的路徑：安靜結束
let threw = false
try { removeTreeSync(path.join(single.victim, 'no-such')) } catch { threw = true }
ok('不存在的路徑不丟錯', !threw)

// 對照組：這個執行環境的 rmSync 會不會穿過 junction（只印出來，不算成敗）
const control = fixture()
// Node 24 的 rmSync 連唯讀檔都刪不掉（EPERM），對照組先把唯讀拿掉，只看它穿不穿 junction
fs.chmodSync(path.join(control.victim, 'a', 'readonly.txt'), 0o666)
try {
  fs.rmSync(control.victim, { recursive: true, force: true }) // rm-ok: 對照組，就是要看它會不會穿過去
  console.log(`INFO  rmSync 對照組（node ${process.version}）：followed=${!control.intact()}`)
} catch (error) {
  console.log(`INFO  rmSync 對照組（node ${process.version}）丟錯：${error.code}`)
}

// ===== 性質測試：亂數產生的情境下規則都要成立 =====
const fc = require('fast-check')
const { resolveIn } = require('../src/main/workspace/files')

/** 跑一組性質；失敗時 fast-check 會縮到最小反例印出來 */
function property(name, prop, runs) {
  try {
    fc.assert(prop, { numRuns: runs })
    ok(name, true)
  } catch (error) {
    ok(name, false, String(error.message).split('\n').slice(0, 6).join(' | '))
  }
}

// 任意形狀的樹（檔案、唯讀檔、資料夾連結任意深度混搭）：刪完樹不見、連結對面一個都沒少
const SEG = fc.constantFrom('a', 'b', 'c')
const ENTRY = fc.record({ dir: fc.array(SEG, { maxLength: 3 }), name: fc.constantFrom('f1', 'f2', 'j1', 'j2'), kind: fc.constantFrom('file', 'readonly', 'junction') })
property('任意樹：刪完自己不見、連結對面的真資料不少', fc.property(fc.array(ENTRY, { maxLength: 12 }), (entries) => {
  const t = fixture()
  for (const { dir, name, kind } of entries) {
    const parent = path.join(t.victim, 'gen', ...dir)
    const target = path.join(parent, name)
    try {
      fs.mkdirSync(parent, { recursive: true })
      if (fs.existsSync(target)) continue
      if (kind === 'junction') fs.symlinkSync(t.outside, target, 'junction')
      else {
        fs.writeFileSync(target, 'x')
        if (kind === 'readonly') fs.chmodSync(target, 0o444)
      }
    } catch {
      // 前面的項目已經把路徑上某段做成檔案或連結：這一筆建不起來就略過
    }
  }
  removeTreeSync(t.victim)
  return !fs.existsSync(t.victim) && t.intact()
}), 25)

// 工作區的路徑關卡：亂組的相對／絕對路徑，放行的一定在專案裡且沒穿過連結；該放行的不能誤擋
{
  const base = tempDir('resolve-in-')
  const root = path.join(base, 'proj')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true })
  fs.mkdirSync(path.join(`${root}-evil`), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
  // 不分大小寫的檔案系統（Windows、macOS 預設）上 `LINK` 也是那個連結
  const foldCase = fs.existsSync(path.join(root, 'LINK'))
  const PART = fc.constantFrom('..', '.', 'a', 'b', 'x', 'link', 'Link', 'proj', 'proj-evil', '')
  const HEAD = fc.constantFrom('', root, `${root}-evil`, outside, base, path.parse(root).root)
  const REL = fc.tuple(HEAD, fc.array(PART, { maxLength: 6 }), fc.constantFrom('/', '\\'))
    .map(([head, parts, sep]) => (head ? [head, ...parts] : parts).join(sep))

  property('resolveIn：放行⇔在專案裡且沒穿過連結', fc.property(REL, (rel) => {
    const lexical = path.resolve(root, rel)
    const inside = path.relative(root, lexical)
    const parts = inside.split(path.sep).map((p) => (foldCase ? p.toLowerCase() : p))
    const escapes = inside === '..' || inside.startsWith(`..${path.sep}`)
    const expectOk = !escapes && !path.isAbsolute(inside) && parts[0] !== 'link'
    let got
    try {
      got = resolveIn(root, rel)
    } catch (error) {
      return !expectOk && error.code === 'BAD_PATH'
    }
    return expectOk && got === lexical
  }), 500)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
