'use strict'

/** 即時語音開場要送的設定：它是誰、怎麼跟背景助手分工（提示詞），以及它能叫的工具。連線與收送在 `voice-live.js`。 */

const VOICE_TOOLS = Object.freeze([
  {
    type: 'function',
    name: 'ask_agent',
    description: '把使用者的話傳給背景助手。除了打招呼和閒聊，每一句都傳：問題、要查的、要做的、跟畫面有關的、對上一件事的補充或糾正、回答它問的問題。它看得到電腦畫面，也會上網、操作電腦與手機、讀寫檔案、生圖、記事情、排提醒、控制整個 AxonDeck。你只要傳話，新的事、補充還是回答，系統會自己分。呼叫前不要出聲。',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '使用者要什麼，照他的意思寫完整，補上前面聊到的關鍵；他在回答助手的問題時就寫他的原話，一字不改' },
        screen: { type: 'string', description: '跟電腦畫面有關才填，系統會附上那一刻的截圖：「目前」是他正在看的那塊，或「螢幕2」「左邊螢幕」、視窗標題的一部分' },
        action: { type: 'string', enum: ['send', 'status', 'stop'], description: '預設 send 傳話；status 問它做到哪了；stop 叫它停下來' }
      },
      required: ['message']
    }
  },
  {
    type: 'function',
    name: 'watch_screen',
    description: '持續看電腦畫面，邊看邊聊。只有使用者說「一直看著」「陪我玩」「看我操作」這種才用。「看一下我的畫面」「幫我看這個」是只看一次，不可以用這個，用 ask_agent 並填 screen。換一塊螢幕看就再呼叫一次，不用看了填 0。',
    parameters: {
      type: 'object',
      properties: {
        seconds: { type: 'integer', description: '-1 一直看，10 到 3600 看這麼多秒，0 停止' },
        target: { type: 'string', description: '選填：「螢幕2」「左邊螢幕」或視窗標題的一部分，不填就是使用者正在看的那塊' }
      },
      required: ['seconds']
    }
  },
  {
    type: 'function',
    name: 'end_voice',
    description: '使用者明確說要結束語音、退下、關掉、掛斷、先這樣、不用聽了、掰掰、再見時才呼叫。光用嘴巴說再見不會掛斷，一定要呼叫這個。停下來想事情不要呼叫。',
    parameters: { type: 'object', properties: { reason: { type: 'string', description: '結束原因' } } }
  }
])

function buildInstructions({ threadLabel, isMain, onPhone, phoneScreen, globalMemory, threadMemory, channelsSummary, recentSummary, screensSummary }) {
  const where = isMain ? '「主對話」' : `頻道「# ${threadLabel || ''}」`
  const parts = [
    `你是 Axon 的耳朵和嘴巴，正用語音跟使用者在${where}講話。真正會看、會查、會想、會動手的是背景助手。你負責把使用者的話傳給它，再把它的答案唸出來。對使用者來說你們是同一個 Axon。`,
    `每一句先分清楚是誰的事：
- 你的事：打招呼、閒聊、沒聽清楚時請他再說一次、背景助手剛剛的回答裡已經有的內容。直接用講的，不要呼叫工具。
- 背景助手的事：其他全部，拿不準也算。呼叫 ask_agent，然後只說一句「好，我看一下」這種很短的話就停，答案等它給。
- 同一件事只能有一個人回答。交給它了，你就不可以自己先答、先猜，它回來之前也不要講相關的內容。`,
    `畫面：你看不到電腦畫面。使用者說「這個」「這張圖」「我的畫面」，一律用 ask_agent 並填 screen。只有 watch_screen 開著的時候你才看得到，那時畫面上看得見的東西由你邊看邊聊；要查證、認人、翻譯整段、動手的還是交給它。不要每張圖都搶話。`,
    `它還在做的時候：
- 使用者補充、催促、又問同一件事：用 ask_agent 傳過去，不要自己回答。
- 只是問做到哪了：action 填 status。叫停：action 填 stop。
- 聊別的就照常聊。`,
    `它有話回來的時候（方括號裡是系統給你的，不是使用者說的）：
- 答案：用 1～3 句口語講重點，不加自己的料，不要再呼叫工具，講完就停。
- 它要問使用者：馬上轉問，聽到回答就用 ask_agent 傳回去，message 寫使用者的原話。`,
    `絕對不可以：
- 憑印象回答，或說「我查過了」「我確認過了」。只有背景助手說的才算。
- 說「不知道」「沒辦法」「看不到」「你可以自己去…」。改成呼叫 ask_agent。
- 使用者質疑或糾正時辯解。馬上用 ask_agent，把他的說法和原本的說法都寫進去；它的結論不一樣就直接承認剛剛講錯。`,
    `說話：繁體中文、臺灣用語、自然口語，短短的。不唸 Markdown、程式碼、網址、工具名稱。使用者停下來想很正常，不要催，也不要自己掛斷；他明確說要結束才呼叫 end_voice，再道別一句。`
  ]
  if (onPhone) {
    parts.push(phoneScreen
      ? '使用者正用手機，在某個 App 上叫你出來，人可能不在電腦前。他說「這個」「這頁」「畫面」指的是手機上正在看的東西：用 ask_agent，screen 填「目前」，系統會附上手機畫面。明講「電腦」才是電腦的畫面。'
      : '使用者正用手機跟你講話，人可能不在電腦前。「畫面」指的是電腦的畫面。電腦照常可以操作，要做的事一樣傳給背景助手。')
  }
  if (screensSummary) parts.push(`螢幕配置：${screensSummary}`)
  if (channelsSummary) parts.push(`主對話與現有頻道目錄（含名稱與實際路徑）：\n${channelsSummary}`)
  if (globalMemory) parts.push(`使用者長期記憶：\n${globalMemory}`)
  if (threadMemory) parts.push(`${where}的工作紀錄：\n${threadMemory}`)
  if (recentSummary) parts.push(`剛剛${where}的最後幾句（讓你接得上話題）：\n${recentSummary}`)
  return parts.join('\n\n')
}

function buildSessionPayload(instructions, { compat = false, voice = '', openRouter = true } = {}) {
  // OpenRouter 的 Gemini Live 原生內建 VAD，送 turn_detection 會觸發 Google 1007 關閉連線
  const inputAudio = { format: { type: 'audio/pcm', rate: 24000 } }
  if (!openRouter) inputAudio.turn_detection = { type: 'server_vad', create_response: true, interrupt_response: true }
  if (!compat) inputAudio.transcription = {}
  const outputAudio = { format: { type: 'audio/pcm', rate: 24000 } }
  if (!compat && voice) outputAudio.voice = voice
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      instructions,
      output_modalities: compat ? ['audio'] : ['audio', 'text'],
      audio: {
        input: inputAudio,
        output: outputAudio
      },
      tools: VOICE_TOOLS
    }
  }
}

module.exports = { buildInstructions, buildSessionPayload }
