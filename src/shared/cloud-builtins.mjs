/** 本機反向代理在供應商清單裡的 id；內容由 main 跟著反代同步，畫面唯讀 */
export const AGY_ID = 'builtin_antigravity'

/**
 * 預設就在清單裡的供應商。名稱照各家官網的寫法；`match` 用網址認（使用者自己建的同一家也算）。
 * `wire` 是接 Claude Code 時上游講哪種協議，沒列在這裡的一律當 OpenAI 相容（chat）。
 */
export const BUILTINS = Object.freeze([
  { id: 'openrouter', name: 'OpenRouter', apiUrl: 'https://openrouter.ai/api/v1', match: /^https:\/\/openrouter\.ai\//i, wire: 'anthropic' },
  { id: 'opencode-go', name: 'OpenCode Go', apiUrl: 'https://opencode.ai/zen/go/v1', match: /^https:\/\/opencode\.ai\/zen\/go\//i, wire: 'responses' },
  { id: 'ollama-cloud', name: 'Ollama Cloud', apiUrl: 'https://ollama.com/v1', match: /^https:\/\/ollama\.com\//i, wire: 'responses' },
  { id: 'commandcode', name: 'Command Code', apiUrl: 'https://api.commandcode.ai/provider/v1', match: /^https:\/\/api\.commandcode\.ai\//i, wire: 'chat' }
])

/** 這個網址是哪一家 @param {string} apiUrl */
export const builtinOf = (apiUrl) => BUILTINS.find((item) => item.match.test(`${apiUrl}/`)) || null
