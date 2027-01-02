'use strict'

// 安裝來源只由 main 維護；renderer 只能送清單 key，不能指定網址或參數。
const CATALOG = [
  { key: 'line', site: 'line.me', name: 'LINE', group: '通訊與 AI', id: 'XPFCC4CD725961', source: 'msstore', match: '^LINE(?: Desktop)?$' },
  { key: 'discord', site: 'discord.com', name: 'Discord', group: '通訊與 AI', id: 'Discord.Discord', match: '^Discord$' },
  { key: 'chatgpt', site: 'chatgpt.com', name: 'ChatGPT', group: '通訊與 AI', id: '9PLM9XGG6VKS', source: 'msstore', match: '^ChatGPT$' },
  { key: 'claude', site: 'claude.ai', name: 'Claude', group: '通訊與 AI', id: 'Anthropic.Claude' },
  { key: 'grok-bot', site: 'grok.com', name: 'Grok Bot', group: '通訊與 AI', id: 'xAI.GrokBot', match: '^Grok Bot(?: |$)' },
  { key: 'epic', site: 'epicgames.com', name: 'Epic Games Launcher', group: '遊戲', id: 'EpicGames.EpicGamesLauncher' },
  { key: 'ubisoft', site: 'ubisoft.com', name: 'Ubisoft Connect', group: '遊戲', id: 'Ubisoft.Connect' },
  { key: 'gog', site: 'gog.com', name: 'GOG GALAXY', group: '遊戲', id: 'GOG.Galaxy' },
  { key: 'rockstar', site: 'rockstargames.com', name: 'Rockstar Games Launcher', group: '遊戲', id: 'RockstarGames.Launcher' },
  { key: 'steam', site: 'steampowered.com', name: 'Steam', group: '遊戲', id: 'Valve.Steam' },
  { key: 'nvidia-app', site: 'nvidia.com', name: 'NVIDIA App', group: '影音與硬體', match: '^NVIDIA App(?: |$)', direct: 'nvidia' },
  { key: 'meta', site: 'meta.com', name: 'Meta Horizon Link', group: '影音與硬體', id: 'Meta.Oculus', match: '^(Meta Horizon Link|Oculus)$' },
  { key: 'rustdesk', site: 'rustdesk.com', name: 'RustDesk', group: '網路與遠端', match: '^RustDesk$', direct: 'rustdesk' },
  { key: 'fdm', site: 'freedownloadmanager.org', name: 'Free Download Manager', group: '網路與遠端', id: 'SoftDeluxe.FreeDownloadManager' },
  { key: 'google-drive', site: 'drive.google.com', name: 'Google Drive', group: '網路與遠端', id: 'Google.GoogleDrive' },
  { key: 'bambu', site: 'bambulab.com', name: 'Bambu Studio', group: '設計與工具', id: 'Bambulab.Bambustudio' },
  { key: 'winrar', site: 'win-rar.com', name: 'WinRAR', group: '設計與工具', id: 'RARLab.WinRAR' },
  { key: 'freecad-tw', site: 'freecad.org', name: 'FreeCAD-TW', group: '設計與工具', match: '^FreeCAD-TW(?: |$)', direct: 'freecad', note: '指定版本 tw-20260904-0408，含 AgentCAD。' },
  { key: 'zlibrary', site: 'z-library.sk', name: 'Z-Library', group: '辦公與閱讀', match: '^Z-Library(?: |$)', direct: 'zlibrary' }
]

function catalogFor(row) {
  return CATALOG.find((entry) => entry.id === row.id || (entry.match && new RegExp(entry.match, 'i').test(row.name)))
}

// 沒有內嵌圖示的 CLI／共用元件，沿用發行者官網標誌。
const ICON_SITES = [
  [/^LLVM\b/i, 'llvm.org'], [/^Pandoc\b/i, 'pandoc.org'], [/^Rustup\b/i, 'rust-lang.org'],
  [/^Python Launcher$/i, 'python.org'], [/^Android SDK/i, 'developer.android.com'], [/^FFmpeg$/i, 'ffmpeg.org'],
  [/^(?:GitHub CLI|actionlint|Gitleaks)$/i, 'github.com'], [/^cosign$/i, 'sigstore.dev'], [/^jq$/i, 'jqlang.org'],
  [/^obs-backgroundremoval/i, 'obsproject.com'], [/^PawnIO$/i, 'pawnio.eu'],
  [/兆豐銀行/, 'megabank.com.tw'], [/玉山銀行/, 'esunbank.com'], [/雷電模擬器/, 'ldplayer.net'],
  [/^(?:Microsoft|Windows|Office|PowerToys|Local AI Manager for Microsoft|vs_CoreEditorFonts|X64 Debuggers|Handle\b)/i, 'microsoft.com']
]
function iconSiteFor(row) {
  return catalogFor(row)?.site || ICON_SITES.find(([pattern]) => pattern.test(row.name))?.[1] || ''
}

// 顯示順序：日常常用分類在前，系統與執行環境排最後，避免數十個系統元件蓋過常用程式
const CATEGORIES = [
  '通訊與 AI',
  '遊戲',
  '影音與硬體',
  '網路與遠端',
  '設計與工具',
  '辦公與閱讀',
  '開發工具',
  '金融與安控',
  '系統與執行環境',
  '其他'
]

