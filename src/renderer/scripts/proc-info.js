/** 處理程序「它在做什麼」：從指令列、檔案說明與代管的服務整理成一句看得懂的話。純函式。 */

/** Chromium 系（瀏覽器、Electron、WebView2）的子程序種類 */
const CHROMIUM_TYPES = {
  renderer: '網頁內容', 'gpu-process': '畫面繪製', utility: '背景工具', 'crashpad-handler': '當機回報',
  crashpad: '當機回報', ppapi: '外掛', broker: '權限中介', zygote: '程序產生器'
}
const CHROMIUM_UTILITIES = [
  [/network/i, '網路'], [/audio/i, '聲音'], [/storage/i, '儲存'], [/video_capture/i, '鏡頭'], [/node/i, '背景程式']
]
/** 檔名太普通時要帶上資料夾才認得出是誰 */
const GENERIC_SCRIPT = /^(?:index|main|cli|server|app|run|start|bin|__main__|bundle)\.[a-z]+$/i
const SCRIPT_HOSTS = /^(?:node|nodejs|bun|deno|python[\d.]*w?|pythonw|py|ruby|perl|php|java|javaw|wscript|cscript)$/i
const SHELLS = /^(?:cmd|pwsh|powershell|bash|sh|zsh)$/i

/** 指令列 → 參數（引號包起來的算一個） */
export function splitArgs(command) {
  return (String(command || '').match(/"[^"]*"|[^\s"]+(?:"[^"]*")?/g) || []).map((part) => part.replace(/"/g, ''))
}

function scriptLabel(args) {
  const at = args.findIndex((arg) => arg === '-m' || arg === '-jar')
  if (at >= 0 && args[at + 1]) return args[at + 1].split(/[\\/]/).pop()
  if (args.some((arg) => arg === '-e' || arg === '-c' || arg === '--eval')) return '一小段指令'
  const file = args.find((arg) => !arg.startsWith('-'))
  if (!file) return ''
  const parts = file.split(/[\\/]/).filter(Boolean)
  const base = parts.pop() || ''
  // node_modules/vite/bin/vite.js 這種看檔名就懂；server/index.js 要往上找一個有意義的名字
  const folder = GENERIC_SCRIPT.test(base) ? parts.reverse().find((part) => !/^(?:dist|bin|lib|src|build|out|cjs|esm|mcp|server|scripts?|app)$/i.test(part)) : ''
  const rest = args.slice(args.indexOf(file) + 1).filter((arg) => !arg.startsWith('-') && !/^(?:[a-z]:)?[\\/]/i.test(arg)).slice(0, 2)
  // npx-cli.js @scope/pkg 就是平常打的 npx @scope/pkg
  return [folder ? `${folder}/${base}` : base.replace(/^(np[mx])-cli\.js$/, '$1'), ...rest].join(' ')
}

function chromiumLabel(args) {
  const type = args.find((arg) => arg.startsWith('--type='))?.slice(7)
  if (!type) return ''
  if (type === 'renderer' && args.includes('--extension-process')) return '擴充功能'
  if (type === 'utility') {
    const sub = args.find((arg) => arg.startsWith('--utility-sub-type='))?.slice(19) || ''
    return CHROMIUM_UTILITIES.find(([re]) => re.test(sub))?.[1] || CHROMIUM_TYPES.utility
  }
  return CHROMIUM_TYPES[type] || type
}

/**
 * @param {string} name 程序名（不含 .exe）
 * @param {{ command?: string, services?: string } | undefined} info
 * @returns {string} 空字串＝沒什麼好補充的
 */
export function describeProcess(name, info) {
  if (!info) return ''
  // 每個使用者一份的服務會帶亂碼尾巴（剪貼簿使用者服務_1594e8）
  if (info.services) return info.services.replace(/_[0-9a-f]{4,}(?=、|$)/g, '')
  const args = splitArgs(info.command).slice(1)
  const chromium = chromiumLabel(args)
  if (chromium) return chromium
  if (SCRIPT_HOSTS.test(name)) return scriptLabel(args)
  if (SHELLS.test(name)) {
    const at = args.findIndex((arg) => /^(?:\/[cks]|-c|-command|-file)$/i.test(arg))
    return at < 0 ? '' : args.slice(at).filter((arg) => !/^\/[a-z]$/i.test(arg) && !arg.startsWith('-')).join(' ').slice(0, 160)
  }
  return args.join(' ').slice(0, 160)
}

/** 搜尋用的文字。瀏覽器子程序的參數又長又都一樣，搜什麼都會中，只留種類 */
export function searchText(name, info) {
  if (!info) return ''
  return `${/\s--type=/.test(info.command) ? '' : info.command} ${describeProcess(name, info)}`.toLowerCase()
}

/** 工作管理員那種好懂的名字：檔案說明（Microsoft Edge），沒有才用檔名（msedge） */
export function friendlyName(name, info) {
  const text = String(info?.description || '').trim()
  // 有些程式把說明填成檔名、版權宣告或一整段介紹
  return text && text.length <= 60 && !/^(?:todo|application|exe)\b|\.exe$/i.test(text) ? text : name
}
