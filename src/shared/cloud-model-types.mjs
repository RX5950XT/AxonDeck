export const MODEL_TYPES = Object.freeze({
  unknown: '待選用途', chat: 'Agent／聊天／翻譯', image: '生圖',
  asr: '語音轉文字', tts: '文字轉語音', realtime: '即時語音對話',
  video: '生影片', embedding: '嵌入／重排', unsupported: '其他'
})

/** 每種用途會出現在 App 的哪些地方；新功能讀 `cloudProviders` 時這裡要跟著補 */
export const MODEL_PLACES = Object.freeze({
  unknown: '選好用途才會出現', chat: 'Claude Code、Axon、聊天、翻譯、語音輸入整理', image: '聊天、Axon',
  asr: '語音轉文字、即時字幕、語音輸入', tts: '文字轉語音', realtime: 'Axon 語音對話',
  video: '目前沒有頁面會用', embedding: '目前沒有頁面會用', unsupported: '目前沒有頁面會用'
})

// 能聽音訊不等於支援轉錄端點；有明確能力才分到對應頁面。
export function classifyModel(raw) {
  const id = typeof raw === 'string' ? raw : [raw?.id, raw?.slug, raw?.name].find((value) => typeof value === 'string') || ''
  const output = Array.isArray(raw?.architecture?.output_modalities) ? raw.architecture.output_modalities : []
  const endpoints = Array.isArray(raw?.supported_endpoints) ? raw.supported_endpoints.filter((value) => typeof value === 'string') : []
  if (endpoints.some((e) => /(?:^|\/)realtime$/.test(e))) return 'realtime'
  if (output.includes('transcription') || endpoints.some((e) => /(?:^|\/)audio\/transcriptions$/.test(e))) return 'asr'
  if (endpoints.some((e) => /(?:^|\/)audio\/speech$/.test(e))) return 'tts'
  if (output.includes('embeddings')) return 'embedding'
  if (output.includes('video')) return 'video'
  if (output.includes('image')) return 'image'
  if (output.includes('audio') && !output.includes('text')) return 'tts'
  const name = id.toLowerCase()
  if (/(?:realtime|(?:^|[-/])live(?:[-/]|$)|grok-voice)/.test(name)) return 'realtime'
  if (/(?:whisper|transcrib|scribe-|parakeet|(?:^|[-/])(?:asr|stt)(?:[-/]|$))/.test(name)) return 'asr'
  if (/(?:^|[-/])tts(?:[-/]|$)|text-to-speech/.test(name)) return 'tts'
  if (/embed|rerank|(?:^|[-/])(?:bge|voyage)-/.test(name)) return 'embedding'
  if (/video|(?:^|[-/])(?:sora|veo|wan|kling|hailuo|seedance)(?:[-/.\d]|$)/.test(name)) return 'video'
  if (/dall-e|(?:^|[-/])(?:flux|imagen|seedream|stable-diffusion|sdxl|recraft|ideogram)(?:[-/.\d]|$)|nano-banana|image/.test(name)) return 'image'
  if (/moderation|(?:^|[-/])guard(?:[-/]|$)|ocr/.test(name)) return 'unsupported'
  if (output.includes('text')) return 'chat'
  // 特殊用途上面都挑走了，剩下的就是文字模型；名字看得出跟聲音有關又沒說清楚的才留給使用者選
  return !name || /audio|omni|music|speech/.test(name) ? 'unknown' : 'chat'
}
