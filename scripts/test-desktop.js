'use strict'

/**
 * Linux 的桌面項目（捷徑、開機啟動、檔案關聯）：純文字規則，三個平台都跑得動。
 * 用法：node scripts/test-desktop.js
 */

const assert = require('node:assert/strict')
const { fc, property, run } = require('./lib/property')
const { tempDir } = require('./lib/test-temp')
const { quoteExec } = require('../src/main/desktop-exec')
const openWith = require('../src/main/explorer/open-with-linux')
const associations = require('../src/main/linux-associations')
const autostart = require('../src/main/linux-autostart')
const { parseDesktopFile } = require('../src/main/app-installer/linux-backend')
const fs = require('node:fs')
const path = require('node:path')

// 檔名可以有引號、錢字號、反斜線、百分號、空白、中文；只有換行與 NUL 不會出現在執行檔路徑
const PIECE = fc.constantFrom('a', 'Axon Deck', '"', "'", '`', '$HOME', '\\', '\\s', '%', '%f', '%%', ' ', '專案', '(1)', '&', ';', '#', '=')
const FILE = fc.array(PIECE, { minLength: 1, maxLength: 6 }).map((parts) => `/opt/${parts.join('')}x`)
const ID = fc.constantFrom('axondeck.desktop', 'org.gnome.TextEditor.desktop', 'vlc.desktop', 'code.desktop')
const MIME = fc.constantFrom('text/plain', 'image/png', 'video/mp4', 'audio/mpeg', 'application/pdf')

property('任何執行檔路徑寫進捷徑再讀回來，啟動的就是同一個檔', [FILE, fc.array(FILE, { maxLength: 2 })], (exec, files) => {
  for (const text of [associations.desktopEntry({ exec: quoteExec(exec), mimes: [] }), autostart.desktopEntry({ exec })]) {
    const entry = openWith.parseDesktop(text)
    assert.equal(openWith.expandExec(entry.exec, files)[0], exec)
  }
}, { runs: 1000 })

property('開啟方式：%f 帶到的就是那個檔，每個檔各是一個參數，不會被拆開', fc.array(FILE, { minLength: 1, maxLength: 3 }), (files) => {
  assert.deepEqual(openWith.expandExec('app --flag %F', files), ['app', '--flag', ...files])
  assert.deepEqual(openWith.expandExec('app %f', files), ['app', files[0]])
  assert.deepEqual(openWith.expandExec('app', files), ['app', ...files])
})

property('捷徑檔是任意文字：讀不懂就當沒有，不會丟錯', fc.oneof(fc.string(), fc.array(fc.constantFrom('[Desktop Entry]', 'Name=', 'Exec=', 'Exec="', 'a', '\\', '%', '\n', '='), { maxLength: 12 }).map((p) => p.join(''))), (text) => {
  const entry = openWith.parseDesktop(text)
  assert.ok(openWith.expandExec(entry.exec, ['/x']).every((arg) => typeof arg === 'string'))
  const app = parseDesktopFile(text, '/usr/share/applications/a.desktop')
  assert.ok(app === null || (app.name && app.exec))
}, { runs: 500 })

// ===== 預設程式清單 =====
const ROWS = fc.uniqueArray(fc.tuple(MIME, fc.uniqueArray(ID, { minLength: 1, maxLength: 3 })), { selector: ([mime]) => mime })
const listText = (rows) => `[Default Applications]\n${rows.map(([mime, ids]) => `${mime}=${ids.join(';')}\n`).join('')}`
const readList = (text) => Object.fromEntries(String(text).split('\n').filter((l) => /^[^[#=][^=]*=/.test(l))
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).split(';').filter(Boolean)]))

property('登記檔案關聯：使用者已經選好的程式一個都不動，只補還沒人管的', [ROWS, fc.uniqueArray(MIME), fc.dictionary(MIME, fc.constant('vlc.desktop')), fc.boolean()], (rows, mimes, defaults, blank) => {
  const before = blank ? {} : Object.fromEntries(rows)
  const merged = associations.mergeMimeapps(blank ? '' : listText(rows), associations.DESKTOP_ID, mimes, defaults)
  const after = readList(merged.text)
  for (const [mime, ids] of Object.entries(before)) assert.deepEqual(after[mime], ids)
  for (const mime of mimes) {
    if (!before[mime]) assert.deepEqual(after[mime], defaults[mime] ? undefined : [associations.DESKTOP_ID])
  }
  // 再登記一次不會重複寫
  assert.equal(associations.mergeMimeapps(merged.text, associations.DESKTOP_ID, mimes, defaults).text, merged.text)
})

property('解除登記：只拿掉我們自己，別的程式與順序都留著', ROWS, (rows) => {
  const after = readList(associations.stripMimeapps(listText(rows), associations.DESKTOP_ID))
  const expected = rows.map(([mime, ids]) => [mime, ids.filter((id) => id !== associations.DESKTOP_ID)]).filter(([, ids]) => ids.length)
  assert.deepEqual(after, Object.fromEntries(expected))
})

property('任何副檔名都對得到一種檔案類型，而且不含會弄壞清單的字', fc.stringMatching(/^[a-z0-9]{1,8}$/), (ext) => {
  assert.match(associations.mimeOf(`.${ext.toUpperCase()}`), /^[\w.+-]+\/[\w.+-]+$/)
})

// ===== 開機啟動 =====
property('開機啟動：最後一次按開就是開、按關就是關；別人的同名檔不會被刪', [fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), FILE, fc.boolean()], (clicks, execPath, foreign) => {
  const env = { HOME: tempDir('autostart-') }
  const file = autostart.desktopPath(env)
  if (foreign) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '[Desktop Entry]\nName=別的程式\nExec=other\n')
    autostart.setEnabled(false, { env, execPath })
    assert.ok(fs.existsSync(file))
  }
  for (const on of clicks) autostart.setEnabled(on, { env, execPath })
  assert.equal(autostart.isEnabled({ env }), clicks.at(-1))
}, { runs: 60 })

property('程式搬家（更新後檔名不同）：開機啟動會跟過去，沒搬就不重寫', [FILE, FILE], (before, after) => {
  const env = { HOME: tempDir('autostart-') }
  assert.equal(autostart.refresh({ env, execPath: after }), false)
  autostart.setEnabled(true, { env, execPath: before })
  assert.equal(autostart.refresh({ env, execPath: after }), before !== after)
  const entry = openWith.parseDesktop(fs.readFileSync(autostart.desktopPath(env), 'utf8'))
  assert.equal(openWith.splitExec(entry.exec).map((a) => a.replaceAll('%%', '%'))[0], after)
  assert.equal(autostart.refresh({ env, execPath: after }), false)
}, { runs: 60 })

run()
