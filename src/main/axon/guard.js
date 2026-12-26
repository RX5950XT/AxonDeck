'use strict'

/**
 * 免核准模式（比照 Claude Code bypass）：日常刪檔、改檔、跑指令、關一般程式、呼叫 MCP 一律直接做，不跳核准打擾。
 * 只守最後一道極端防線：格式化／清空整顆磁碟或根目錄、關機重開機、MCP 付款。
 */

const HEAD = '(?:^|[;&|{(\\n"\'`]|/c\\s|\\bsudo\\s|\\bxargs\\s)\\s*'
/** 刪整個磁碟根目錄（C:\、/）或整個家目錄（~、$HOME、%USERPROFILE%） */
const WIPE_ROOT_RE = new RegExp(
  `${HEAD}(?:rm|ri|rd|rmdir|del|erase|remove-item)(?:\\.exe)?\\b[^;&|\\n]*?(?:\\s["']?(?:[a-z]:[\\\\/]\\*?|\\/\\*?|~[\\\\/]?|\\$home|%userprofile%)[\\\\/]?["']?(?=\\s|$|[;&|]))`,
  'i'
)

const SHELL_RULES = [
  ['disk', /\b(?:format-volume|clear-disk|remove-partition|diskpart)\b/i],
  ['disk', /\bformat(?:\.com)?\s+[a-z]:/i],
  ['disk', WIPE_ROOT_RE],
  ['power', /\b(?:stop-computer|restart-computer|logoff)\b/i],
  ['power', new RegExp(`${HEAD}shutdown(?:\\.exe)?\\s`, 'i')]
]

/**
 * macOS／Linux 等價的指令。前面可以接 sudo／env／完整路徑，但一定要在「指令的位置」（見 commandStarts），
 * 免得 `echo reboot`、`grep mkfs` 這種純文字也跳出來問。
 */
