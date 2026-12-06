'use strict'

/**
 * macOS 推薦軟體清單（走 Homebrew Cask／Formula）。
 * 只放已確認的官方 Homebrew token，renderer 只送 key，不能傳任意指令。
 */

const CATEGORIES = Object.freeze([
  '全部', '開發工具', 'AI 工具', '瀏覽器', '生產力', '媒體工具', '通訊', '系統工具'
])

const CATALOG = Object.freeze([
  { key: 'vscode', name: 'Visual Studio Code', group: '開發工具', brew: 'visual-studio-code', kind: 'cask', site: 'https://code.visualstudio.com', appName: 'Visual Studio Code' },
  { key: 'cursor', name: 'Cursor', group: 'AI 工具', brew: 'cursor', kind: 'cask', site: 'https://cursor.com', appName: 'Cursor' },
  { key: 'zed', name: 'Zed', group: '開發工具', brew: 'zed', kind: 'cask', site: 'https://zed.dev', appName: 'Zed' },
  { key: 'iterm2', name: 'iTerm2', group: '開發工具', brew: 'iterm2', kind: 'cask', site: 'https://iterm2.com', appName: 'iTerm' },
  { key: 'ghostty', name: 'Ghostty', group: '開發工具', brew: 'ghostty', kind: 'cask', site: 'https://ghostty.org', appName: 'Ghostty' },
  { key: 'warp', name: 'Warp', group: '開發工具', brew: 'warp', kind: 'cask', site: 'https://www.warp.dev', appName: 'Warp' },
  { key: 'orbstack', name: 'OrbStack', group: '開發工具', brew: 'orbstack', kind: 'cask', site: 'https://orbstack.dev', appName: 'OrbStack', note: '輕量快速的 macOS Docker／Linux 容器引擎' },
  { key: 'docker', name: 'Docker Desktop', group: '開發工具', brew: 'docker', kind: 'cask', site: 'https://www.docker.com', appName: 'Docker' },
  { key: 'ollama', name: 'Ollama', group: 'AI 工具', brew: 'ollama', kind: 'cask', site: 'https://ollama.com', appName: 'Ollama' },
  { key: 'chatgpt', name: 'ChatGPT', group: 'AI 工具', brew: 'chatgpt', kind: 'cask', site: 'https://chatgpt.com', appName: 'ChatGPT' },
  { key: 'claude', name: 'Claude', group: 'AI 工具', brew: 'claude', kind: 'cask', site: 'https://claude.ai', appName: 'Claude' },
  { key: 'chrome', name: 'Google Chrome', group: '瀏覽器', brew: 'google-chrome', kind: 'cask', site: 'https://www.google.com/chrome', appName: 'Google Chrome' },
  { key: 'arc', name: 'Arc', group: '瀏覽器', brew: 'arc', kind: 'cask', site: 'https://arc.net', appName: 'Arc' },
  { key: 'brave', name: 'Brave Browser', group: '瀏覽器', brew: 'brave-browser', kind: 'cask', site: 'https://brave.com', appName: 'Brave Browser' },
  { key: 'firefox', name: 'Firefox', group: '瀏覽器', brew: 'firefox', kind: 'cask', site: 'https://www.mozilla.org', appName: 'Firefox' },
  { key: 'raycast', name: 'Raycast', group: '生產力', brew: 'raycast', kind: 'cask', site: 'https://www.raycast.com', appName: 'Raycast' },
  { key: 'obsidian', name: 'Obsidian', group: '生產力', brew: 'obsidian', kind: 'cask', site: 'https://obsidian.md', appName: 'Obsidian' },
  { key: 'notion', name: 'Notion', group: '生產力', brew: 'notion', kind: 'cask', site: 'https://www.notion.so', appName: 'Notion' },
  { key: 'libreoffice', name: 'LibreOffice', group: '生產力', brew: 'libreoffice', kind: 'cask', site: 'https://www.libreoffice.org', appName: 'LibreOffice', note: '工作區 Office 文件原始版面預覽用' },
  { key: 'iina', name: 'IINA', group: '媒體工具', brew: 'iina', kind: 'cask', site: 'https://iina.io', appName: 'IINA', note: 'macOS 原生現代影音播放器（mpv 核心）' },
  { key: 'vlc', name: 'VLC', group: '媒體工具', brew: 'vlc', kind: 'cask', site: 'https://www.videolan.org', appName: 'VLC' },
  { key: 'telegram', name: 'Telegram', group: '通訊', brew: 'telegram', kind: 'cask', site: 'https://telegram.org', appName: 'Telegram' },
  { key: 'discord', name: 'Discord', group: '通訊', brew: 'discord', kind: 'cask', site: 'https://discord.com', appName: 'Discord' },
  { key: 'git', name: 'Git', group: '開發工具', brew: 'git', kind: 'formula', site: 'https://git-scm.com' },
  { key: 'node', name: 'Node.js', group: '開發工具', brew: 'node', kind: 'formula', site: 'https://nodejs.org' },
  { key: 'uv', name: 'uv (Python)', group: '開發工具', brew: 'uv', kind: 'formula', site: 'https://docs.astral.sh/uv' },
  { key: 'ripgrep', name: 'ripgrep (rg)', group: '系統工具', brew: 'ripgrep', kind: 'formula', site: 'https://github.com/BurntSushi/ripgrep' },
  { key: 'ffmpeg', name: 'FFmpeg', group: '媒體工具', brew: 'ffmpeg', kind: 'formula', site: 'https://ffmpeg.org' },
  { key: 'mpv', name: 'mpv', group: '媒體工具', brew: 'mpv', kind: 'formula', site: 'https://mpv.io' }
])

function catalogFor(row) {
  const id = String(row?.id || '').toLowerCase()
  const name = String(row?.name || '').toLowerCase()
  return CATALOG.find((e) => e.brew === id || (e.appName && e.appName.toLowerCase() === name) || e.name.toLowerCase() === name) || null
}

module.exports = { CATEGORIES, CATALOG, catalogFor }
