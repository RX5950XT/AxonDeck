'use strict'

/** 手勢滑鼠與扭頭跟隨共用：引擎在哪、有哪些鏡頭、系統准不准用、開不起來怎麼說。 */

const { execFile } = require('child_process')
const { systemPreferences } = require('electron')
const { resolveProbeExe } = require('../native-probe')
const { isDarwin, isLinux } = require('../platform')

const DEVICES_TIMEOUT_MS = 6000
const DENIED = isDarwin
  ? '沒有鏡頭權限，請到「系統設定 › 隱私權與安全性 › 相機」打開 AxonDeck，再試一次。'
  : isLinux
    ? '這個帳號不能使用鏡頭。請把帳號加進 video 群組（sudo usermod -aG video $USER），登出再登入後試一次。'
    : '這台電腦不讓程式使用鏡頭，請到 Windows 設定的「隱私權與安全性 › 相機」打開。'

/** 代碼來自 `axondeck-studio`（camera/source_*.rs 的 reason） */
const CAMERA_PROBLEMS = Object.freeze({
  CAMERA_BUSY: '鏡頭正被別的程式佔用（AxonDeck 自己的功能會自動共用）。請先關閉那個程式，或改選其他鏡頭。',
  CAMERA_DENIED: DENIED,
  CAMERA_NONE: '找不到鏡頭，請確認有接好。',
  CAMERA_LOST: '鏡頭斷線了，請重新接好再打開。'
})

/** @returns {string} 沒附引擎回空字串 */
const studioExe = () => resolveProbeExe({ name: 'axondeck-studio.exe', folder: 'studio' })

/** @returns {Promise<{ id: string, name: string }[]>} 讀不到就是空的 */
function listCameras() {
  const exe = studioExe()
  if (!exe) return Promise.resolve([])
  return new Promise((resolve) => {
    execFile(exe, ['devices'], { windowsHide: true, timeout: DEVICES_TIMEOUT_MS, encoding: 'utf8' }, (error, stdout) => {
      try {
        if (error) throw error
        const { cameras } = JSON.parse(stdout)
        resolve(cameras.filter((c) => c?.id && c?.name).map((c) => ({ id: String(c.id), name: String(c.name) })))
      } catch (problem) {
        console.error('[camera] list:', problem?.message || problem)
        resolve([])
      }
    })
  })
}

/** macOS 第一次用會由系統跳出詢問；其他平台沒有這一步，開不起來時引擎會說 */
async function cameraAllowed() {
  if (!isDarwin) return true
  if (systemPreferences.getMediaAccessStatus('camera') === 'granted') return true
  return systemPreferences.askForMediaAccess('camera')
}

module.exports = { CAMERA_PROBLEMS, studioExe, listCameras, cameraAllowed }