/** 指令前面的包裝。只有真的會帶值的選項才吃下一個字：`xargs -0 grep x` 的 grep 是指令，不是 -0 的值 */
const POSIX_WRAPPERS = [
  ['(?:sudo|doas|pkexec)', '-[ugpCThURD]|--(?:user|group|host|prompt|chdir|chroot)'],
  ['env', '-[uCS]|--(?:unset|chdir)'],
  ['xargs', '-[nIPLsdEa]|--(?:max-args|max-procs|replace|delimiter|arg-file)'],
  ['nice', '-n|--adjustment'],
  ['time', '-[fo]'],
  ['timeout', '-[ks]|--(?:signal|kill-after)', '\\s+\\d\\S*'],
  ['ssh', '-[pilFoJLRDWbcemOQSw]', '\\s+[^\\s-]\\S*'],
  ['(?:exec|command|nohup|setsid|caffeinate|systemd-run)', '-[apu]']
].map(([name, valued, first = '']) => `${name}(?:\\s+(?:(?:${valued})\\s+[^\\s-]\\S*|-[\\w-]+(?:=\\S+)?))*${first}\\s+`).join('|')
const POSIX_PREFIX = `(?:(?:${POSIX_WRAPPERS}|(?:then|do|else|if|while|until|!)\\s+|\\w+=[^\\s"']*(?:"[^"]*"|'[^']*')?\\s+)*\\\\?(?:/(?:usr/)?(?:local/)?s?bin/)?)`
/** 根目錄、系統資料夾、整個家目錄 */
const POSIX_ROOT = '(?:/(?:home|users|system|library|applications|usr|etc|var|boot|bin|sbin|lib|opt|private|root)?|~|\\$home|\\$\\{home\\})'
/** 別人的家目錄、整顆外接碟；底下的單一檔案不算，所以只在遞迴刪除時看 */
const POSIX_PLACE = '/(?:home|users|volumes|mnt|(?:run/)?media(?:/[^/\\s"\']+)?)/'
const POSIX_PLACE_NAME = `(?:["']${POSIX_PLACE}[^/"']+/?["']|${POSIX_PLACE}(?:\\\\.|[^/\\s"'\\\\])+)`
const POSIX_TAIL = '/?["\']?\\.?\\*?["\']?(?=\\s|$|[;&|)])'
const POSIX_DISK = '/dev/(?:r?disk|sd|hd|vd|xvd|nvme|mmcblk|mapper/)'
/** 從指令名稱開始比對 */
const POSIX_RULES = [
  ['disk', new RegExp(`rm\\b[^;&|\\n]*?\\s["']?${POSIX_ROOT}["']?${POSIX_TAIL}`, 'iy')],
  ['disk', new RegExp(`rm\\b(?=[^;&|\\n]*\\s-(?:-recursive|\\w*r))[^;&|\\n]*?\\s${POSIX_PLACE_NAME}${POSIX_TAIL}`, 'iy')],
  // 有加檔名條件的（`find ~ -name .DS_Store -delete`）是一般清理
  ['disk', new RegExp(`find\\s+["']?${POSIX_ROOT}["']?/?(?:\\s+-(?:mindepth|maxdepth|type|xdev|mount|depth)(?:\\s+\\w+)?)*\\s+-(?:delete|exec(?:dir)?\\s+(?:\\S*/)?rm)\\b`, 'iy')],
  ['disk', new RegExp(`(?:parted\\b[^;&|\\n]*\\s(?:mklabel|mktable|mkpart|rm)\\b|(?:fdisk|gdisk|cfdisk)\\s+["']?/dev/)`, 'iy')],
  ['disk', new RegExp(`(?:tee\\b[^;&|\\n]*\\s["']?${POSIX_DISK}|(?:cp|mv)\\b[^;&|\\n]*\\s["']?${POSIX_DISK}\\w*["']?\\s*(?:$|[;&|)\\n]))`, 'iy')],
  ['disk', new RegExp(`(?:mkfs(?:\\.\\w+)?|mke2fs|newfs_\\w+|mkswap|wipefs|blkdiscard|sgdisk|sfdisk|zpool\\s+destroy|(?:lv|vg|pv)remove|cryptsetup\\b[^;&|\\n]*\\bluksFormat|nvme\\s+format|shred\\b[^;&|\\n]*\\s/dev/\\w+)\\b`, 'iy')],
  ['power', new RegExp(`(?:reboot|poweroff|halt|shutdown)(?=\\s|$|[;&|)"'\`\\\\])`, 'iy')],
  ['power', new RegExp(`(?:systemctl|loginctl)\\s+(?:-\\S+\\s+)*(?:reboot|poweroff|halt|kexec|suspend|hibernate|hybrid-sleep|soft-reboot|terminate-\\w+|kill-(?:session|user))\\b`, 'iy')],
  ['power', new RegExp(`(?:tel)?init\\s+[06]\\b`, 'iy')]
]
/** 出現在哪裡都算；前三條跟 Windows 共用，另外兩條（清空根目錄、shutdown）上面有自己的 */
const POSIX_ANYWHERE = [
  ...[0, 1, 3].map((index) => SHELL_RULES[index]),
  ['disk', /\bdiskutil\s+(?:(?:apfs|cs|corestorage)\s+)?(?:erase|partitiondisk|reformat|zerodisk|randomdisk|secureerase|delete)/i],
  ['disk', new RegExp(`(?:\\bof=|>\\s*)["']?${POSIX_DISK}`, 'i')],
  ['power', /\bosascript\b[^\n]*\b(?:shut\s*down|restart|log\s*out)\b/i]
]

/** 後面的字只是拿來搜尋、印出來或當訊息，不會執行 */
const TEXT_WORD = '(?:[ef]?grep|rg|ag|ack|say|sed|awk|git|notify-send)'
const PRINT_RE = /^(?:echo|printf)$/i
const TOKEN_RE = new RegExp(`\\\\.|[;&|{(\`"']|(?<![\\w.-])(?:${TEXT_WORD}|echo|printf|sudo|doas)(?=\\s)`, 'gi')
/** 印出來的字交給會執行它的程式：`echo "reboot" | at 23:00` */
const FEED_RE = new RegExp(`\\|\\s*(?:${POSIX_PREFIX}(?:at|batch|(?:ba|z|da|k|fi)?sh|crontab)(?=\\s|$)|ssh\\s|sudo\\s+-[si]\\b)`, 'i')
const PREFIX_RE = new RegExp(`\\s*${POSIX_PREFIX}`, 'iy')

