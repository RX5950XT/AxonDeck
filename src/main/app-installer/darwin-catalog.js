'use strict'

/**
 * macOS 推薦軟體清單（走 Homebrew Cask／Formula）。
 * 只放已確認的官方 Homebrew token，renderer 只送 key，不能傳任意指令。
 * 分類名稱與 Windows／Linux 共用 `./catalog` 的 CATEGORIES，確保三平台畫面一致。
 */

const { CATEGORIES } = require('./catalog')

const CATALOG = Object.freeze([
  { key: 'chatgpt', name: 'ChatGPT', group: '通訊與 AI', brew: 'chatgpt', kind: 'cask', site: 'chatgpt.com', appName: 'ChatGPT' },
  { key: 'claude', name: 'Claude', group: '通訊與 AI', brew: 'claude', kind: 'cask', site: 'claude.ai', appName: 'Claude' },
  { key: 'ollama', name: 'Ollama', group: '通訊與 AI', brew: 'ollama', kind: 'cask', site: 'ollama.com', appName: 'Ollama' },
  { key: 'telegram', name: 'Telegram', group: '通訊與 AI', brew: 'telegram', kind: 'cask', site: 'telegram.org', appName: 'Telegram' },
  { key: 'discord', name: 'Discord', group: '通訊與 AI', brew: 'discord', kind: 'cask', site: 'discord.com', appName: 'Discord' },
  { key: 'iina', name: 'IINA', group: '影音與硬體', brew: 'iina', kind: 'cask', site: 'iina.io', appName: 'IINA', note: 'macOS 原生現代影音播放器（mpv 核心）' },
  { key: 'vlc', name: 'VLC', group: '影音與硬體', brew: 'vlc', kind: 'cask', site: 'videolan.org', appName: 'VLC' },
  { key: 'ffmpeg', name: 'FFmpeg', group: '影音與硬體', brew: 'ffmpeg', kind: 'formula', site: 'ffmpeg.org' },
  { key: 'mpv', name: 'mpv', group: '影音與硬體', brew: 'mpv', kind: 'formula', site: 'mpv.io' },
  { key: 'chrome', name: 'Google Chrome', group: '網路與遠端', brew: 'google-chrome', kind: 'cask', site: 'google.com', appName: 'Google Chrome' },
  { key: 'arc', name: 'Arc', group: '網路與遠端', brew: 'arc', kind: 'cask', site: 'arc.net', appName: 'Arc' },
  { key: 'brave', name: 'Brave Browser', group: '網路與遠端', brew: 'brave-browser', kind: 'cask', site: 'brave.com', appName: 'Brave Browser' },
  { key: 'firefox', name: 'Firefox', group: '網路與遠端', brew: 'firefox', kind: 'cask', site: 'mozilla.org', appName: 'Firefox' },
  { key: 'raycast', name: 'Raycast', group: '設計與工具', brew: 'raycast', kind: 'cask', site: 'raycast.com', appName: 'Raycast' },
  { key: 'obsidian', name: 'Obsidian', group: '辦公與閱讀', brew: 'obsidian', kind: 'cask', site: 'obsidian.md', appName: 'Obsidian' },
  { key: 'notion', name: 'Notion', group: '辦公與閱讀', brew: 'notion', kind: 'cask', site: 'notion.so', appName: 'Notion' },
  { key: 'libreoffice', name: 'LibreOffice', group: '辦公與閱讀', brew: 'libreoffice', kind: 'cask', site: 'libreoffice.org', appName: 'LibreOffice', note: '工作區 Office 文件原始版面預覽用' },
  { key: 'vscode', name: 'Visual Studio Code', group: '開發工具', brew: 'visual-studio-code', kind: 'cask', site: 'code.visualstudio.com', appName: 'Visual Studio Code' },
  { key: 'cursor', name: 'Cursor', group: '開發工具', brew: 'cursor', kind: 'cask', site: 'cursor.com', appName: 'Cursor' },
  { key: 'zed', name: 'Zed', group: '開發工具', brew: 'zed', kind: 'cask', site: 'zed.dev', appName: 'Zed' },
  { key: 'iterm2', name: 'iTerm2', group: '開發工具', brew: 'iterm2', kind: 'cask', site: 'iterm2.com', appName: 'iTerm' },
  { key: 'ghostty', name: 'Ghostty', group: '開發工具', brew: 'ghostty', kind: 'cask', site: 'ghostty.org', appName: 'Ghostty' },
  { key: 'warp', name: 'Warp', group: '開發工具', brew: 'warp', kind: 'cask', site: 'warp.dev', appName: 'Warp' },
  { key: 'orbstack', name: 'OrbStack', group: '開發工具', brew: 'orbstack', kind: 'cask', site: 'orbstack.dev', appName: 'OrbStack', note: '輕量快速的 macOS Docker／Linux 容器引擎' },
  { key: 'docker', name: 'Docker Desktop', group: '開發工具', brew: 'docker', kind: 'cask', site: 'docker.com', appName: 'Docker' },
  { key: 'git', name: 'Git', group: '開發工具', brew: 'git', kind: 'formula', site: 'git-scm.com' },
  { key: 'node', name: 'Node.js', group: '開發工具', brew: 'node', kind: 'formula', site: 'nodejs.org' },
  { key: 'uv', name: 'uv (Python)', group: '開發工具', brew: 'uv', kind: 'formula', site: 'astral.sh' },
  { key: 'ripgrep', name: 'ripgrep (rg)', group: '開發工具', brew: 'ripgrep', kind: 'formula', site: 'github.com' }
])

function catalogFor(row) {
  const id = String(row?.id || '').toLowerCase()
  const name = String(row?.name || '').toLowerCase()
  return CATALOG.find((e) => e.brew === id || (e.appName && e.appName.toLowerCase() === name) || e.name.toLowerCase() === name) || null
}

module.exports = { CATEGORIES, CATALOG, catalogFor }
