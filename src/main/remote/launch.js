'use strict'

/**
 * 手機「新對話」：開終端機、（有指定模型就）自己啟動 CLI、等它準備好、送出第一句。
 * 在電腦這端做完，手機開到一半鎖螢幕也不會只做一半。
 */

const { setTimeout: delay } = require('timers/promises')

const QUIET_MS = 1400
const READY_MS = 45 * 1000
/** 模型代號：只收這些字，不讓它變成別的指令 */
const MODEL_RE = /^[A-Za-z0-9][\w.:/@[\]-]{0,119}$/
const EFFORT_RE = /^[a-z]{2,12}$/
const said = (re, value) => typeof value === 'string' && re.test(value)
const safeModel = (value) => said(MODEL_RE, value)
const safeEffort = (value) => said(EFFORT_RE, value)
/** 各家啟動時指定模型與思考強度的寫法。OpenCode 沒有，要先開好對話再接上去（`opencode-api.js`） */
const FLAGS = {
  claude: { model: '--model', effort: '--effort ' },
  codex: { model: '-m', effort: '-c model_reasoning_effort=' },
  grok: { model: '--model', effort: '--reasoning-effort ' },
  agy: { model: '--model', effort: '--effort ' }
}
/** 接在啟動指令後面的參數；沒指定就是空字串 */
function startFlags(preset, model, effort) {
  const flags = Object.hasOwn(FLAGS, preset) ? FLAGS[preset] : null
  if (!flags) return ''
  return [safeModel(model) && `${flags.model} "${model}"`, safeEffort(effort) && `${flags.effort}${effort}`].filter(Boolean).join(' ')
}

const paste = (text) => `\u001b[200~${text.replace(/\u001b\[20[01]~/g, '')}\u001b[201~`

/** 剛開好的終端機最後一次有輸出是什麼時候、印了什麼；`index.js` 每次收到畫面就記 @type {Map<string, { at: number, bytes: number, text: string }>} */
const output = new Map()
const noteOutput = (id, data) => {
  const row = output.get(id)
  if (row) output.set(id, { at: Date.now(), bytes: row.bytes + data.length, text: (row.text + data).slice(-12000) })
}

/** 啟動時先跳出來的選單（信任資料夾、登入、更新）：這時打字會變成亂選 */
const MENU = /esc to cancel|enter to (?:confirm|select|continue)|do you trust|press enter to|↑\/↓ navigate/i
/** 等使用者按完選單的時間 */
const MENU_MS = 10 * 60 * 1000
const plain = (text) => text.replace(/\u001b\[\d*C/g, ' ').replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g, '')

async function settled(id, atLeast, within = READY_MS) {
  const limit = Date.now() + within
  while (Date.now() < limit) {
    const row = output.get(id)
    if (!row) return
    if (row.bytes > atLeast && Date.now() - row.at > QUIET_MS) return
    await delay(200)
  }
}

/** 等到 CLI 真的可以收字：選單要使用者自己按掉；CLI 沒開起來就絕不能打，那句話會被殼層當成指令執行 */
async function ready(terminal, id, preset, atLeast, within = MENU_MS) {
  await settled(id, atLeast)
  if (preset === 'shell') return
  const limit = Date.now() + within
  while (MENU.test(plain(output.get(id)?.text || ''))) {
    const { bytes } = output.get(id)
    output.set(id, { ...output.get(id), text: '' })
    await settled(id, bytes, limit - Date.now())
    if (Date.now() >= limit) throw Object.assign(new Error('MENU_OPEN'), { code: 'MENU_OPEN' })
  }
  if (await terminal.programAlive(id) === false) throw Object.assign(new Error('CLI_GONE'), { code: 'CLI_GONE' })
}

/** @param {{ writeSession: (id: string, data: string) => any }} terminal */
async function type(terminal, id, words) {
  // 結尾是 `@檔案` 時 CLI 的檔案清單還開著，Enter 會變成選檔案；補一格空白先收掉它
  const text = /(?:^|\s)@\S+$/.test(words) ? `${words} ` : words
  await terminal.writeSession(id, text.startsWith('/') && !text.includes('\n') ? text : paste(text))
  await delay(250)
  // 打 `/` 時各家會跳指令清單，上面也寫著「↑/↓ Navigate」；看有沒有跳選單只看按下 Enter 以後的畫面
  const row = output.get(id)
  if (row) output.set(id, { ...row, text: '' })
  await terminal.writeSession(id, '\r')
}

/**
 * @param {{ writeSession: (id: string, data: string) => any, programAlive: (id: string) => Promise<boolean | null> }} terminal
 * @param {{ id: string, preset: string }} session
 * @param {{ command: string, before?: string[], text: string }} words `command` 是還沒打的啟動指令，`before` 是第一句之前要先打的設定指令
 */
async function firstWords(terminal, { id, preset }, { command, before = [], text }) {
  output.set(id, { at: Date.now(), bytes: 0, text: '' })
  try {
    if (command) {
      await settled(id, 1)
      await terminal.writeSession(id, `${command}\r`)
    }
    if (!text && !before.length) return
    // 殼層提示字元與啟動指令本身也算輸出；CLI 的畫面一定比這多
    await ready(terminal, id, preset, preset === 'shell' ? 1 : (output.get(id)?.bytes || 0) + 1500)
    for (const line of before) { await type(terminal, id, line); await delay(900) }
    if (text) await type(terminal, id, text)
  } finally { output.delete(id) }
}

/** 使用者就在手機前面等，跳出來的確認不用等太久 */
const CONFIRM_MS = 60 * 1000
/** 對跑著的 CLI 連打幾行指令；前一行跳出確認（換模型會問）就等使用者按完再打下一行，不替他按 */
async function typeLines(terminal, { id, preset }, lines) {
  if (output.has(id)) throw Object.assign(new Error('STARTING'), { code: 'STARTING' })
  try {
    for (const line of lines) {
      output.set(id, { at: Date.now(), bytes: 0, text: '' })
      await type(terminal, id, line)
      await delay(1200)
      // 沒跳選單就不等它安靜：做事中的 CLI 會一直動
      if (MENU.test(plain(output.get(id).text))) await ready(terminal, id, preset, 0, CONFIRM_MS)
      else if (await terminal.programAlive(id) === false) throw Object.assign(new Error('CLI_GONE'), { code: 'CLI_GONE' })
    }
  } finally { output.delete(id) }
}

/** 終端機標題：拿掉 CLI 放在最前面的轉圈符號；殼層把自己的執行檔路徑當標題時不算數 */
const SHELL_PATH = /[\\/](?:(?:pwsh|powershell|cmd|wsl)\.exe|bash|zsh|fish|sh)$/i
const titleOf = (row) => String((row.renamed && row.title) || row.agentTitle || (!SHELL_PATH.test(row.osTitle || '') && row.osTitle) || row.title || '').replace(/^[\s·*✢✳✶✻✽◐◑◒◓\u2801-\u28ff]+\s+/u, '')

module.exports = { titleOf, type, typeLines, firstWords, startFlags, safeModel, safeEffort, noteOutput }