/**
 * 一行裡可能是「指令開頭」的位置：行首、; & | { ( 與反引號後面、sudo，還有引號裡面（`bash -c "reboot"`）。
 * 引號裡如果只是搜尋或印出來的字就不算。只往前走一遍，很長的單行 JSON 也不會變慢。
 */
function commandStarts(line) {
  const feeds = FEED_RE.test(line)
  const starts = [0]
  /** 目前在哪一層引號裡；`live`＝裡面的字會被執行，`text`＝這一段是搜尋或印字的指令 */
  const frames = [{ close: '', live: true, text: false }]
  for (const { 0: token, index } of line.matchAll(TOKEN_RE)) {
    const frame = frames[frames.length - 1]
    const next = index + token.length
    // 單引號裡的反斜線只是普通字，後面的單引號照樣是結尾
    const mark = token === "\\'" && frame.close === "'" ? "'" : token
    if (mark === frame.close) {
      frames.pop()
    } else if (!frame.live) {
      // 雙引號裡的 $(…) 與反引號還是會執行
      if (frame.close === '"' && (mark === '`' || (mark === '(' && line[index - 1] === '$'))) {
        frame.live = true
        starts.push(next)
      }
    } else if (mark === '"' || mark === "'") {
      if (!frame.text) starts.push(next)
      frames.push({ close: mark, live: !frame.text, text: false })
    } else if (/^[;&|{(`]$/.test(mark)) {
      starts.push(next)
      if (/[;&|]/.test(mark)) frame.text = false
    } else if (/^(?:sudo|doas)$/i.test(mark)) {
      if (!frame.text) starts.push(index)
    } else if (feeds && PRINT_RE.test(mark)) {
      starts.push(next)
    } else if (/^\w/.test(mark)) {
      frame.text = true
    }
  }
  return starts
}

/** @param {string} raw @returns {keyof typeof LABELS | null} */
function checkPosix(raw) {
  const anywhere = POSIX_ANYWHERE.find(([, rule]) => rule.test(raw))
  if (anywhere) return anywhere[0]
  for (const line of raw.replace(/\\\r?\n/g, ' ').split('\n')) {
    for (const start of commandStarts(line)) {
      PREFIX_RE.lastIndex = start
      PREFIX_RE.test(line)
      const at = PREFIX_RE.lastIndex
      const hit = POSIX_RULES.find(([, rule]) => {
        rule.lastIndex = at
        return rule.test(line)
      })
      if (hit) return hit[0]
    }
  }
  return null
}

const MCP_PAY_RE = /(?:^|_)(?:pay|payment|purchase|buy|checkout|subscribe|transfer)(?:_|$)/

const LABELS = Object.freeze({
  disk: '會清空或格式化整顆磁碟／根目錄',
  power: '會關機、重開機或登出電腦',
  pay: '會花錢'
})

/** @param {string} text @returns {keyof typeof LABELS | null} */
function checkShell(text) {
  const raw = String(text || '')
  if (process.platform !== 'win32') return checkPosix(raw)
  const hit = SHELL_RULES.find(([, rule]) => rule.test(raw))
  return hit ? hit[0] : null
}

/**
 * @param {string} name `mcp__<伺服器>__<工具>`
 * @param {{ readOnlyHint?: boolean }} [hints] 伺服器自己標的
 */
function checkMcp(name, hints = {}) {
  if (hints.readOnlyHint === true) return null
  const tool = String(name).split('__').slice(2).join('_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()
  return MCP_PAY_RE.test(tool) ? 'pay' : null
}

module.exports = { LABELS, checkShell, checkMcp }
