'use strict'

/**
 * Axon 排程提醒語音唸出（使用 App 內建 Edge TTS）：
 * - Live 語音通話進行中：交給 Live 直接口頭插播，避免兩個聲音打架
 * - 平時：用 Edge TTS 合成 MP3，送給常駐外殼視窗播放
 */

const edgeTts = require('../edge-tts')

const MAX_SPEAK_CHARS = 300

/**
 * @param {{
 *   getStore: () => Promise<any>,
 *   isVoiceActive: () => boolean,
 *   speakInLive: (text: string) => boolean,
 *   playAudio: (payload: { mime: string, data: string, text: string }) => void
 * }} deps
 */
function createRemindVoice(deps) {
  /** @param {string} rawText */
  async function speak(rawText) {
    const clean = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_SPEAK_CHARS)
    if (!clean) return false
    if (deps.isVoiceActive() && deps.speakInLive(clean)) return true
    const store = await deps.getStore().catch(() => null)
    const voice = edgeTts.resolveVoice(store, 'zh-TW')
    const rate = edgeTts.formatTtsRate(edgeTts.resolveTtsRate(store))
    const spoken = `提醒你，${clean}`
    const res = await edgeTts.synthesize({ text: spoken, voice, rate })
    deps.playAudio({
      mime: res.mime || 'audio/mpeg',
      data: Buffer.from(res.data).toString('base64'),
      text: spoken
    })
    return true
  }

  return { speak }
}

module.exports = { createRemindVoice }
