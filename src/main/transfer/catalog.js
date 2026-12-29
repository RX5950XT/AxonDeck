'use strict'

/**
 * 匯出與匯入：哪些東西搬得走、各在哪裡。匯出照這張表走，匯入也只收這張表裡的路徑
 * （備份檔被動過手腳時，寫不到表以外的地方）。
 *
 * 不搬：模型與執行環境（重下就有）、快取、風扇曲線這類只適合原本那台的設定、手機配對（兩台用同一把金鑰會互踢）。
 */

/** @typedef {{ root: 'userData' | 'home' | 'documents', path: string, only?: RegExp, skip?: RegExp }} Source */

const userData = (...paths) => paths.map((path) => ({ root: 'userData', path }))
const home = (dir, ...paths) => paths.map((path) => ({ root: 'home', path: dir ? `${dir}/${path}` : path }))

const PARTITIONS = ['ai-arena', 'ai-chatgpt', 'ai-claude', 'ai-deepseek', 'ai-gemini', 'ai-grok', 'ai-meta', 'telegram', 'wsbrowser', 'wsbrowser-clean']
const WEB_DATA = ['Local Storage', 'IndexedDB', 'Local Extension Settings']

/** `late`＝不是檔案，由主程序另外收與還原的那幾樣（見 late.js） */
const ITEMS = [
  {
    id: 'settings', title: '設定與金鑰', note: '外觀、模型、API 金鑰、專案清單', always: true, late: ['relay'],
    sources: [
      ...userData('config.json', 'cc-providers.json', 'axon.json', 'studio.json', 'explorer.json', 'usage-watch.json', 'workspaces.json',
        'hf-presets.ini', 'terminal-bg', 'breeze-tts/voices', 'axon/pi', 'Local Storage'),
      { root: 'userData', path: 'studio', only: /^background-[^/]+$/ }
    ]
  },
  {
    id: 'history', title: '對話與紀錄', note: 'SI、Axon、語音輸入、逐字稿、使用時長、用量',
    sources: [
      ...userData('chats.json', 'chat-images', 'axon/threads', 'dictations.json', 'file-transcripts', 'live-transcripts', 'recordings',
        'breeze-tts/takes', 'miroxen/out', 'screentime', 'usage.json', 'code-usage.json', 'agy-logs.db', 'grok-proxy-logs.db', 'gpt-proxy-logs.db'),
      { root: 'documents', path: 'Axon' }
    ]
  },
  {
    id: 'web', title: '網頁登入', note: '網頁版 AI、Telegram、瀏覽器與擴充功能', late: ['cookies'],
    sources: [
      ...userData('browser-extensions'),
      ...PARTITIONS.flatMap((name) => userData(...WEB_DATA.map((dir) => `Partitions/${name}/${dir}`)))
    ]
  },
  {
    id: 'cli', title: 'CLI 登入與設定', note: 'Claude Code、Codex、Antigravity、Grok、OpenCode', late: ['claude', 'antigravity'],
    sources: [
      ...userData('claude-accounts.json'),
      ...home('', '.claude.json', '.commandcode/auth.json'),
      ...home('.claude', '.credentials.json', 'settings.json', 'CLAUDE.md', 'keybindings.json', 'mcp-servers-config.json', 'statusline-command.sh',
        'agents', 'commands', 'skills', 'hooks', 'scripts', 'plugins', 'rules', 'output-styles'),
      ...home('.codex', 'auth.json', 'config.toml', 'AGENTS.md', 'hooks.json', 'keybindings.json', 'agents', 'rules', 'skills', 'prompts', 'memories', 'plugins', 'mcp-servers'),
      ...home('.gemini', 'AGENTS.md', 'GEMINI.md', 'settings.json', 'config'),
      ...home('.gemini/antigravity-cli', 'settings.json', 'mcp', 'mcp_oauth_tokens.json', 'plugin_data', 'antigravity-oauth-token'),
      ...home('.grok', 'auth.json', 'config.toml', 'AGENTS.md', '.env', 'hooks', 'installed-plugins', 'memory', 'memory-v2', 'mcp_credentials.json', 'trusted_folders.toml'),
      { root: 'home', path: '.config/opencode', skip: /(?:^|\/)node_modules(?:\/|$)/ },
      ...home('.local/share/opencode', 'auth.json', 'account.json', 'mcp-auth.json')
    ]
  },
  { id: 'skills', title: '共用 Skills', note: '~/.agents', sources: home('', '.agents') },
  { id: 'claude', title: 'Claude Code 對話', sources: home('.claude', 'projects', 'history.jsonl', 'file-history', 'todos', 'tasks', 'plans') },
  { id: 'codex', title: 'Codex 對話', sources: home('.codex', 'sessions', 'archived_sessions', 'history.jsonl', 'session_index.jsonl', 'attachments', 'generated_images') },
  { id: 'antigravity', title: 'Antigravity 對話', sources: home('.gemini/antigravity-cli', 'conversations', 'brain', 'knowledge', 'annotations', 'implicit', 'history.jsonl', 'conversation_summaries.db') },
  { id: 'grok', title: 'Grok 對話', sources: home('.grok', 'sessions') },
  { id: 'opencode', title: 'OpenCode 對話', sources: home('.local/share/opencode', 'opencode.db', 'storage', 'snapshot') }
]

const byId = new Map(ITEMS.map((item) => [item.id, item]))

/** 每一段都要是正常的檔名：擋 `..`、絕對路徑、Windows 的 `C:` 與資料流 */
function cleanPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 2000 || /[\0\\]/.test(rel)) return false
  return rel.split('/').every((part) => part && part !== '.' && part !== '..' && !(process.platform === 'win32' && /[:*?"<>|]|[. ]$/.test(part)))
}

/** 這個來源收不收這個相對路徑（`rel` 從根目錄算起） */
function covers(source, rel) {
  if (rel !== source.path && !rel.startsWith(`${source.path}/`)) return false
  const inner = rel.slice(source.path.length + 1)
  return !(source.only && inner && !source.only.test(inner)) && !(source.skip && source.skip.test(inner))
}

/** 匯入時的守門 */
const accepts = (itemId, root, rel) => cleanPath(rel) && Boolean(byId.get(itemId)?.sources.some((source) => source.root === root && covers(source, rel)))

/** 使用者勾的 → 真的有的；一定要帶的補上 */
const pick = (ids) => ITEMS.filter((item) => item.always || (Array.isArray(ids) && ids.includes(item.id)))

module.exports = { ITEMS, PARTITIONS, accepts, cleanPath, covers, pick }