// 依名稱＋套件 ID 的關鍵字自動分類；比對順序與顯示順序分開（精準規則優先，系統與執行環境墊底，避免 Microsoft Edge／Office／PowerToys 被 microsoft 吃掉）
const CATEGORY_RULES = [
  ['金融與安控', /tradingview|\bmoomoo\b|xq全球贏家|\btwse\b|webatm|servisign|安控|銀行|證券|金控/i],
  ['設計與工具', /freecad|bambu|cura|prusa|orca ?slicer|autocad|fusion|solidworks|kicad|\bblender\b|\bkrita\b|photoshop|illustrator|\baffinity\b|\bgimp\b|inkscape|figma|sketch|pixelmator|wallpaper engine|7-?zip|winrar|bandizip|\bkeka\b|unarchiver|\beverything\b|powertoys|raycast|alfred|rectangle|magnet|karabiner|bartender|cleanshot|appcleaner|sharex|snipaste|flameshot|autohotkey|folder size|\bgdu\b|explorerpatcher|cdburnerxp|tesseract|注音|smartmontools|\bdsr\b|剪取工具|小畫家|命令選擇區/i],
  ['通訊與 AI', /discord|\bline\b|telegram|slack|\bteams\b|zoom|skype|whatsapp|wechat|messenger|signal|facetime|messages|chatgpt|claude|grok|copilot|gemini|ollama|lm ?studio|anthropic|openai|\bairi\b|axondeck|comfy(?:ui)?|unsloth|\bai\b/i],
  ['遊戲', /steam|epic ?games|ubisoft|\bgog\b|rockstar|battle\.net|blizzard|\bea app\b|electronic ?arts|riot|valorant|league of legends|minecraft|xbox|playstation|game bar|gameinput|gamingservices|curseforge|overwolf|wemod|\bgame\b(?!\s*dev)|遊戲|hoyoverse|mihoyo|genshin|playnite|劍星|蔚藍檔案/i],
  ['開發工具', /visual studio|vs ?code|vscode|vs_coreeditor|xcode|android studio|android sdk|platform-?tools|google cloud sdk|windows (?:software development kit|sdk)|windbg|x64 debuggers|\bgit\b(?!\s+[0-9a-f]{6,}\))|github|gitleaks|actionlint|cosign|node\.?js|python|\bjava\b|\bjre\b|\bjdk\b|openjdk|temurin|zulu|rust(?:up)?(?!desk)|golang|docker|orbstack|\bwsl\b|子系統 linux|cmake|llvm|jetbrains|intellij|pycharm|postman|insomnia|dbeaver|tableplus|powershell|windows ?terminal|iterm|ghostty|(?<!cloudflare\.)\bwarp\b|alacritty|wezterm|kitty|tmux|終端機|\bsdk\b|cuda|nsight|inno setup|\bnsis\b|nullsoft|\bjadx\b|\bjq\b|ripgrep|qemu|uprof|cursor|\bzed\b|sublime|helix|neovim|notepad\+\+|\bsql\b|mysql|postgres|\bnpm\b|\buv\b|homebrew|msys|mingw|cygwin|platformio|arduino|dev ?home/i],
  ['網路與遠端', /chrome|chromium|firefox|\bedge\b|safari|\barc\b|brave|opera|vivaldi|thunderbird|vpn|cloudflare|zerotier|tailscale|wireguard|clash|mihomo|rustdesk|anydesk|teamviewer|parsec|google drive|onedrive|dropbox|syncthing|rclone|qbittorrent|transmission|torrent|download manager|video downloader|raindrop|wireshark|\bssh\b|putty|winscp|filezilla|快速助手/i],
  ['影音與硬體', /nvidia|amd software|radeon|realtek|logitech|razer|corsair|steelseries|\bevga\b|rivatuner|\brtss\b|pawnio|\basus\b|\bmsi\b|gigabyte|elgato|\bobs\b|obs-backgroundremoval|iina|infuse|vlc|\bmpv\b|spotify|apple music|garageband|logic pro|final cut|audio|video|media|player|camera|相機|oculus|meta horizon|codec|k-lite|potplayer|av1|avc|hevc|heif|mpeg-2|vp9|webp|原始影像|davinci|premiere|shotcut|lightroom|audacity|handbrake|ffmpeg|vbcable|音訊|影音|視訊/i],
  ['辦公與閱讀', /office|\bword\b|excel|powerpoint|outlook|onenote|keynote|pages|numbers|acrobat|\bpdf\b|libreoffice|notion|obsidian|evernote|\bwps\b|zotero|calibre|kindle|koodo|z-library|\breader\b|pandoc|miktex|preview|textedit|記事本|筆記/i],
  ['系統與執行環境', /runtime|redistributable|vcredist|visual c\+\+|\.net|directx|webview|framework|speech pack|local experience|當地體驗|handwriting|voice\.|windows|driver|驅動|chipset|\bintel\b|firmware|bios|update|tap-windows|appinstaller|應用程式安裝程式|小算盤|時鐘|安全性|行動裝置|sandbox|finder|activity monitor|disk utility|keychain|system settings|time machine|flatpak|systemd|polkit|pipewire|pulseaudio|wayland|microsoft/i]
]

function categoryFor(row) {
  const entry = catalogFor(row)
  if (entry) return entry.group
  const text = `${row.name} ${row.id}`
  return CATEGORY_RULES.find(([, pattern]) => pattern.test(text))?.[0] || '其他'
}

function newerVersion(available, installed) {
  if (!/^\d+(?:\.\d+)*$/.test(available) || !/^\d+(?:\.\d+)*$/.test(installed)) return false
  const a = available.split('.').map(Number), b = installed.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  }
  return false
}

module.exports = { CATALOG, CATEGORIES, catalogFor, categoryFor, newerVersion, iconSiteFor }
